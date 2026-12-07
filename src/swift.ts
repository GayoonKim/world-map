import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { CodeNode, FirebaseCallableFact, FlowDiagram, Graph } from "./graph.js";
import { discoverSources, isSwiftSource, readSource } from "./sources.js";
import { swiftGrammar } from "./swift-wasm.js";

type Point = { row: number; column: number };
interface SyntaxNode {
  readonly type: string;
  readonly text: string;
  readonly startPosition: Point;
  readonly endPosition: Point;
  readonly hasError: boolean;
  readonly namedChildren: readonly (SyntaxNode | null)[];
  childForFieldName(name: string): SyntaxNode | null;
}
interface SwiftParser {
  parse(text: string): { rootNode: SyntaxNode; release?(): void };
}

async function swiftParser(): Promise<SwiftParser> {
  let native;
  try {
    const [{ default: Parser }, { default: Swift }] = await Promise.all([
      import("tree-sitter"), import("tree-sitter-swift"),
    ]);
    const parser = new Parser();
    parser.setLanguage(Swift as unknown as import("tree-sitter").Language);
    native = parser;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ERR_DLOPEN_FAILED" && code !== "MODULE_NOT_FOUND" && code !== "ERR_MODULE_NOT_FOUND" &&
        !/no native build was found|incompatible language version/i.test((error as Error).message)) throw error;
  }
  if (native) return native;

  const { Parser, Language } = await import("web-tree-sitter");
  await Parser.init();
  const parser = new Parser();
  parser.setLanguage(await Language.load(await swiftGrammar()));
  return {
    parse(text) {
      const tree = parser.parse(text);
      if (!tree) throw new Error("Swift 소스를 파싱할 수 없습니다.");
      return { rootNode: tree.rootNode, release: () => tree.delete() };
    },
  };
}

function children(node: SyntaxNode, type?: string): SyntaxNode[] {
  return node.namedChildren.filter((child): child is SyntaxNode => child !== null && (!type || child.type === type));
}

function location(node: SyntaxNode): number {
  return node.startPosition.row + 1;
}

const swiftTypeKinds = new Set(["class", "struct", "enum", "actor"]);

type Declaration = { node: CodeNode; type: CodeNode; staticMember: boolean; filePrivate: boolean };
type Call = { caller: Declaration; qualifier?: string; signature: string; line: number };
type AmbiguousMember = { owner: string; name: string };

type FirebaseSwiftUse =
  | { kind: "direct"; name: string; file: string; line: number; owner: string }
  | { kind: "forward"; name: string; file: string; line: number; contract: string; signature: string }
  | { kind: "adapter"; contract: string; signature: string; owner: string };

export interface SwiftFileFacts extends Graph {
  path: string;
  digest: string;
  calls: Call[];
  declarations: Declaration[];
  ambiguousMembers?: AmbiguousMember[];
  firebase?: FirebaseSwiftUse[];
  firebaseFunctionsShadowed?: boolean;
  firebaseShadowingExtensions?: string[];
}

export interface SwiftSnapshot {
  files: SwiftFileFacts[];
  rulePaths: string[];
}

function emptyGraph(): Graph {
  return { nodes: [], relations: [], unresolvedCalls: 0, syntaxIssues: 0 };
}

function signature(name: string, labels: string[]): string {
  return `${name}(${labels.map((label) => label + ":").join("")})`;
}

function callShape(node: SyntaxNode): { name: string; qualifier?: string; key: string; args: SyntaxNode[] } | undefined {
  const [callee, suffix, ...other] = children(node);
  if (!callee || suffix?.type !== "call_suffix" || other.length || node.hasError) return;
  const [argumentsNode, ...trailing] = children(suffix);
  if (argumentsNode?.type !== "value_arguments" || trailing.length) return;
  let name: string;
  let qualifier: string | undefined;
  if (callee.type === "simple_identifier") {
    name = callee.text;
  } else if (callee.type === "navigation_expression") {
    const target = callee.childForFieldName("target");
    const member = callee.childForFieldName("suffix")?.childForFieldName("suffix");
    if (target?.type !== "simple_identifier" || member?.type !== "simple_identifier") return;
    qualifier = target.text;
    name = member.text;
  } else return;
  const args = children(argumentsNode, "value_argument");
  const labels = args.map((arg) => arg.childForFieldName("name")?.text ?? "_");
  return { name, qualifier, key: signature(name, labels), args };
}

function parseCall(node: SyntaxNode, caller: Declaration, shadowed: Set<string>): Call | undefined {
  const call = callShape(node);
  if (!call || shadowed.has(call.qualifier ?? call.name)) return;
  return { caller, qualifier: call.qualifier, signature: call.key, line: location(node) };
}

function declarationSignature(methodName: SyntaxNode, parameters: SyntaxNode[]): string {
  return signature(methodName.text, parameters.map((parameter) =>
    (parameter.childForFieldName("external_name") ?? parameter.childForFieldName("name"))?.text ?? "_",
  ));
}

function definesFirebaseFunctionsType(node: SyntaxNode): boolean {
  return (node.type === "typealias_declaration" || node.type === "protocol_declaration" ||
    (node.type === "class_declaration" && swiftTypeKinds.has(node.childForFieldName("declaration_kind")?.type ?? ""))) &&
    node.childForFieldName("name")?.text === "Functions";
}

