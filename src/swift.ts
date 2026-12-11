import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { CodeNode, Graph, HttpFact } from "./graph.js";
import { httpMethods, isStaticHttpPath } from "./group.js";
import { discoverSources, isSwiftSource, readSource } from "./sources.js";
import { swiftGrammar } from "./swift-wasm.js";

type Point = { row: number; column: number };
interface SyntaxNode {
  readonly type: string;
  readonly text: string;
  readonly startPosition: Point;
  readonly endPosition: Point;
  readonly hasError: boolean;
  readonly children: readonly (SyntaxNode | null)[];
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
type Call = { caller: Declaration; qualifier?: string; signature: string; line: number;
  callback?: { enumName?: string; caseName?: string } };
type AmbiguousMember = { owner: string; name: string };
type FoundationShadow = { name: string; fileOnly: boolean };
type SwiftHttpFact = HttpFact & { requiredNames: string[] };
type SwiftHttpPath = { path: string; requiredNames: string[] };
const foundationNames = new Set(["URL", "URLRequest", "URLSession", "Foundation"]);
const scopedImportKinds = new Set(["typealias", "struct", "class", "enum", "protocol", "let", "var", "func"]);

export interface SwiftFileFacts extends Graph {
  path: string;
  digest: string;
  calls: Call[];
  declarations: Declaration[];
  ambiguousMembers?: AmbiguousMember[];
  http?: SwiftHttpFact[];
  foundationShadows?: FoundationShadow[];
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

function callSyntax(node: SyntaxNode): { callee: SyntaxNode; args: SyntaxNode[] } | undefined {
  if (node.type !== "call_expression" || node.hasError) return;
  const [callee, suffix, ...other] = children(node);
  if (!callee || suffix?.type !== "call_suffix" || other.length) return;
  const [argumentsNode, ...trailing] = children(suffix);
  if (argumentsNode?.type !== "value_arguments" || trailing.length) return;
  return { callee, args: children(argumentsNode, "value_argument") };
}

function callShape(node: SyntaxNode): { name: string; qualifier?: string; key: string } | undefined {
  const call = callSyntax(node);
  if (!call) return;
  const { callee, args } = call;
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
  const labels = args.map((arg) => arg.childForFieldName("name")?.text ?? "_");
  return { name, qualifier, key: signature(name, labels) };
}

function expressionValue(node: SyntaxNode | null): SyntaxNode | null {
  while (node) {
    if (node.type === "try_expression" || node.type === "await_expression") {
      node = node.childForFieldName("expr");
    } else if (node.type === "postfix_expression" && node.childForFieldName("operation")?.type === "bang") {
      node = node.childForFieldName("target");
    } else if (node.type === "navigation_expression" && /^\.[01]$/.test(node.childForFieldName("suffix")?.text ?? "")) {
      node = node.childForFieldName("target");
    } else return node;
  }
  return null;
}

function literalString(node: SyntaxNode | null): string | undefined {
  if (node?.type === "line_string_literal") return /^"([^"\\\r\n]*)"$/.exec(node.text)?.[1];
}

function foundationCall(value: SyntaxNode | null) {
  const node = expressionValue(value);
  const call = node && callSyntax(node);
  if (!node || !call) return;
  const spelling = call.callee.text.replace(/\s/g, "");
  const name = spelling.replace(/^Foundation\./, "");
  return { node, name, lookupName: spelling.split(".")[0], args: call.args,
    labels: call.args.map(arg => arg.childForFieldName("name")?.text) };
}

