import { posix } from "node:path";
import ts from "typescript";
import type { CodeNode, CodeRelation, Graph } from "./graph.js";

const sourceRoot = "/worldmap";

type NamedFunction = ts.FunctionDeclaration & { name: ts.Identifier; body: ts.Block };

function topLevelFunctions(source: ts.SourceFile): NamedFunction[] {
  const names = new Map<string, NamedFunction[]>();
  for (const statement of source.statements) {
    if (!ts.isFunctionDeclaration(statement) || !statement.name || !statement.body) continue;
    const group = names.get(statement.name.text) ?? [];
    group.push(statement as NamedFunction);
    names.set(statement.name.text, group);
  }
  return [...names.values()].filter(group => group.length === 1).map(([declaration]) => declaration);
}

function lineOf(source: ts.SourceFile, node: ts.Node): number {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

function importedSource(checker: ts.TypeChecker, symbol: ts.Symbol): ts.SourceFile | undefined {
  const [binding] = symbol.declarations ?? [];
  if (!binding) return;
  let clause: ts.ImportClause;
  if (ts.isImportSpecifier(binding) && !binding.isTypeOnly) clause = binding.parent.parent;
  else if (ts.isImportClause(binding)) clause = binding;
  else return;
  if (clause.isTypeOnly || !ts.isImportDeclaration(clause.parent)) return;
  const { moduleSpecifier } = clause.parent;
  if (!ts.isStringLiteral(moduleSpecifier)) return;
  const request = moduleSpecifier.text.replaceAll("\\", "/");
  if (!/^\.\.?\//.test(request)) return;
  const importer = clause.getSourceFile().fileName.slice(sourceRoot.length + 1);
  const path = posix.join(posix.dirname(importer), request);
  if (path === ".." || path.startsWith("../")) return;
  const module = checker.getSymbolAtLocation(moduleSpecifier)?.valueDeclaration;
  if (module && ts.isSourceFile(module)) return module;
}

function callTarget(
  checker: ts.TypeChecker, name: ts.Identifier, source: ts.SourceFile,
  declarations: ReadonlyMap<ts.Node, CodeNode>,
): CodeNode | undefined {
  const symbol = checker.getSymbolAtLocation(name);
  if (!symbol) return;
  const alias = Boolean(symbol.flags & ts.SymbolFlags.Alias);
  const targetSource = alias ? importedSource(checker, symbol) : source;
  if (!targetSource) return;
  const exportBindings = alias ? checker.getImmediateAliasedSymbol(symbol)?.declarations : undefined;
  if (exportBindings?.some(binding =>
    ts.isExportSpecifier(binding) && (binding.isTypeOnly || binding.parent.parent.isTypeOnly))) return;
  const target = alias ? checker.getAliasedSymbol(symbol) : symbol;
  let result: CodeNode | undefined;
  for (const declaration of target.declarations ?? []) {
    if (declaration.getSourceFile() !== targetSource) continue;
    const node = declarations.get(declaration);
    if (!node) continue;
    if (result) return;
    result = node;
  }
  return result;
}

export function resolveTypeScriptGraph(
  sources: ReadonlyMap<string, string>,
): Pick<Graph, "nodes" | "relations" | "unresolvedCalls"> {
  const files = new Map([...sources].map(([path, text]) => [sourceRoot + "/" + path, text]));
  const options: ts.CompilerOptions = {
    noEmit: true,
    noLib: true,
    types: [],
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.Latest,
  };
  // 모듈 해석 중에도 등록 범위와 제외 규칙을 통과한 소스만 읽는다.
  const program = ts.createProgram([...files.keys()], options, {
    getSourceFile(file, target) {
      const text = files.get(file);
      return text === undefined ? undefined : ts.createSourceFile(file, text, target, true);
    },
    fileExists: file => files.has(file),
    readFile: file => files.get(file),
    getCurrentDirectory: () => sourceRoot,
    getCanonicalFileName: file => file,
    useCaseSensitiveFileNames: () => true,
    getDefaultLibFileName: () => "lib.d.ts",
    getNewLine: () => "\n",
    writeFile: () => { throw new Error("TypeScript 소스 분석은 파일을 출력하지 않습니다."); },
  });
  const declarations = new Map<NamedFunction, CodeNode>();
  for (const path of sources.keys()) {
    const source = program.getSourceFile(sourceRoot + "/" + path);
    if (!source) continue;
    for (const declaration of topLevelFunctions(source)) {
      const label = declaration.name.text;
      declarations.set(declaration, {
        id: "typescript:" + path + ":" + label,
        kind: "function", path, label, line: lineOf(source, declaration),
      });
    }
  }

  const checker = program.getTypeChecker();
  const relations: CodeRelation[] = [];
  let unresolvedCalls = 0;
  for (const [declaration, node] of declarations) {
    const source = declaration.getSourceFile();
    function visit(child: ts.Node): void {
      // 중첩 구현과 타입 전용 구문은 바깥 함수의 실행 범위에서 제외한다.
      if (ts.isFunctionLike(child) || ts.isClassLike(child) || ts.isTypeNode(child) ||
          ts.isInterfaceDeclaration(child) || ts.isTypeAliasDeclaration(child)) return;
      if (ts.isCallExpression(child)) {
        const target = ts.isIdentifier(child.expression) && !child.questionDotToken
          ? callTarget(checker, child.expression, source, declarations)
          : undefined;
        if (target) {
          relations.push({ from: node.id, to: target.id, kind: "calls", path: node.path, line: lineOf(source, child) });
        } else unresolvedCalls++;
      }
      ts.forEachChild(child, visit);
    }
    for (const parameter of declaration.parameters) visit(parameter);
    visit(declaration.body);
  }
  return { nodes: [...declarations.values()], relations, unresolvedCalls };
}

export function readTypeScriptDeclaration(text: string, node: CodeNode): { line: number; text: string } | undefined {
  const source = ts.createSourceFile(node.path, text, ts.ScriptTarget.Latest, true);
  const declaration = topLevelFunctions(source).find(item => item.name.text === node.label && lineOf(source, item) === node.line);
  if (declaration) return { line: node.line, text: declaration.getText(source) };
}