function firebaseSwiftUses(root: SyntaxNode, path: string): FirebaseSwiftUse[] {
  const sdk = children(root, "import_declaration").some(node => children(node, "identifier")[0]?.text === "FirebaseFunctions");
  const uses: FirebaseSwiftUse[] = [];
  function literalName(node: SyntaxNode | null): string | undefined {
    if (node?.type === "line_string_literal") return /^"([A-Za-z][A-Za-z0-9_-]*)"$/.exec(node.text)?.[1];
  }

  for (const owner of children(root, "class_declaration")) {
    const body = owner.childForFieldName("body");
    const ownerName = owner.childForFieldName("name")?.text;
    if (!body || !ownerName || !swiftTypeKinds.has(owner.childForFieldName("declaration_kind")?.type ?? "")) continue;
    const sdkUnshadowed = sdk && !children(body).some(definesFirebaseFunctionsType) &&
      !children(owner, "type_parameters").some(parameters => children(parameters, "type_parameter").some(parameter =>
        children(parameter, "type_identifier")[0]?.text === "Functions"));
    const fields = new Map<string, string>();
    for (const property of children(body, "property_declaration")) {
      const binding = property.childForFieldName("name")?.childForFieldName("bound_identifier");
      const type = children(property, "type_annotation")[0]?.namedChildren[0];
      if (binding && type?.type === "user_type" && /^\w+$/.test(type.text)) fields.set(binding.text, type.text);
    }
    const contracts = children(owner, "inheritance_specifier").map(specifier => specifier.text)
      .filter(contract => /^\w+$/.test(contract));
    for (const method of children(body, "function_declaration")) {
      const methodBody = method.childForFieldName("body");
      const name = method.childForFieldName("name");
      if (!methodBody || methodBody.hasError || !name) continue;
      const parameters = children(method, "parameter");
      const firstParameter = parameters[0]?.childForFieldName("name")?.text;
      const shadowed = new Set<string>();
      const calls: SyntaxNode[] = [];
      function walk(node: SyntaxNode): void {
        if (node.type === "function_declaration" || node.type === "class_declaration") return;
        const binding = node.childForFieldName("bound_identifier");
        if (binding) shadowed.add(binding.text);
        if (node.type === "lambda_parameter") shadowed.add(node.childForFieldName("name")?.text ?? node.text);
        if (node.type === "call_expression") calls.push(node);
        for (const child of children(node)) walk(child);
      }
      walk(methodBody);
      const parameterNames = new Set(parameters.map(parameter => parameter.childForFieldName("name")?.text));
      for (const expression of calls) {
        const callee = children(expression)[0];
        const lookup = sdkUnshadowed && callee?.type === "navigation_expression" &&
          callee.childForFieldName("suffix")?.text.replace(/\s/g, "") === ".call"
          ? callee.childForFieldName("target") : null;
        const sdkHandle = lookup?.type === "call_expression" ? lookup : null;
        const target = sdkHandle ?? expression;
        const call = callShape(target);
        if (!call?.qualifier || shadowed.has(call.qualifier) || parameterNames.has(call.qualifier)) continue;
        const receiver = fields.get(call.qualifier);
        if (!receiver || children(target)[0].text.replace(/\s/g, "") !==
            `${call.qualifier}.${call.name}`) continue;
        const first = call.args[0]?.childForFieldName("value") ?? null;
        const literal = literalName(first);
        if (sdkHandle && receiver === "Functions" && call.key === "httpsCallable(_:)") {
          if (literal) uses.push({ kind: "direct", name: literal, file: path, line: location(expression), owner: ownerName });
          else if (first?.type === "simple_identifier" && first.text === firstParameter && !shadowed.has(first.text)) {
            const forwarded = declarationSignature(name, parameters);
            for (const contract of contracts) uses.push({ kind: "adapter", contract, signature: forwarded, owner: ownerName });
          }
        } else if (literal && call.key === "call(_:data:)") {
          uses.push({ kind: "forward", name: literal, file: path, line: location(expression),
            contract: receiver, signature: call.key });
        }
      }
    }
  }
  return uses;
}

function extractFile(parser: SwiftParser, path: string, text: string, digest: string): SwiftFileFacts {
  const ambiguousMembers: AmbiguousMember[] = [];
  const graph: SwiftFileFacts = { ...emptyGraph(), path, digest, calls: [], declarations: [], ambiguousMembers };
  const nodeIds = new Map<string, number>();

  function addNode(node: CodeNode, parent?: CodeNode): void {
    const occurrences = nodeIds.get(node.id) ?? 0;
    nodeIds.set(node.id, occurrences + 1);
    if (occurrences) node.id += "#" + occurrences;
    graph.nodes.push(node);
    if (parent) graph.relations.push({ from: parent.id, to: node.id, kind: "contains", path: node.path, line: node.line });
  }

  const file: CodeNode = { id: JSON.stringify(["file", path]), kind: "file", label: basename(path), path, line: 1 };
  addNode(file);
  const tree = parser.parse(text);
  try {
    if (tree.rootNode.hasError) graph.syntaxIssues++;
    if (children(tree.rootNode).some(definesFirebaseFunctionsType)) graph.firebaseFunctionsShadowed = true;
    if (text.includes("httpsCallable") || text.includes("call")) {
      const uses = firebaseSwiftUses(tree.rootNode, path);
      if (uses.length) graph.firebase = uses;
    }
    for (const type of children(tree.rootNode, "class_declaration")) {
      const name = type.childForFieldName("name");
      const body = type.childForFieldName("body");
      const kind = type.childForFieldName("declaration_kind")?.type;
      if (!name || !body || !kind) continue;
      if (kind === "extension") {
        const owner = children(name, "type_identifier").at(-1)?.text;
        if (owner) {
          if (children(body).some(definesFirebaseFunctionsType)) (graph.firebaseShadowingExtensions ??= []).push(owner);
          for (const method of children(body, "function_declaration")) {
            const methodName = method.childForFieldName("name");
            if (methodName) ambiguousMembers.push({ owner, name: methodName.text });
          }
        }
        continue;
      }
      if (!swiftTypeKinds.has(kind)) continue;
      const typeNode: CodeNode = {
        id: JSON.stringify(["type", path, name.text]),
        kind: "type", label: name.text, path, line: location(type),
      };
      addNode(typeNode, file);
      for (const method of children(body, "function_declaration")) {
        const methodBody = method.childForFieldName("body");
        const identity = swiftMethod(path, name.text, method);
        if (!identity || !methodBody) continue;
        const parameters = children(method, "parameter");
        const methodName = method.childForFieldName("name");
        if (methodName && (method.childForFieldName("default_value") ||
            parameters.some(parameter => parameter.text.trimEnd().endsWith("...")))) {
          ambiguousMembers.push({ owner: name.text, name: methodName.text });
        }
        const { modifiers, staticMember, key, id } = identity;
        const typeModifiers = children(type, "modifiers")[0]?.text ?? "";
        const node: CodeNode = {
          id,
          kind: "function", label: key, path, line: location(method),
        };
        addNode(node, typeNode);
        const declaration: Declaration = {
          node, type: typeNode, staticMember,
          filePrivate: /\b(?:private|fileprivate)\b/.test(modifiers + " " + typeModifiers),
        };
        if (!method.hasError) graph.declarations.push(declaration);
        if (methodBody.hasError) continue;
        const { shadowed, expressions } = callSiteEvidence(method, methodBody, type, body);
        for (const expression of expressions) {
          const call = parseCall(expression, declaration, shadowed);
          if (call) graph.calls.push(call);
          else graph.unresolvedCalls++;
        }
      }
    }
  } finally {
    tree.release?.();
  }
  return graph;
}

