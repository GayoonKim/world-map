import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { CodeNode, Graph, HttpFact, UnresolvedCallSite } from "./graph.js";
import { httpMethods, isStaticHttpPath } from "./group.js";
import { discoverSources, isSwiftSource, readSource } from "./sources.js";
import { swiftGrammar } from "./swift-wasm.js";

type Point = { row: number; column: number };
interface SyntaxNode {
  readonly type: string;
  readonly text: string;
  readonly startPosition: Point;
  readonly endPosition: Point;
  readonly startIndex: number;
  readonly endIndex: number;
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

function parseSwiftSource(parser: SwiftParser, original: string) {
  const tree = parser.parse(original);
  if (!tree.rootNode.hasError) return { tree, input: original };
  // 이 문법 버전은 if/guard 조건의 await 뒤 블록을 후행 클로저로 읽을 수 있다.
  const sites = new Set<number>();
  for (const match of original.matchAll(/\b(?:if|guard)[ \t]+(?:let[ \t]+\w+[ \t]*=[ \t]*(?:try[?!]?[ \t]+)?)?await\b/g)) {
    sites.add(match.index + match[0].length - "await".length);
  }
  if (!sites.size) return { tree, input: original };
  const edits = new Set<number>();
  const bytes = Buffer.from(original);
  function visit(node: SyntaxNode): void {
    if (node.type === "comment" || node.type === "multiline_comment" || node.type.includes("string_literal") ||
        node.type.includes("regex_literal")) return;
    if (node.type === "await" && node.text === "await") {
      const index = original.slice(node.startIndex, node.endIndex) === "await" ? node.startIndex :
        bytes.subarray(0, node.startIndex).toString("utf8").length;
      if (sites.has(index)) edits.add(index);
      return;
    }
    for (const child of node.children) if (child) visit(child);
  }
  visit(tree.rootNode);
  if (!edits.size) return { tree, input: original };
  let input = original;
  for (const index of edits) input = input.slice(0, index) + "     " + input.slice(index + 5);
  const repaired = parser.parse(input);
  if (repaired.rootNode.hasError) {
    repaired.release?.();
    return { tree, input: original };
  }
  tree.release?.();
  return { tree: repaired, input };
}

function children(node: SyntaxNode, type?: string): SyntaxNode[] {
  return node.namedChildren.filter((child): child is SyntaxNode => child !== null && (!type || child.type === type));
}

function location(node: SyntaxNode): number {
  return node.startPosition.row + 1;
}

const swiftTypeKinds = new Set(["class", "struct", "enum", "actor"]);

type Declaration = { node: CodeNode; type: CodeNode; staticMember: boolean; filePrivate: boolean;
  privateMember?: boolean; extensionMember?: boolean };
type Call = { caller: Declaration; qualifier?: string; signature: string; line: number; label?: string;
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
  analysisVersion?: number;
  localTypes?: string[];
  classInheritance?: { type: string; superclass?: string | null }[];
  typeAliases?: { name: string; fileOnly: boolean; targets?: string[] }[];
  typeConformances?: { owner: string; inherited: string[] }[];
  ownerMemberNames?: { owner: string; name: string }[];
  unparsedSites?: UnresolvedCallSite[];
  unresolvedSites?: UnresolvedCallSite[];
}

export const swiftAnalysisVersion = 7;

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

function isSelfReceiver(callee: SyntaxNode): boolean {
  return callee.type === "navigation_expression" && callee.childForFieldName("target")?.type === "self_expression";
}

function callLabel(expression: SyntaxNode): string | undefined {
  const callee = children(expression)[0];
  if (callee?.type === "simple_identifier") return callee.text;
  if (callee?.type !== "navigation_expression") return;
  const member = callee.childForFieldName("suffix")?.childForFieldName("suffix");
  if (member?.type !== "simple_identifier") return;
  const spelling = callee.text.replace(/\s/g, "");
  return spelling.length <= 160 && /^[\p{L}\p{N}_`?.!]+$/u.test(spelling) ? spelling : member.text;
}

function callLine(expression: SyntaxNode): number {
  const callee = children(expression)[0];
  const member = callee?.childForFieldName("suffix")?.childForFieldName("suffix");
  return location(member ?? callee ?? expression);
}

function callShape(node: SyntaxNode): { name: string; qualifier?: string; key: string; self: boolean } | undefined {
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
    if ((target?.type !== "simple_identifier" && target?.type !== "self_expression") ||
        member?.type !== "simple_identifier") return;
    if (target.type === "simple_identifier") qualifier = target.text;
    name = member.text;
  } else return;
  const labels = args.map((arg) => arg.childForFieldName("name")?.text ?? "_");
  return { name, qualifier, key: signature(name, labels), self: isSelfReceiver(callee) };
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

function parseCall(node: SyntaxNode, caller: Declaration, shadowed: Set<string>, closure: boolean): Call | undefined {
  const call = callShape(node);
  if (!call || (closure && !call.self) || (!call.self && shadowed.has(call.qualifier ?? call.name))) return;
  return { caller, qualifier: call.qualifier, signature: call.key, line: callLine(node), label: callLabel(node) };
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

function declarationVisibility(node: SyntaxNode): string | undefined {
  const modifiers = children(node, "modifiers")[0];
  return modifiers && children(modifiers, "visibility_modifier").find(modifier =>
    modifier.text === "private" || modifier.text === "fileprivate")?.text;
}

function fileOnlyDeclaration(node: SyntaxNode): boolean {
  return Boolean(declarationVisibility(node));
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

function supportedOwner(type: SyntaxNode): { name: string; extension: boolean } | undefined {
  const name = type.childForFieldName("name")?.text;
  const kind = type.childForFieldName("declaration_kind")?.type;
  if (!name || !kind) return;
  if (swiftTypeKinds.has(kind)) return { name, extension: false };
  if (kind === "extension" && /^[\p{L}_][\p{L}\p{N}_]*$/u.test(name) && !children(type, "type_constraints").length) {
    return { name, extension: true };
  }
}

function typeReferenceNames(reference: SyntaxNode): string[] {
  if (reference.type === "user_type") {
    const name = children(reference, "type_identifier").at(-1)?.text;
    return name ? [name] : [];
  }
  return reference.type === "protocol_composition_type" ? children(reference).flatMap(typeReferenceNames) : [];
}

function extractFile(parser: SwiftParser, path: string, text: string, digest: string): SwiftFileFacts {
  const ambiguousMembers: AmbiguousMember[] = [];
  const http: SwiftHttpFact[] = [];
  const shadows: FoundationShadow[] = [];
  const localTypes: string[] = [];
  const classInheritance: NonNullable<SwiftFileFacts["classInheritance"]> = [];
  const typeAliases: NonNullable<SwiftFileFacts["typeAliases"]> = [];
  const typeConformances: NonNullable<SwiftFileFacts["typeConformances"]> = [];
  const ownerMemberNames: NonNullable<SwiftFileFacts["ownerMemberNames"]> = [];
  const unparsedSites: UnresolvedCallSite[] = [];
  const graph: SwiftFileFacts = { ...emptyGraph(), path, digest, analysisVersion: swiftAnalysisVersion,
    calls: [], declarations: [], ambiguousMembers, http, foundationShadows: shadows,
    localTypes, classInheritance, typeAliases, typeConformances, ownerMemberNames, unparsedSites };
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
  const { tree } = parseSwiftSource(parser, text);
  try {
    if (tree.rootNode.hasError) graph.syntaxIssues++;
    const fileMembers = children(tree.rootNode);
    const hasFoundation = fileMembers.some(member => member.type === "import_declaration" && /^import\s+Foundation$/.test(member.text));
    shadows.push(...declarationShadows(fileMembers));
    for (const member of fileMembers) {
      const name = member.childForFieldName("name");
      if (!name) continue;
      if (member.type === "typealias_declaration") {
        const targets = children(member).flatMap(typeReferenceNames);
        typeAliases.push({ name: name.text, fileOnly: fileOnlyDeclaration(member), targets });
      } else if (member.type === "class_declaration" || member.type === "protocol_declaration") {
        const inherited = children(member, "inheritance_specifier")
          .flatMap(specifier => children(specifier).flatMap(typeReferenceNames));
        const owner = name.type === "type_identifier" ? name.text : typeReferenceNames(name)[0];
        if (owner && inherited.length) typeConformances.push({ owner, inherited });
      }
    }
    const httpEnabled = hasFoundation && !tree.rootNode.hasError;
    for (const type of children(tree.rootNode, "class_declaration")) {
      const name = type.childForFieldName("name");
      const body = type.childForFieldName("body");
      const kind = type.childForFieldName("declaration_kind")?.type;
      if (!name || !body || !kind) continue;
      const identity = supportedOwner(type);
      const owner = identity?.name ?? (kind === "extension" ? children(name, "type_identifier").at(-1)?.text : undefined);
      if (owner) {
        for (const member of children(body)) {
          const names = member.type === "property_declaration" ? children(member, "pattern").flatMap(boundNames) :
            ["class_declaration", "typealias_declaration"].includes(member.type)
              ? [member.childForFieldName("name")?.text] : [];
          for (const name of names) if (name) ownerMemberNames.push({ owner, name: unescapeIdentifier(name) });
        }
      }
      if (!identity && kind === "extension") {
        const owner = children(name, "type_identifier").at(-1)?.text;
        if (owner) {
          for (const method of children(body, "function_declaration")) {
            const methodName = method.childForFieldName("name");
            if (methodName) ambiguousMembers.push({ owner, name: methodName.text });
          }
        }
        continue;
      }
      if (!identity) continue;
      const typeNode: CodeNode = {
        id: JSON.stringify([identity.extension ? "extension" : "type", path, identity.name]),
        kind: "type", label: name.text, path, line: location(type),
      };
      if (!identity.extension) {
        addNode(typeNode, file);
        if (fileOnlyDeclaration(type)) localTypes.push(typeNode.id);
        if (kind === "class") {
          const inherited = children(type, "inheritance_specifier")[0];
          const reference = inherited?.childForFieldName("inherits_from");
          const identifiers = reference?.type === "user_type" ? children(reference, "type_identifier") : [];
          const superclass = identifiers.length === 1 && !inherited?.hasError ? identifiers[0].text : null;
          classInheritance.push(inherited ? { type: typeNode.id, superclass } : { type: typeNode.id });
        }
      }
      const fileOnlyType = fileOnlyDeclaration(type);
      for (const method of children(body, "function_declaration")) {
        const methodBody = method.childForFieldName("body");
        const declared = swiftMethod(path, identity.name, method);
        if (!declared || !methodBody) continue;
        const parameters = children(method, "parameter");
        const methodName = method.childForFieldName("name");
        if (methodName && (method.hasError || method.childForFieldName("default_value") ||
            parameters.some(parameter => parameter.text.trimEnd().endsWith("...")))) {
          ambiguousMembers.push({ owner: name.text, name: methodName.text });
        }
        const { staticMember, key, id } = declared;
        const visibility = declarationVisibility(method);
        const node: CodeNode = {
          id,
          kind: "function", label: key, path, line: location(method),
        };
        addNode(node, identity.extension ? file : typeNode);
        const declaration: Declaration = {
          node, type: typeNode, staticMember,
          filePrivate: fileOnlyType || Boolean(visibility),
          privateMember: visibility === "private",
          extensionMember: identity.extension,
        };
        if (!method.hasError) graph.declarations.push(declaration);
        if (methodBody.hasError) continue;
        const { shadowed, expressions } = callSiteEvidence(method, methodBody, type, body, fileMembers);
        if (httpEnabled && methodBody.text.includes("URLSession")) {
          const shadowedFoundationNames = new Set([...shadowed].map(unescapeIdentifier));
          http.push(...swiftHttpFacts(methodBody, declaration).filter(fact =>
            !fact.requiredNames.some(name => shadowedFoundationNames.has(name))));
        }
        for (const { expression, callback, closure, passed } of expressions) {
          const available = (!closure || callback || passed) && (!callback?.enumName || !shadowed.has(callback.enumName));
          const call = available ? parseCall(expression, declaration, shadowed, closure && !callback) : undefined;
          if (call) graph.calls.push(callback || closure ? { ...call, callback: callback ?? {} } : call);
          else {
            graph.unresolvedCalls++;
            const label = callLabel(expression);
            if (label) unparsedSites.push({ caller: node.id, path, line: callLine(expression), label });
          }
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
  const modifierList = children(method, "modifiers")[0];
  const staticMember = method.children.some(child => child?.type === "class") ||
    Boolean(modifierList && children(modifierList, "property_modifier").some(modifier =>
      modifier.text === "static" || modifier.text === "class"));
  const parameterTypes = parameters.map(parameter =>
    children(parameter).filter(item => item.type !== "simple_identifier").map(item => item.text.replace(/\s/g, "")),
  );
  // 기존 게시본의 함수 ID는 특성을 포함한 수식어 전체 텍스트에서 static을 찾는다.
  const publishedStatic = /\bstatic\b/.test(modifierList?.text ?? "");
  const id = JSON.stringify(["function", path, owner, publishedStatic, key, parameterTypes]);
  return { key, staticMember, id };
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
  const expressions: { expression: SyntaxNode; closure: boolean; passed: boolean; callback?: Call["callback"] }[] = [];
  const callbacks = new Map<string, NonNullable<Call["callback"]>>();
  const argumentsWithClosures = new Set<string>();
  const position = (node: SyntaxNode) => `${node.startPosition.row}:${node.startPosition.column}`;
  function visit(node: SyntaxNode, lexical: boolean, closure = false, passed = false, callback?: Call["callback"]): void {
    if (lexical && node.type === "call_expression") {
      expressions.push({ expression: node, closure, passed, callback });
      const suffix = children(node, "call_suffix")[0];
      if (suffix) {
        for (const lambda of children(suffix, "lambda_literal")) argumentsWithClosures.add(position(lambda));
        for (const args of children(suffix, "value_arguments")) {
          for (const arg of children(args, "value_argument")) {
            const value = arg.childForFieldName("value");
            if (value?.type === "lambda_literal") argumentsWithClosures.add(position(value));
          }
        }
      }
    }
    if (["function_declaration", "class_declaration", "typealias_declaration", "type_parameter"].includes(node.type)) {
      remember(node.childForFieldName("name")?.text ?? children(node)[0]?.text);
    }
    const binding = node.childForFieldName("bound_identifier");
    if (binding) shadowed.add(binding.text);
    if (lexical && !closure && !callback && node.type === "control_transfer_statement") {
      for (const candidate of returnedCallbacks(method, node, fileMembers)) {
        if (!candidate.node.childForFieldName("captures") && !candidate.node.childForFieldName("type")) {
          callbacks.set(position(candidate.node), candidate.callback);
        }
      }
    }
    const lambda = node.type === "lambda_literal";
    const childLexical = lexical && node.type !== "function_declaration" && node.type !== "class_declaration";
    const reachableClosure = !closure || passed || Boolean(callback);
    const deferred = lambda && reachableClosure ? callbacks.get(position(node)) : undefined;
    for (const child of children(node)) {
      if (!lambda || child.type === "capture_list") visit(child, childLexical, closure, passed, callback);
      else visit(child, childLexical, true, reachableClosure && argumentsWithClosures.has(position(node)), deferred);
    }
  }
  for (const parameters of [...children(method, "type_parameters"), ...children(owner, "type_parameters")]) visit(parameters, false);
  for (const member of children(ownerBody)) {
    if (member.type === "property_declaration") {
      for (const pattern of children(member, "pattern")) visit(pattern, false);
    } else if (member.type === "class_declaration" || member.type === "typealias_declaration") {
      remember(member.childForFieldName("name")?.text);
    }
  }
  visit(body, true);
  return { shadowed, expressions };
}

function findSwiftMethod(root: SyntaxNode, node: CodeNode): SyntaxNode | undefined {
  const occurrences = new Map<string, number>();
  const matches = children(root, "class_declaration").flatMap((type) => {
    const owner = supportedOwner(type);
    const body = type.childForFieldName("body");
    if (!owner || !body) return [];
    return children(body, "function_declaration").flatMap(method => {
      const identity = swiftMethod(node.path, owner.name, method);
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
  const { tree, input } = parseSwiftSource(await swiftParser(), source);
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
    const { startIndex, endIndex, text } = declaration;
    if (input === source) return { line: location(declaration), text };
    if (input.slice(startIndex, endIndex) === text) return { line: location(declaration), text: source.slice(startIndex, endIndex) };
    if (Buffer.from(input).subarray(startIndex, endIndex).toString("utf8") === text) {
      return { line: location(declaration), text: Buffer.from(source).subarray(startIndex, endIndex).toString("utf8") };
    }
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
    const current = cached?.analysisVersion === swiftAnalysisVersion && cached.foundationShadows && cached.http ? cached : undefined;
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

export function resolveSwiftGraph(snapshot: SwiftSnapshot): Graph & { unresolvedSites: UnresolvedCallSite[] } {
  const graph = { ...emptyGraph(), unresolvedSites: snapshot.files.flatMap(file => file.unparsedSites ?? []) };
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
  const localTypes = new Set(snapshot.files.flatMap(file => file.localTypes ?? []));
  const superclasses = new Map(snapshot.files.flatMap(file => (file.classInheritance ?? [])
    .map(({ type, superclass }) => [type, superclass] as const)));
  const typeAliases = new Map<string, Set<string>>();
  const relatedTypeNames = new Map<string, Set<string>>();
  const memberNames = new Map<string, Set<string>>();
  const ambiguousMembers = new Map<string, Set<string>>();
  function addRelatedType(owner: string, related: string): void {
    const names = relatedTypeNames.get(owner) ?? new Set<string>();
    names.add(related);
    relatedTypeNames.set(owner, names);
  }
  for (const file of snapshot.files) {
    for (const alias of file.typeAliases ?? []) {
      const paths = typeAliases.get(alias.name) ?? new Set<string>();
      paths.add(alias.fileOnly ? file.path : "");
      typeAliases.set(alias.name, paths);
      for (const target of alias.targets ?? []) {
        addRelatedType(target, alias.name);
        addRelatedType(alias.name, target);
      }
    }
    for (const type of file.typeConformances ?? []) {
      for (const inherited of type.inherited) addRelatedType(type.owner, inherited);
    }
    for (const member of file.ownerMemberNames ?? []) {
      const names = memberNames.get(member.owner) ?? new Set<string>();
      names.add(member.name);
      memberNames.set(member.owner, names);
    }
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

  function owner(declaration: Declaration): CodeNode | undefined {
    if (!declaration.extensionMember) return declaration.type;
    const types = topLevelTypes.get(declaration.type.label);
    if (types?.length === 1 && (!localTypes.has(types[0].id) || types[0].path === declaration.node.path)) return types[0];
  }

  function inheritance(type: CodeNode): CodeNode[] | undefined {
    const types: CodeNode[] = [];
    const visited = new Set<string>();
    let current = type;
    while (true) {
      if (visited.has(current.id)) return;
      visited.add(current.id);
      types.push(current);
      const name = superclasses.get(current.id);
      if (name === undefined) return types;
      if (name === null) return;
      const aliases = typeAliases.get(name);
      if (aliases?.has("") || aliases?.has(current.path)) return;
      const visible = (topLevelTypes.get(name) ?? []).filter(parent => !localTypes.has(parent.id) || parent.path === current.path);
      if (!visible.some(parent => superclasses.has(parent.id))) return types;
      if (visible.length !== 1) return;
      current = visible[0];
    }
  }

  function possibleOwnerNames(types: CodeNode[]): Set<string> {
    const names = new Set(types.map(type => type.label));
    // 별칭이나 프로토콜 확장이 제공하는 후보는 정적 분석에서 대상 확정을 보류하는 데만 사용한다.
    for (const name of names) {
      for (const related of relatedTypeNames.get(name) ?? []) names.add(related);
    }
    return names;
  }

  function unresolved(call: Call): void {
    graph.unresolvedCalls++;
    graph.unresolvedSites.push({ caller: call.caller.node.id, path: call.caller.node.path, line: call.line,
      label: call.label ?? call.signature });
  }

  for (const call of snapshot.files.flatMap((file) => file.calls)) {
    const name = call.signature.slice(0, call.signature.indexOf("("));
    const callerOwner = owner(call.caller);
    const types = call.qualifier ? topLevelTypes.get(call.qualifier) : undefined;
    const targetOwner = call.qualifier ? types?.length === 1 ? types[0] : undefined : callerOwner;
    const callerTypes = callerOwner ? inheritance(callerOwner) : [call.caller.type];
    const targetTypes = targetOwner === callerOwner ? callerTypes : targetOwner && inheritance(targetOwner);
    if (!callerTypes || !targetTypes || !targetOwner || (localTypes.has(targetOwner.id) && targetOwner.path !== call.caller.node.path)) {
      unresolved(call);
      continue;
    }
    const targetNames = possibleOwnerNames(targetTypes);
    const callerNames = callerTypes === targetTypes ? targetNames : possibleOwnerNames(callerTypes);
    const receiver = unescapeIdentifier(call.qualifier ?? name);
    if ([...callerNames].some(type => memberNames.get(type)?.has(receiver)) ||
        [...targetNames].some(type => ambiguousMembers.get(type)?.has(name)) ||
        (call.callback?.enumName && call.callback.caseName && ambiguousMembers.get(call.callback.enumName)?.has(call.callback.caseName))) {
      unresolved(call);
      continue;
    }
    const typeCall = Boolean(call.qualifier || call.caller.staticMember);
    const methodCandidates = (declarations.get(call.signature) ?? []).filter(candidate =>
      candidate.staticMember === typeCall && (!candidate.filePrivate || candidate.node.path === call.caller.node.path));
    // 모듈이나 파일 범위를 확정할 수 없는 확장이 같은 서명에 영향을 주면 대상 선택을 보류한다.
    const targetIds = new Set(targetTypes.map(type => type.id));
    const uncertain = methodCandidates.some(candidate => {
      if (!candidate.extensionMember || !targetNames.has(candidate.type.label)) return false;
      const candidateOwner = owner(candidate);
      return !candidateOwner || !targetIds.has(candidateOwner.id);
    });
    const candidates = uncertain ? [] : methodCandidates.filter(candidate => {
      const candidateOwner = owner(candidate);
      if (!candidateOwner || (candidate.privateMember && callerOwner?.id !== candidateOwner.id)) return false;
      return targetIds.has(candidateOwner.id);
    });
    if (candidates.length === 1) {
      graph.relations.push({ from: call.caller.node.id, to: candidates[0].node.id,
        kind: call.callback ? "callback" : "calls", path: call.caller.node.path, line: call.line });
    } else {
      unresolved(call);
    }
  }
  return graph;
}

export async function analyzeSwift(root: string): Promise<Graph> {
  const sources = await discoverSources(root, isSwiftSource);
  if (!sources.files.size) throw new Error("분석할 Swift 파일이 없습니다. 경로와 제외 규칙을 확인해 주세요.");
  return resolveSwiftGraph((await collectSwiftFacts(root, sources)).snapshot);
}