function literalHttpPath(value: SyntaxNode | null): SwiftHttpPath | undefined {
  const call = foundationCall(value);
  if (call?.name !== "URL" || call.labels.join(",") !== "string") return;
  const text = literalString(call.args[0].childForFieldName("value"));
  if (!text) return;
  const match = /^https?:\/\/[^\s/?#\\]+(\/[^\s?#\\]*)?(?:\?[^\s#]*)?$/.exec(text);
  if (!match) return;
  const path = match[1] ?? "/";
  if (!isStaticHttpPath(path)) return;
  try {
    const url = new URL(text);
    if (url.hostname && !url.username && !url.password && url.pathname === path) {
      return { path, requiredNames: [call.lookupName, "URL.init"] };
    }
  } catch {
    return;
  }
}

function forgetReferences(node: SyntaxNode | null, forget: (name: string) => void): void {
  if (!node) return;
  if (node.type === "simple_identifier") forget(node.text);
  for (const child of children(node)) forgetReferences(child, forget);
}

function swiftHttpFacts(body: SyntaxNode, declaration: Declaration): SwiftHttpFact[] {
  const urls = new Map<string, SwiftHttpPath>();
  const requests = new Map<string, SwiftHttpPath & { method: string }>();
  const facts: SwiftHttpFact[] = [];
  const forget = (name: string) => {
    urls.delete(name);
    requests.delete(name);
  };
  const pathFor = (node: SyntaxNode | null) => node?.type === "simple_identifier" ? urls.get(node.text) : literalHttpPath(node);
  const requestFor = (value: SyntaxNode | null) => {
    if (value?.type === "simple_identifier") return requests.get(value.text);
    const call = foundationCall(value);
    if (call?.name !== "URLRequest" || call.labels.join(",") !== "url") return;
    const path = pathFor(call.args[0].childForFieldName("value"));
    if (path) return { path: path.path, method: "GET", requiredNames: [...path.requiredNames, call.lookupName, "URLRequest.init"] };
  };
  for (const statement of children(children(body, "statements")[0] ?? body)) {
    if (statement.type === "do_statement") {
      const block = children(statement, "statements")[0];
      if (block) facts.push(...swiftHttpFacts(block, declaration));
      forgetReferences(statement, forget);
      continue;
    }
    if (statement.type === "guard_statement") {
      const [binding, name, value, otherwise, block, ...rest] = children(statement);
      const path = binding?.text === "let" && name?.type === "simple_identifier" && otherwise?.type === "else" &&
        block?.type === "statements" && !rest.length ? literalHttpPath(value) : undefined;
      forgetReferences(statement, forget);
      if (path) urls.set(name.text, path);
      continue;
    }
    if (statement.type === "assignment") {
      const target = statement.childForFieldName("target")?.text.replace(/\s/g, "");
      const field = /^(\w+)\.(httpMethod|httpBody)$/.exec(target ?? "");
      const result = statement.childForFieldName("result");
      if (field && statement.childForFieldName("operator")?.text === "=") {
        const [, name, property] = field;
        forgetReferences(result, forget);
        const request = requests.get(name);
        if (request && property === "httpMethod") {
          const method = literalString(result);
          if (method && httpMethods.has(method)) request.method = method;
          else forget(name);
        } else if (!request) forget(name);
        continue;
      }
    }
    const pattern = statement.type === "property_declaration" && children(statement, "pattern").length === 1
      ? statement.childForFieldName("name") : null;
    const name = pattern?.childForFieldName("bound_identifier")?.text;
    const value = pattern ? statement.childForFieldName("value") :
      statement.type === "control_transfer_statement" ? statement.childForFieldName("result") : statement;
    const call = foundationCall(value);
    const header = call && /^(\w+)\.(?:setValue|addValue)$/.exec(call.name);
    if (call && header && requests.has(header[1]) && call.labels.join(",") === ",forHTTPHeaderField") {
      const field = literalString(call.args[1].childForFieldName("value"))?.toLowerCase();
      if (field === "content-type" || field === "accept") {
        forgetReferences(call.args[0].childForFieldName("value"), forget);
        continue;
      }
    }
    let request;
    if (call?.name === "URLSession.shared.data") {
      const input = call.args[0]?.childForFieldName("value") ?? null;
      const labels = call.labels.join(",");
      const path = labels === "from" ? pathFor(input) : undefined;
      request = path ? { ...path, method: "GET" } : labels === "for" ? requestFor(input) : undefined;
    } else if (call?.name === "URLSession.shared.upload" && call.labels.join(",") === "for,from") {
      forgetReferences(call.args[1].childForFieldName("value"), forget);
      request = requestFor(call.args[0].childForFieldName("value"));
    }
    if (call && request) {
      const operation = call.name.replace(".shared.", ".");
      const requiredNames = [...new Set([...request.requiredNames, call.lookupName, operation])];
      facts.push({ kind: "request", ...request, requiredNames,
        file: declaration.node.path, line: location(call.node),
        anchor: { node: declaration.node.id, operation: call.name } });
      if (pattern) forgetReferences(pattern, forget);
      continue;
    }
    const url = name ? literalHttpPath(value) : undefined;
    const setup = name && call?.name === "URLRequest" ? requestFor(value) : undefined;
    if (name && (url || setup)) {
      forget(name);
      if (url) urls.set(name, url);
      if (setup) requests.set(name, setup);
    } else {
      // 지원하지 않는 분기, 재할당 또는 inout 사용 이후에는 이전 요청 값을 연결 근거로 쓰지 않는다.
      forgetReferences(statement, forget);
    }
  }
  return facts;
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

function boundNames(pattern: SyntaxNode): string[] {
  return children(pattern).flatMap(node => node.type === "pattern" ? boundNames(node) :
    node.type === "simple_identifier" ? [node.text] : []);
}

function unescapeIdentifier(name: string): string {
  return name.replace(/^`([^`]+)`$/, "$1");
}

function fileOnlyDeclaration(node: SyntaxNode): boolean {
  const modifiers = children(node, "modifiers")[0];
  return Boolean(modifiers && children(modifiers, "visibility_modifier").some(modifier =>
    modifier.text === "private" || modifier.text === "fileprivate"));
}

function extensionOverloads(body: SyntaxNode, fileOnly: boolean): FoundationShadow[] {
  const overloads: FoundationShadow[] = [];
  for (const member of children(body)) {
    const name = unescapeIdentifier(member.childForFieldName("name")?.text ?? "");
    const parameters = children(member, "parameter").map(parameter =>
      unescapeIdentifier((parameter.childForFieldName("external_name") ?? parameter.childForFieldName("name"))?.text ?? ""));
    // 타입 별칭이나 모듈을 해석하지 못하므로 같은 호출 형태를 제공하는 확장은 보수적으로 처리한다.
    const [first, second] = parameters;
    let key: string | undefined;
    if (member.type === "function_declaration") {
      if (name === "data" && (first === "from" || first === "for")) key = "URLSession.data";
      if (name === "upload" && first === "for" && second === "from") key = "URLSession.upload";
    } else if (member.type === "init_declaration") {
      if (first === "string") key = "URL.init";
      if (first === "url") key = "URLRequest.init";
    }
    if (key) overloads.push({ name: key, fileOnly: fileOnly || fileOnlyDeclaration(member) });
  }
  return overloads;
}

function declarationShadows(members: SyntaxNode[], fileOnly = false): FoundationShadow[] {
  return members.flatMap(member => {
    if (member.type === "import_declaration") {
      if (!member.children.some(node => node && scopedImportKinds.has(node.type))) return [];
      const identifier = children(member, "identifier")[0];
      const names = identifier ? children(identifier, "simple_identifier").map(node => unescapeIdentifier(node.text)) : [];
      const imported = names.at(-1);
      return names.length > 1 && names[0] !== "Foundation" && imported && foundationNames.has(imported)
        ? [{ name: imported, fileOnly: true }] : [];
    }
    const extension = member.childForFieldName("declaration_kind")?.type === "extension";
    const privateMember = fileOnly || fileOnlyDeclaration(member);
    const names = member.type === "property_declaration" ? children(member, "pattern").flatMap(boundNames) :
      extension ? [] : [member.childForFieldName("name")?.text ?? ""];
    const shadows = names.map(unescapeIdentifier).filter(name => foundationNames.has(name))
      .map(name => ({ name, fileOnly: privateMember }));
    if (member.type === "class_declaration" || member.type === "protocol_declaration") {
      const body = member.childForFieldName("body");
      if (body) {
        shadows.push(...declarationShadows(children(body), privateMember));
        if (extension) shadows.push(...extensionOverloads(body, privateMember));
      }
    }
    return shadows;
  });
}

function extractFile(parser: SwiftParser, path: string, text: string, digest: string): SwiftFileFacts {
  const ambiguousMembers: AmbiguousMember[] = [];
  const http: SwiftHttpFact[] = [];
  const shadows: FoundationShadow[] = [];
  const graph: SwiftFileFacts = { ...emptyGraph(), path, digest, calls: [], declarations: [], ambiguousMembers, http,
    foundationShadows: shadows };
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
    const fileMembers = children(tree.rootNode);
    const hasFoundation = fileMembers.some(member => member.type === "import_declaration" && /^import\s+Foundation$/.test(member.text));
    shadows.push(...declarationShadows(fileMembers));
    const httpEnabled = hasFoundation && !tree.rootNode.hasError;
    for (const type of children(tree.rootNode, "class_declaration")) {
      const name = type.childForFieldName("name");
      const body = type.childForFieldName("body");
      const kind = type.childForFieldName("declaration_kind")?.type;
      if (!name || !body || !kind) continue;
      if (kind === "extension") {
        const owner = children(name, "type_identifier").at(-1)?.text;
        if (owner) {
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
        const { shadowed, expressions } = callSiteEvidence(method, methodBody, type, body, fileMembers);
        if (httpEnabled && methodBody.text.includes("URLSession")) {
          const shadowedFoundationNames = new Set([...shadowed].map(unescapeIdentifier));
          http.push(...swiftHttpFacts(methodBody, declaration).filter(fact =>
            !fact.requiredNames.some(name => shadowedFoundationNames.has(name))));
        }
        for (const { expression, callback } of expressions) {
          if (callback?.enumName && shadowed.has(callback.enumName)) continue;
          const call = parseCall(expression, declaration, shadowed);
          if (call) graph.calls.push(callback ? { ...call, callback } : call);
          else graph.unresolvedCalls++;
        }
      }
    }
  } finally {
    tree.release?.();
  }
  return graph;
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

function returnedCallbacks(method: SyntaxNode, statement: SyntaxNode, fileMembers: SyntaxNode[]) {
  if (!/^return\b/.test(statement.text)) return [];
  const value = statement.childForFieldName("result");
  if (!value) return [];
  if (value.type === "lambda_literal") return [{ node: value, callback: {} }];
  const call = callSyntax(value);
  const caseName = call?.callee.type === "prefix_expression" && call.callee.childForFieldName("operation")?.text === "."
    ? call.callee.childForFieldName("target")?.text : undefined;
  const enumName = method.childForFieldName("return_type")?.text;
  if (!call || !caseName || !enumName || !call.args.some(arg => arg.childForFieldName("value")?.type === "lambda_literal")) return [];
  const declarations = fileMembers.filter(member => member.childForFieldName("declaration_kind")?.type === "enum" &&
    member.childForFieldName("name")?.text === enumName);
  const enumBody = declarations.length === 1 && declarations[0].childForFieldName("body");
  if (!enumBody || children(enumBody, "function_declaration").some(item => item.childForFieldName("name")?.text === caseName)) return [];
  const cases = children(enumBody, "enum_entry").filter(item => item.childForFieldName("name")?.text === caseName);
  const parameters = cases.length === 1 ? children(cases[0], "enum_type_parameters") : [];
  if (parameters.length !== 1 || children(cases[0], "simple_identifier").length !== 1) return [];
  const fields = children(parameters[0]);
  const matched = [];
  for (const arg of call.args) {
    const label = fields[0]?.type === "simple_identifier" ? fields.shift()!.text : undefined;
    const type = fields.shift();
    if (!type || arg.childForFieldName("name")?.text !== label) return [];
    const node = arg.childForFieldName("value");
    if (node?.type === "lambda_literal" && type.type === "function_type") matched.push({ node, callback: { enumName, caseName } });
  }
  return fields.length ? [] : matched;
}

function callSiteEvidence(method: SyntaxNode, body: SyntaxNode, owner: SyntaxNode, ownerBody: SyntaxNode, fileMembers: SyntaxNode[]) {
  const shadowed = new Set<string>();
  function remember(name: string | undefined): void {
    if (name) shadowed.add(name);
  }
  for (const parameter of children(method, "parameter")) remember(parameter.childForFieldName("name")?.text);
  const expressions: { expression: SyntaxNode; callback?: Call["callback"] }[] = [];
  const callbacks = new Map<string, NonNullable<Call["callback"]>>();
  const position = (node: SyntaxNode) => `${node.startPosition.row}:${node.startPosition.column}`;
  function visit(node: SyntaxNode, nested: boolean, callback?: Call["callback"]): void {
    if (node.type === "call_expression") {
      if (!nested) expressions.push({ expression: node, callback });
    }
    if (["function_declaration", "class_declaration", "typealias_declaration", "type_parameter"].includes(node.type)) {
      remember(node.childForFieldName("name")?.text ?? children(node)[0]?.text);
    }
    const binding = node.childForFieldName("bound_identifier");
    if (binding) shadowed.add(binding.text);
    if (!nested && !callback && node.type === "control_transfer_statement") {
      for (const candidate of returnedCallbacks(method, node, fileMembers)) {
        if (!candidate.node.childForFieldName("captures") && !candidate.node.childForFieldName("type")) {
          callbacks.set(position(candidate.node), candidate.callback);
        }
      }
    }
    const deferred = !nested && node.type === "lambda_literal" ? callbacks.get(position(node)) : undefined;
    const childNested = nested || node.type === "function_declaration" || (node.type === "lambda_literal" && !deferred);
    for (const child of children(node)) visit(child, childNested, deferred ?? callback);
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
  return { shadowed, expressions };
}

function findSwiftMethod(root: SyntaxNode, node: CodeNode): SyntaxNode | undefined {
  const occurrences = new Map<string, number>();
  const matches = children(root, "class_declaration").flatMap((type) => {
    const owner = type.childForFieldName("name");
    const kind = type.childForFieldName("declaration_kind")?.type;
    const body = type.childForFieldName("body");
    if (!owner || !body || !swiftTypeKinds.has(kind ?? "")) return [];
    return children(body, "function_declaration").flatMap(method => {
      const identity = swiftMethod(node.path, owner.text, method);
      if (!identity) return [];
      const count = occurrences.get(identity.id) ?? 0;
      occurrences.set(identity.id, count + 1);
      const id = count ? `${identity.id}#${count}` : identity.id;
      return id === node.id && location(method) === node.line ? [method] : [];
    });
  });
  return matches.length === 1 ? matches[0] : undefined;
}