const plainValue = /^(?:simple_identifier|integer_literal|real_literal|boolean_literal|nil)$/;
const comparisonOperator = /^(?:==|!=|<|<=|>|>=)$/;
const callBoundary = "호출 내부는 현재 분석 범위 밖입니다.";

function simpleStringArgument(node: SyntaxNode | null): boolean {
  if (node?.type !== "line_string_literal") return false;
  return children(node, "interpolated_expression").every(part => {
    const value = part.childForFieldName("value");
    return plainValue.test(value?.type ?? "") || (value?.type === "navigation_expression" &&
      value.childForFieldName("target")?.type === "simple_identifier" &&
      value.childForFieldName("suffix")?.childForFieldName("suffix")?.type === "simple_identifier");
  });
}

function flowCall(node: SyntaxNode, strings = false, opaqueArguments = false): string | undefined {
  if (node.type !== "call_expression") return;
  const call = callShape(node);
  if (!call || (!opaqueArguments && !call.args.every(arg => {
    const value = arg.childForFieldName("value");
    return plainValue.test(value?.type ?? "") || strings && simpleStringArgument(value);
  }))) return;
  if (!call.qualifier) return call.key;
  if (children(node)[0].text.replace(/\s/g, "") === `${call.qualifier}.${call.name}`) return `${call.qualifier}.${call.key}`;
}

function flowCondition(node: SyntaxNode): string | undefined {
  if (node.type === "simple_identifier" || node.type === "boolean_literal") return node.text;
  const lhs = node.childForFieldName("lhs");
  const rhs = node.childForFieldName("rhs");
  const op = node.childForFieldName("op");
  if (lhs && rhs && op && plainValue.test(lhs.type) && plainValue.test(rhs.type) && comparisonOperator.test(op.text)) {
    return `${lhs.text} ${op.text} ${rhs.text}`;
  }
}

function swiftMethod(path: string, owner: string, method: SyntaxNode) {
  const name = method.childForFieldName("name");
  if (!name || !method.childForFieldName("body")) return;
  const parameters = children(method, "parameter");
  const key = declarationSignature(name, parameters);
  const modifiers = children(method, "modifiers")[0]?.text ?? "";
  const staticMember = /\bstatic\b/.test(modifiers);
  const parameterTypes = parameters.map(parameter =>
    children(parameter).filter(item => item.type !== "simple_identifier").map(item => item.text.replace(/\s/g, "")),
  );
  return { key, modifiers, staticMember, id: JSON.stringify(["function", path, owner, staticMember, key, parameterTypes]) };
}

function fileSizeRead(node: SyntaxNode | null, urls: Set<string>, bindings: Map<string, Binding>): { note?: string } | undefined {
  if (node?.type !== "navigation_expression" || node.childForFieldName("suffix")?.text !== ".fileSize") return;
  const target = node.childForFieldName("target");
  const call = target?.type === "try_expression" ? target.childForFieldName("expr") : target;
  if (call?.type !== "call_expression") return;
  const shape = callShape(call);
  if (!shape?.qualifier || !urls.has(shape.qualifier) || bindings.has(shape.qualifier) ||
      shape.key !== "resourceValues(forKeys:)") return;
  const argument = shape.args[0]?.childForFieldName("value");
  if (argument?.type !== "array_literal" || !children(argument).some(item => item.text === ".fileSizeKey")) return;
  const operator = target?.type === "try_expression" ? children(target, "try_operator")[0]?.text : undefined;
  return { note: operator ? metadataFailure.get(operator) : undefined };
}

type Binding = { kind: "bytes" } | { kind: "integer"; literal: string } | { kind: "other" };
const fileSizeLabel = "resourceValues(forKeys:)의 fileSize로 파일 크기(바이트) 읽기";
const metadataFailure = new Map([
  ["try", "메타데이터 조회 오류는 호출자에게 전달될 수 있습니다."],
  ["try!", "메타데이터 조회가 실패하면 실행이 중단될 수 있습니다."],
]);
const decimalInteger = /^\d[\d_]*$/;
const branchOperators = new Map([
  ["<=", ["이하", "초과"]], [">", ["초과", "이하"]],
  ["<", ["미만", "이상"]], [">=", ["이상", "미만"]],
]);

function byteBranches(node: SyntaxNode, bindings: Map<string, Binding>): string[] | undefined {
  const lhs = node.childForFieldName("lhs");
  const rhs = node.childForFieldName("rhs");
  const operators = branchOperators.get(node.childForFieldName("op")?.text ?? "");
  if (!lhs || !rhs || !operators || bindings.get(lhs.text)?.kind !== "bytes") return;
  const binding = bindings.get(rhs.text);
  const limit = rhs.type === "integer_literal" ? rhs.text : binding?.kind === "integer" ? binding.literal : "";
  if (!decimalInteger.test(limit)) return;
  const value = BigInt(limit.replaceAll("_", "")).toLocaleString("ko-KR");
  return operators.map(operator => `${value}바이트 ${operator}`);
}

export async function analyzeSwiftFlow(source: string, declaration: string | CodeNode): Promise<FlowDiagram> {
  const tree = (await swiftParser()).parse(source);
  try {
    return describeSwiftFlow(tree.rootNode, declaration).diagram;
  } finally {
    tree.release?.();
  }
}

type FlowStep = FlowDiagram["steps"][number];
type Invocation = { expression: SyntaxNode; call: string; awaited: boolean; throwing: boolean; optional: boolean };
type CallSite = { line: number; owner: string; signature: string; step: FlowStep };
type RelatedFlow = { sites: CallSite[]; takeStep: () => boolean };
export const invalidFlowSource = "Swift 소스의 문법 오류를 고친 뒤 저장해 주세요.";
export const missingFlowEntry = "시작 함수를 하나로 확인할 수 없습니다. 조회 위치의 파일과 선언을 확인해 주세요.";
const unknownInvocation = "호출 대상을 정적으로 하나로 확인할 수 없습니다.";
const flowWorkLimit = "상세 분석 한도에 도달했습니다.";
const childScopeExit = "범위를 벗어날 때 아직 기다리지 않은 자식 작업은 취소를 요청하고 종료를 기다립니다.";
const readSizeSummary = "파일 크기를 바이트 단위로 읽습니다.";
const sizeAvailable = "크기를 읽었을 때";
const sizeMissing = "크기 값이 없을 때";
const iterationFinished = "순회를 정상 종료한 뒤";

type SummaryFact =
  | { kind: "action"; text: string }
  | { kind: "loop"; collection: string }
  | { kind: "call"; name: string; awaited: boolean; child: boolean }
  | { kind: "exit"; action: string }
  | { kind: "finish" }
  | { kind: "unknown" }
  | { kind: "read-size"; checksMissing: boolean }
  | { kind: "condition"; conditions: string[]; descriptions: string[]; fileSize?: boolean };

