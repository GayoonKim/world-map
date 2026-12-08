import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { CodeNode, Graph } from "./graph.js";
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

export interface SwiftFileFacts extends Graph {
  path: string;
  digest: string;
  calls: Call[];
  declarations: Declaration[];
  ambiguousMembers?: AmbiguousMember[];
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

function callSiteEvidence(method: SyntaxNode, body: SyntaxNode, owner: SyntaxNode, ownerBody: SyntaxNode) {
  const shadowed = new Set<string>();
  function remember(name: string | undefined): void {
    if (name) shadowed.add(name);
  }
  for (const parameter of children(method, "parameter")) remember(parameter.childForFieldName("name")?.text);
  const expressions: SyntaxNode[] = [];
  function visit(node: SyntaxNode, nested: boolean): void {
    if (node.type === "call_expression") {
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