export async function readSwiftDeclaration(source: string, node: CodeNode): Promise<{ line: number; text: string } | undefined> {
  const tree = (await swiftParser()).parse(source);
  try {
    let declaration: SyntaxNode | undefined;
    if (node.kind === "function") declaration = findSwiftMethod(tree.rootNode, node);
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
    const current = cached?.foundationShadows && cached.http ? cached : undefined;
    if (current && !changedPaths.has(path)) {
      facts.push(current);
      continue;
    }
    const text = sources.read ? await sources.read(path) : await readSource(root, filename);
    const digest = createHash("sha256").update(text).digest("hex");
    if (current?.digest === digest) {
      facts.push(current);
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
  const shadows = new Map<string, (FoundationShadow & { file: string })[]>();
  for (const file of snapshot.files) {
    for (const shadow of file.foundationShadows ?? []) {
      const matches = shadows.get(shadow.name) ?? [];
      matches.push({ ...shadow, file: file.path });
      shadows.set(shadow.name, matches);
    }
  }
  // 상속과 extension이 다른 파일에서 이름을 제공할 수 있어 모듈을 구별할 근거가 없으면 연결을 보류한다.
  graph.http = snapshot.files.flatMap(file => (file.http ?? [])
    .filter(fact => fact.requiredNames && !fact.requiredNames.some(name => shadows.get(name)?.some(shadow =>
      !shadow.fileOnly || shadow.file === fact.file)))
    .map(({ requiredNames, ...fact }) => fact));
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

  for (const call of snapshot.files.flatMap((file) => file.calls)) {
    const name = call.signature.slice(0, call.signature.indexOf("("));
    if (ambiguousMembers.get(call.qualifier ?? call.caller.type.label)?.has(name) ||
        (call.callback?.enumName && call.callback.caseName && ambiguousMembers.get(call.callback.enumName)?.has(call.callback.caseName))) {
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
      graph.relations.push({ from: call.caller.node.id, to: candidates[0].node.id,
        kind: call.callback ? "callback" : "calls", path: call.caller.node.path, line: call.line });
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