function overviewLabel(fact: SummaryFact): string {
  switch (fact.kind) {
    case "read-size": return "파일 크기 확인";
    case "condition": return fact.fileSize ? "파일 크기 기준 확인" : "조건 확인";
    case "loop": return "항목을 하나씩 처리";
    case "call": return fact.child ? "자식 작업 시작" : fact.awaited ? `${fact.name} 반환 대기` : fact.name;
    case "action": return fact.text;
    case "exit": return fact.action === "오류로 종료" ? "오류로 중단" : "결과 반환";
    case "finish": return "함수 종료";
    case "unknown": return "이후 흐름 확인 필요";
  }
}

function summarizeImplementation(diagram: FlowDiagram, facts: Map<string, SummaryFact>): string | undefined {
  const outgoing = new Map<string, FlowDiagram["links"]>();
  for (const link of diagram.links) {
    const links = outgoing.get(link.from) ?? [];
    links.push(link);
    outgoing.set(link.from, links);
  }
  const sentences: string[] = [];
  const calls: string[] = [];
  let step: string | undefined = diagram.steps[0]?.id;
  let childrenStarted = 0;
  function flushChildren(): void {
    if (!childrenStarted) return;
    sentences.push(childrenStarted === 1 ? "별도의 자식 작업을 시작합니다." :
      `동시에 진행할 수 있는 자식 작업 ${childrenStarted}개를 시작합니다.`);
    childrenStarted = 0;
  }
  while (step !== undefined && sentences.length < 3) {
    const fact = facts.get(step);
    const links: FlowDiagram["links"] = outgoing.get(step) ?? [];
    if (fact?.kind === "call" && fact.child) childrenStarted++;
    else flushChildren();

    let next: FlowDiagram["links"][number] | undefined = links.length === 1 ? links[0] : undefined;
    if (fact?.kind === "read-size") {
      sentences.push(readSizeSummary);
      if (fact.checksMissing) {
        const missing = links.find(link => link.condition === sizeMissing);
        const failure = missing && facts.get(missing.to);
        if (failure?.kind !== "exit") break;
        sentences.push(`크기 값이 없으면 ${failure.action}합니다.`);
        next = links.find(link => link.condition === sizeAvailable);
      }
    } else if (fact?.kind === "condition") {
      const branches = fact.conditions.map(condition => links.find(link => link.condition === condition));
      if (branches.some(branch => !branch)) break;
      const exits = branches.map(branch => {
        const outcome = branch && facts.get(branch.to);
        return outcome?.kind === "exit" ? outcome.action : outcome?.kind === "finish" ? "정상 종료" : undefined;
      });
      if (exits.every(exit => !exit)) break;
      const clauses = branches.map((branch, index) => {
        const outcome = branch && facts.get(branch.to);
        const exit = exits[index];
        const action = exit ? `${exit}합니다` : outcome?.kind === "unknown"
          ? "이후 처리를 추가로 확인해야 합니다" : "다음 처리를 진행합니다";
        return `${fact.descriptions[index]}는 ${action}.`;
      });
      sentences.push(clauses.join(" "));
      next = branches.find((branch, index) => branch && !exits[index]);
    } else if (fact?.kind === "loop") {
      sentences.push(`${fact.collection}의 항목을 하나씩 처리합니다.`);
      next = links.find(link => link.condition === iterationFinished);
    } else if (fact?.kind === "action") {
      sentences.push(fact.text);
    } else if (fact?.kind === "call" && !fact.child) {
      if (fact.awaited) sentences.push(`${fact.name} 호출이 반환할 때까지 기다립니다.`);
      else calls.push(`${fact.name}을 호출합니다.`);
    } else if (fact?.kind === "exit") {
      sentences.push(`${fact.action}합니다.`);
    }
    step = next?.to;
  }
  flushChildren();
  // 단순 위임도 설명하되, 조건이나 대기처럼 더 구체적인 동작을 앞세운다.
  const lines = sentences.length ? sentences : calls;
  return lines.length ? [...new Set(lines)].slice(0, 3).join(" ") : undefined;
}

function flowExpression(expression: SyntaxNode): { value: SyntaxNode; awaited: boolean; throwing: boolean; optional: boolean } | undefined {
  let value = expression;
  let operator: string | undefined;
  if (value.type === "try_expression") {
    const operand = value.childForFieldName("expr");
    operator = children(value, "try_operator")[0]?.text;
    if (!operand || (operator !== "try" && operator !== "try?")) return;
    value = operand;
  }
  const awaited = value.type === "await_expression";
  if (awaited) {
    const operand = value.childForFieldName("expr");
    if (!operand) return;
    value = operand;
  }
  return { value, awaited, throwing: operator === "try", optional: operator === "try?" };
}

function invocation(expression: SyntaxNode): Invocation | undefined {
  const parsed = flowExpression(expression);
  if (!parsed || (parsed.optional && !parsed.awaited)) return;
  const call = flowCall(parsed.value, true, parsed.optional);
  if (call) return { expression: parsed.value, call, awaited: parsed.awaited, throwing: parsed.throwing, optional: parsed.optional };
}

function closedIntegerRange(node: SyntaxNode, bindings: Map<string, Binding>): boolean {
  if (node.type !== "range_expression") return false;
  const start = node.childForFieldName("start");
  const end = node.childForFieldName("end");
  if (!start || !end || !/^\s*\.\.\.\s*$/.test(node.text.slice(start.text.length, -end.text.length))) return false;
  function integer(bound: SyntaxNode): number {
    const binding = bound.type === "simple_identifier" ? bindings.get(bound.text) : undefined;
    const text = binding?.kind === "integer" ? binding.literal : bound.type === "integer_literal" ? bound.text : "";
    return decimalInteger.test(text) ? Number(text) : NaN;
  }
  const lower = integer(start);
  const upper = integer(end);
  return Number.isSafeInteger(lower) && Number.isSafeInteger(upper) && lower <= upper;
}

// 한 행의 호출 관계가 실제로 이 구문을 가리킬 때만 구현을 연결한다.
function callSiteEvidence(method: SyntaxNode, body: SyntaxNode, owner: SyntaxNode, ownerBody: SyntaxNode) {
  const shadowed = new Set<string>();
  function remember(name: string | undefined): void {
    if (name) shadowed.add(name);
  }
  for (const parameter of children(method, "parameter")) remember(parameter.childForFieldName("name")?.text);
  const callsByLine = new Map<number, number>();
  const expressions: SyntaxNode[] = [];
  function visit(node: SyntaxNode, nested: boolean): void {
    if (node.type === "call_expression") {
      const line = location(node);
      callsByLine.set(line, (callsByLine.get(line) ?? 0) + 1);
      if (!nested) expressions.push(node);
    }
    if (["function_declaration", "class_declaration", "typealias_declaration", "type_parameter"].includes(node.type)) {
      remember(node.childForFieldName("name")?.text ?? children(node)[0]?.text);
    }
    const binding = node.childForFieldName("bound_identifier");
    if (binding) shadowed.add(binding.text);
    const childNested = nested || node.type === "function_declaration" || node.type === "lambda_literal";
    for (const child of children(node)) visit(child, childNested);
  }
  for (const parameters of [...children(method, "type_parameters"), ...children(owner, "type_parameters")]) visit(parameters, true);
  for (const member of children(ownerBody)) {
    if (member.type === "property_declaration") {
      for (const pattern of children(member, "pattern")) visit(pattern, true);
    } else if (member.type === "class_declaration" || member.type === "typealias_declaration") {
      remember(member.childForFieldName("name")?.text);
    }
  }
  visit(body, false);
  return { shadowed, callsByLine, expressions };
}

function findSwiftMethod(root: SyntaxNode, declaration: string | CodeNode) {
  const published = typeof declaration === "string" ? undefined : declaration;
  const occurrences = new Map<string, number>();
  const matches = children(root, "class_declaration").flatMap((type) => {
    const owner = type.childForFieldName("name");
    const kind = type.childForFieldName("declaration_kind")?.type;
    const body = type.childForFieldName("body");
    if (!owner || !body || !swiftTypeKinds.has(kind ?? "")) return [];
    return children(body, "function_declaration").flatMap(method => {
      const identity = swiftMethod(published?.path ?? "", owner.text, method);
      if (!identity) return [];
      const label = `${owner.text}.${identity.key}`;
      const count = occurrences.get(identity.id) ?? 0;
      occurrences.set(identity.id, count + 1);
      const id = count ? `${identity.id}#${count}` : identity.id;
      return (published ? id === published.id && location(method) === published.line : label === declaration)
        ? [{ method, label, owner: owner.text, ownerNode: type, ownerBody: body, staticMember: identity.staticMember }] : [];
    });
  });
  return matches.length === 1 ? matches[0] : undefined;
}

export async function readSwiftDeclaration(source: string, node: CodeNode): Promise<{ line: number; text: string } | undefined> {
  const tree = (await swiftParser()).parse(source);
  try {
    let declaration: SyntaxNode | undefined;
    if (node.kind === "function") declaration = findSwiftMethod(tree.rootNode, node)?.method;
    else if (node.kind === "type") {
      const id = JSON.stringify(["type", node.path, node.label]);
      declaration = children(tree.rootNode, "class_declaration").filter(type =>
        type.childForFieldName("name")?.text === node.label && type.childForFieldName("body") &&
        swiftTypeKinds.has(type.childForFieldName("declaration_kind")?.type ?? ""))
        .find((type, index) => (index ? `${id}#${index}` : id) === node.id && location(type) === node.line);
    }
    if (!declaration) return;
    return { line: location(declaration), text: declaration.text };
  } finally {
    tree.release?.();
  }
}

function describeSwiftFlow(root: SyntaxNode, declaration: string | CodeNode, related?: RelatedFlow) {
  if (root.hasError) throw new Error(invalidFlowSource);
  const published = typeof declaration === "string" ? undefined : declaration;
  const match = findSwiftMethod(root, declaration);
  const body = match?.method.childForFieldName("body");
  if (!match || !body) throw new Error(missingFlowEntry);
  const urls = new Set<string>();
  if (published) {
    for (const parameter of children(match.method, "parameter")) {
      const name = parameter.childForFieldName("name");
      if (name && children(parameter).some(child => child.type === "user_type" && child.text === "Foundation.URL")) {
        urls.add(name.text);
      }
    }
  }

  type Edge = { from: string; condition?: string };
  const diagram: FlowDiagram = { steps: [], links: [] };
  if (related && published) {
    diagram.path = published.path;
    diagram.sourceNode = published.id;
  }
  const summaryFacts = related ? new Map<string, SummaryFact>() : undefined;
  let hasRangeOrErrorFlow = false;
  function connect(incoming: Edge[], to: string): void {
    for (const entry of incoming) diagram.links.push({ id: String(diagram.links.length), ...entry, to });
  }
  function add(line: number, label: string, incoming: Edge[], unresolved?: string, fact?: SummaryFact): string {
    const id = String(diagram.steps.length);
    diagram.steps.push({ id, label, line, unresolved });
    connect(incoming, id);
    if (fact && summaryFacts) {
      summaryFacts.set(id, fact);
      diagram.steps[Number(id)].overviewLabel = overviewLabel(fact);
    }
    return id;
  }

  const evidence = related && callSiteEvidence(match.method, body, match.ownerNode, match.ownerBody);
  function callStep(node: SyntaxNode, call: Invocation, label: string, incoming: Edge[], fact: SummaryFact): string {
    const id = add(location(node), label, incoming, unknownInvocation, fact);
    if (related && evidence) {
      const shape = callShape(call.expression)!;
      const line = location(call.expression);
      if (evidence.callsByLine.get(line) === 1 && !evidence.shadowed.has(shape.qualifier ?? shape.name)) {
        related.sites.push({ line, owner: shape.qualifier ?? match!.owner, signature: shape.key, step: diagram.steps[Number(id)] });
      }
    }
    return id;
  }

  function walk(nodes: SyntaxNode[], incoming: Edge[], inherited = new Map<string, Binding>(),
    inheritedTasks = new Set<string>(), failures?: Edge[]): Edge[] {
    let next = incoming;
    const bindings = new Map(inherited);
    const tasks = new Set(inheritedTasks);
    const unawaited = new Set<string>();
    function leaveScope(line: number, incoming: Edge[]): Edge[] {
      if (!unawaited.size || !incoming.length) return incoming;
      const from = add(line, "범위를 벗어날 때 남은 자식 작업을 정리", incoming, undefined,
        { kind: "action", text: childScopeExit });
      diagram.steps[Number(from)].note = childScopeExit;
      return [{ from, condition: "자식 작업 정리 뒤" }];
    }
    for (const node of nodes) {
      if (!next.length) break;
      if (node.type === "comment" || node.type === "multiline_comment") continue;
      if (related && !related.takeStep()) {
        add(location(node), "이후 흐름 확인 필요", next, flowWorkLimit, { kind: "unknown" });
        return [];
      }
      const property = node.type === "property_declaration" && children(node, "pattern").length === 1;
      const variable = property ? node.childForFieldName("name")?.childForFieldName("bound_identifier")?.text : undefined;
      const propertyValue = property ? node.childForFieldName("value") : null;
      const immutable = property && children(node, "value_binding_pattern")[0]?.text === "let";
      const asyncBinding = immutable && /^async\s+let\b/.test(node.text);
      if (related && !asyncBinding && variable) tasks.delete(variable);
      if (published && variable && propertyValue && immutable && !asyncBinding) {
        if (propertyValue.type === "integer_literal" && decimalInteger.test(propertyValue.text)) {
          bindings.set(variable, { kind: "integer", literal: propertyValue.text });
          next = [{ from: add(location(node), `${variable} = ${propertyValue.text}`, next) }];
          continue;
        }
        const reading = fileSizeRead(propertyValue, urls, bindings);
        if (reading) {
          bindings.set(variable, { kind: "bytes" });
          next = [{ from: add(location(node), fileSizeLabel, next, reading.note, { kind: "read-size", checksMissing: false }),
            condition: "정상 반환 뒤" }];
          continue;
        }
      }
      if (published && variable) bindings.set(variable, { kind: "other" });
      if (related && node.type === "for_statement" && /^for\s+[\p{L}_][\p{L}\p{N}_]*\s+in\s/u.test(node.text) &&
          !children(node, "where_clause").length) {
        const item = node.childForFieldName("item")?.childForFieldName("bound_identifier");
        const collection = node.childForFieldName("collection");
        const numericRange = collection && closedIntegerRange(collection, bindings);
        if (item && collection && (collection.type === "simple_identifier" || numericRange)) {
          hasRangeOrErrorFlow ||= Boolean(numericRange);
          const loop = add(location(node), `${collection.text}의 항목을 하나씩 순회`, next, undefined,
            { kind: "loop", collection: collection.text });
          const inner = children(node, "statements")[0];
          const loopBindings = new Map(bindings);
          loopBindings.set(item.text, { kind: "other" });
          const loopTasks = new Set(tasks);
          loopTasks.delete(item.text);
          const end = walk(inner ? children(inner) : [],
            [{ from: loop, condition: `${item.text}: 순회할 항목이 있을 때` }], loopBindings, loopTasks, failures);
          if (end.length) {
            const repeated = add(node.endPosition.row + 1, "반복 본문이 끝나면 다음 항목으로 진행", end, undefined,
              numericRange ? { kind: "action", text: "다음 항목 확인" } : undefined);
            if (numericRange) connect([{ from: repeated }], loop);
          }
          next = [{ from: loop, condition: iterationFinished }];
          continue;
        }
      }
      if (related && node.type === "do_statement") {
        const [handler, ...others] = children(node, "catch_block");
        if (handler && !others.length && children(handler).every(part =>
          part.type === "catch_keyword" || part.type === "statements")) {
          hasRangeOrErrorFlow = true;
          const attempt = children(node, "statements")[0];
          const caught: Edge[] = [];
          const normal = walk(attempt ? children(attempt) : [], next, bindings, tasks, caught);
          if (caught.length) {
            const entry = add(location(handler), "catch 오류 처리", caught, undefined, { kind: "action", text: "오류 처리" });
            const recovery = children(handler, "statements")[0];
            next = normal.concat(walk(recovery ? children(recovery) : [], [{ from: entry }], bindings, tasks, failures));
          } else next = normal;
          continue;
        }
      }
      if (node.type === "if_statement" || node.type === "guard_statement") {
        const named = children(node);
        const condition = node.childForFieldName("condition");
        const candidate = related && condition ? invocation(condition) : undefined;
        const inspected = candidate?.optional ? undefined : candidate;
        const call = inspected?.call ?? (condition && flowCall(condition));
        const reading = published && node.type === "guard_statement" && condition?.text === "let" &&
          named[1]?.type === "simple_identifier" && named[3]?.type === "else"
          ? fileSizeRead(named[2], urls, bindings) : undefined;
        const label = reading ? fileSizeLabel :
          condition && (named[1]?.type === "statements" || named[1]?.type === "else" || named.length === 1)
          ? call ?? flowCondition(condition) : undefined;
        if (label) {
          const sizeBranches = !reading && published && condition ? byteBranches(condition, bindings) : undefined;
          const branches = reading ? [sizeAvailable, sizeMissing] : sizeBranches ?? ["참", "거짓"];
          const fact: SummaryFact = reading ? { kind: "read-size", checksMissing: true } : {
            kind: "condition", conditions: branches, fileSize: Boolean(sizeBranches),
            descriptions: sizeBranches ? sizeBranches.map(branch => `파일 크기가 ${branch}일 때`) :
              [`‘${label}’ 조건이 참일 때`, `‘${label}’ 조건이 거짓일 때`],
          };
          const from = inspected && !reading
            ? callStep(node, inspected, inspected.awaited ? `${label} 결과를 기다려 조건 확인` : label, next, fact)
            : add(location(node), label, next, reading?.note ?? (call ? callBoundary : undefined), fact);
          if (inspected?.throwing && failures) {
            failures.push(...leaveScope(location(node), [{ from, condition: "호출 또는 대기에서 오류를 던질 때" }]));
          }
          const yes = [{ from, condition: branches[0] }];
          const no = [{ from, condition: branches[1] }];
          const blocks = children(node, "statements");
          const alternative = children(node, "if_statement")[0];
          if (node.type === "guard_statement") {
            const failure = walk(blocks[0] ? children(blocks[0]) : [], no, bindings, tasks, failures);
            if (failure.length) add(location(node), "실패 뒤 흐름 확인 필요", failure, "지원하지 않는 종료 방식",
              { kind: "unknown" });
            if (reading) {
              bindings.set(named[1].text, { kind: "bytes" });
              tasks.delete(named[1].text);
            }
            next = yes;
          } else {
            const elseAt = named.findIndex((item) => item.type === "else");
            const beforeElse = named.slice(1, elseAt === -1 ? named.length : elseAt);
            const thenBlock = beforeElse.find((item) => item.type === "statements");
            const elseBlock = blocks.find((item) => item !== thenBlock);
            next = [
              ...walk(thenBlock ? children(thenBlock) : [], yes, bindings, tasks, failures),
              ...walk(alternative ? [alternative] : elseBlock ? children(elseBlock) : [], no, bindings, tasks, failures),
            ];
          }
          continue;
        }
      }
      if (related) {
        const returns = node.type === "control_transfer_statement" && /^return\s/.test(node.text);
        const expression = propertyValue && immutable && variable ? propertyValue : returns ? children(node)[0] : node;
        const inspected = expression && invocation(expression);
        if (inspected && (asyncBinding ? !inspected.awaited : !property || !!variable && immutable)) {
          const { call, awaited, throwing, optional } = inspected;
          if (asyncBinding && variable) {
            tasks.add(variable);
            unawaited.add(variable);
          }
          const label = asyncBinding
            ? `자식 작업 ${variable} 시작 (${call}, 다른 작업과 동시에 진행 가능)`
            : awaited ? `${call}의 반환을 기다림` : call;
          const from = callStep(node, inspected, label, next, { kind: "call", name: call, awaited, child: asyncBinding });
          if (asyncBinding) diagram.steps[Number(from)].note = childScopeExit;
          const condition = asyncBinding ? "자식 작업을 시작한 뒤" :
            awaited ? "호출의 대기가 정상 종료된 뒤" : throwing ? "오류 없이 반환된 뒤" : "정상 반환 뒤";
          next = [{ from, condition }];
          if (!asyncBinding && throwing && failures) {
            failures.push(...leaveScope(location(node), [{ from, condition: "호출 또는 대기에서 오류를 던질 때" }]));
          }
          if (optional) {
            hasRangeOrErrorFlow = true;
            next.push({ from, condition: "오류를 무시하고 계속할 때" });
          }
          if (returns) {
            add(location(node), "호출 결과를 반환하고 종료", leaveScope(location(node), next), undefined,
              { kind: "exit", action: "호출 결과를 반환" });
            return [];
          }
          continue;
        }
        const waiting = expression && !asyncBinding ? flowExpression(expression) : undefined;
        if (waiting?.awaited) {
          const values = waiting.value.type === "array_literal" ? children(waiting.value) : [waiting.value];
          if (values.length && values.every(value => value.type === "simple_identifier" && tasks.has(value.text))) {
            for (const value of values) unawaited.delete(value.text);
            const count = new Set(values.map(value => value.text)).size;
            const from = add(location(node), `자식 작업 ${values.map(value => value.text).join(", ")}의 결과를 기다림`, next,
              undefined, { kind: "action", text: `자식 작업 ${count}개의 결과를 기다립니다.` });
            next = [{ from, condition: "자식 작업의 대기가 정상 종료된 뒤" }];
            if (returns) {
              add(location(node), "자식 작업의 결과를 반환하고 종료", leaveScope(location(node), next), undefined,
                { kind: "exit", action: "자식 작업의 결과를 반환" });
              return [];
            }
            continue;
          }
        }
      }
      const call = flowCall(node);
      if (call) {
        next = [{ from: add(location(node), call, next, callBoundary), condition: "정상 반환 뒤" }];
        continue;
      }
      if (node.type === "control_transfer_statement" && /^return(?:$|\s)/.test(node.text)) {
        const [value, ...rest] = children(node);
        const comparison = published && value ? flowCondition(value) : undefined;
        if ((!value || plainValue.test(value.type) || comparison) && !rest.length) {
          const returned = comparison ?? (value?.type === "boolean_literal" ? value.text : undefined);
          const action = value?.type === "boolean_literal" ? `${value.text === "true" ? "참" : "거짓"}을 반환` :
            value ? "값을 반환" : "함수 실행을 종료";
          add(location(node), published && returned ? `${returned} 반환으로 종료` : "반환으로 종료",
            leaveScope(location(node), next), undefined, { kind: "exit", action });
          return [];
        }
      }
      if (published && node.type === "control_transfer_statement" && children(node, "throw_keyword").length) {
        const value = children(node)[1]?.text ?? "";
        if (failures) {
          const from = add(location(node), "오류를 던짐", next, undefined, { kind: "action", text: "오류 전달" });
          failures.push(...leaveScope(location(node), [{ from, condition: "오류를 던질 때" }]));
        } else {
          const error = /^[\p{L}_][\p{L}\p{N}_.]*$/u.test(value) ? `${value} 오류를 던져 종료` : "오류를 던져 종료";
          add(location(node), error, leaveScope(location(node), next), undefined, { kind: "exit", action: "오류로 종료" });
        }
        return [];
      }
      add(location(node), "이후 흐름 확인 필요", next, "이 구문은 현재 분석 범위 밖입니다.", { kind: "unknown" });
      return [];
    }
    const end = nodes.at(-1);
    return end ? leaveScope(end.endPosition.row + 1, next) : next;
  }

  const entry = add(location(match.method), match.label, []);
  const mainActor = related && children(match.method, "modifiers").flatMap(node => children(node, "attribute"))
    .find(attribute => attribute.text === "@_Concurrency.MainActor" || attribute.text === "@MainActor");
  let start = entry;
  if (mainActor) {
    start = mainActor.text === "@_Concurrency.MainActor" && !evidence?.shadowed.has("_Concurrency")
      ? add(location(mainActor), "MainActor 실행 문맥 (@_Concurrency.MainActor)", [{ from: entry }], undefined,
          { kind: "action", text: "메인 액터에서 이 함수를 실행합니다." })
      : add(location(mainActor), `${mainActor.text} 속성 지정`, [{ from: entry }], "실행 문맥 확인 필요");
  }
  const statements = children(body, "statements")[0];
  const pending = walk(statements ? children(statements) : [], [{ from: start }]);
  if (pending.length) add(body.endPosition.row + 1, "함수 끝", pending, undefined, { kind: "finish" });
  if (summaryFacts) diagram.summary = summarizeImplementation(diagram, summaryFacts);
  if (hasRangeOrErrorFlow) {
    const key = (id: string) => "swift-range-error-v1:" + id;
    for (const step of diagram.steps) step.id = key(step.id);
    for (const link of diagram.links) {
      link.id = key(link.id);
      link.from = key(link.from);
      link.to = key(link.to);
    }
  }
  return { diagram, owner: match.owner, staticMember: match.staticMember };
}

export async function analyzeSwiftImplementation(
  entry: CodeNode,
  readSource: (path: string) => Promise<string | null>,
  calls: (node: CodeNode, lines: number[]) => Promise<{ line: number; target: CodeNode }[]>,
): Promise<FlowDiagram | null> {
  const parser = await swiftParser();
  const files = new Map<string, ReturnType<SwiftParser["parse"]>>();
  const visiting = new Set<string>();
  const changed = new Error("상세 분석 중 소스가 바뀌었습니다.");
  let stepsLeft = 256;

  async function expand(node: CodeNode, site?: CallSite): Promise<FlowDiagram | undefined> {
    if (site && (visiting.has(node.id) || stepsLeft <= 0)) {
      site.step.unresolved = stepsLeft <= 0 ? flowWorkLimit : "이미 따라가는 함수로 돌아오는 호출입니다.";
      return;
    }
    let tree = files.get(node.path);
    if (!tree) {
      const source = await readSource(node.path);
      if (source === null) throw changed;
      tree = parser.parse(source);
      files.set(node.path, tree);
    }
    if (site && tree.rootNode.hasError) {
      site.step.unresolved = "호출 대상 파일에 Swift 문법 오류가 있습니다.";
      return;
    }
    stepsLeft--;
    const sites: CallSite[] = [];
    const { diagram, owner, staticMember } = describeSwiftFlow(tree.rootNode, node, {
      sites, takeStep: () => stepsLeft-- > 0,
    });
    if (site && (!staticMember || owner !== site.owner || node.label !== site.signature)) return;
    visiting.add(node.id);
    const matches = sites.length ? await calls(node, [...new Set(sites.map(({ line }) => line))]) : [];
    for (const candidate of sites) {
      const targets = matches.filter(({ line }) => line === candidate.line);
      if (targets.length !== 1 || targets[0].target.label !== candidate.signature) continue;
      const implementation = await expand(targets[0].target, candidate);
      if (implementation) {
        candidate.step.implementation = implementation;
        delete candidate.step.unresolved;
      }
    }
    visiting.delete(node.id);
    return diagram;
  }

  try {
    return (await expand(entry)) ?? null;
  } catch (error) {
    if (error === changed) return null;
    throw error;
  } finally {
    for (const tree of files.values()) tree.release?.();
  }
}

export async function collectSwiftFacts(
  root: string, sources: { files: Map<string, string>; rulePaths: string[]; read?: (path: string) => Promise<string> },
  changes?: { previous: SwiftSnapshot; changedPaths: string[] },
): Promise<{ snapshot: SwiftSnapshot; parsedFiles: number }> {
  const { files, rulePaths } = sources;
  const previous = new Map(changes?.previous.files.map((file) => [file.path, file]));
  const changedPaths = new Set(changes?.changedPaths);
  const facts: SwiftFileFacts[] = [];
  let parser: SwiftParser | undefined;
  let parsedFiles = 0;
  for (const [path, filename] of files) {
    if (!isSwiftSource(path)) continue;
    const cached = previous.get(path);
    if (cached && !changedPaths.has(path)) {
      facts.push(cached);
      continue;
    }
    const text = sources.read ? await sources.read(path) : await readSource(root, filename);
    const digest = createHash("sha256").update(text).digest("hex");
    if (cached?.digest === digest) {
      facts.push(cached);
    } else {
      parser ??= await swiftParser();
      facts.push(extractFile(parser, path, text, digest));
      parsedFiles++;
    }
  }
  return { snapshot: { files: facts, rulePaths }, parsedFiles };
}

export function resolveSwiftGraph(snapshot: SwiftSnapshot): Graph {
  const graph = emptyGraph();
  const declarations = new Map<string, Declaration[]>();
  const topLevelTypes = new Map<string, CodeNode[]>();
  const ambiguousMembers = new Map<string, Set<string>>();
  for (const file of snapshot.files) {
    for (const member of file.ambiguousMembers ?? []) {
      const names = ambiguousMembers.get(member.owner) ?? new Set<string>();
      names.add(member.name);
      ambiguousMembers.set(member.owner, names);
    }
    for (const node of file.nodes) {
      graph.nodes.push(node);
      if (node.kind !== "type") continue;
      const types = topLevelTypes.get(node.label) ?? [];
      types.push(node);
      topLevelTypes.set(node.label, types);
    }
    for (const relation of file.relations) graph.relations.push(relation);
    graph.unresolvedCalls += file.unresolvedCalls;
    graph.syntaxIssues += file.syntaxIssues;
    for (const declaration of file.declarations) {
      const key = declaration.node.label;
      const candidates = declarations.get(key) ?? [];
      candidates.push(declaration);
      declarations.set(key, candidates);
    }
  }

  if (!snapshot.files.some(file => file.firebaseFunctionsShadowed)) {
    const shadowed = new Set(snapshot.files.flatMap(file => file.firebaseShadowingExtensions ?? []));
    const evidence = snapshot.files.flatMap(file => file.firebase ?? []).filter(use =>
      use.kind === "forward" || !shadowed.has(use.owner));
    const adapters = new Set(evidence.flatMap(use =>
      use.kind === "adapter" ? [JSON.stringify([use.contract, use.signature])] : []));
    const firebaseCallables = evidence.flatMap<FirebaseCallableFact>(use =>
      use.kind === "direct" || (use.kind === "forward" && adapters.has(JSON.stringify([use.contract, use.signature])))
        ? [{ kind: "request", name: use.name, file: use.file, line: use.line }] : []);
    if (firebaseCallables.length) graph.firebaseCallables = firebaseCallables;
  }

  for (const call of snapshot.files.flatMap((file) => file.calls)) {
    const name = call.signature.slice(0, call.signature.indexOf("("));
    if (ambiguousMembers.get(call.qualifier ?? call.caller.type.label)?.has(name)) {
      graph.unresolvedCalls++;
      continue;
    }
    const candidates = (declarations.get(call.signature) ?? []).filter((candidate) => {
      if (candidate.filePrivate && candidate.node.path !== call.caller.node.path) return false;
      if (!call.qualifier) {
        return candidate.type.id === call.caller.type.id &&
          (!call.caller.staticMember || candidate.staticMember);
      }
      const types = topLevelTypes.get(call.qualifier);
      return types?.length === 1 && candidate.type.id === types[0].id && candidate.staticMember;
    });
    if (candidates.length === 1) {
      graph.relations.push({ from: call.caller.node.id, to: candidates[0].node.id, kind: "calls", path: call.caller.node.path, line: call.line });
    } else {
      graph.unresolvedCalls++;
    }
  }
  return graph;
}

export async function analyzeSwift(root: string): Promise<Graph> {
  const sources = await discoverSources(root, isSwiftSource);
  if (!sources.files.size) throw new Error("분석할 Swift 파일이 없습니다. 경로와 제외 규칙을 확인해 주세요.");
  return resolveSwiftGraph((await collectSwiftFacts(root, sources)).snapshot);
}
