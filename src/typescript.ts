import { posix } from "node:path";
import ts from "typescript";
import type { CodeNode, CodeRelation, Graph } from "./graph.js";

const sourceRoot = "/worldmap";

type NamedFunction = ts.FunctionDeclaration & { name: ts.Identifier; body: ts.Block };
type NamedMethod = ts.MethodDeclaration & { name: ts.Identifier; body: ts.Block };
type Callable = NamedFunction | NamedMethod;
type ScriptLanguage = "typescript" | "javascript";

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

function returnedObject(declaration: ts.FunctionDeclaration): ts.ObjectLiteralExpression | undefined {
  const { body } = declaration;
  if (!body || declaration.asteriskToken || (ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Async)) return;
  let result: ts.ReturnStatement | undefined;
  let multiple = false;
  function visit(node: ts.Node): void {
    if (multiple || ts.isFunctionLike(node) || ts.isClassLike(node)) return;
    if (ts.isReturnStatement(node)) {
      if (result) multiple = true;
      else result = node;
    }
    ts.forEachChild(node, visit);
  }
  visit(body);
  if (!multiple && result?.parent === body && result.expression && ts.isObjectLiteralExpression(result.expression)) {
    return result.expression;
  }
}

function fileCallables(source: ts.SourceFile, path: string, language: ScriptLanguage): { declaration: Callable; node: CodeNode }[] {
  const entries: { declaration: Callable; node: CodeNode }[] = [];
  const count = new Map<string, number>();
  const functions = topLevelFunctions(source);

  function add(declaration: Callable, label: string, id: string): void {
    entries.push({ declaration, node: { id, kind: "function", path, label, line: lineOf(source, declaration) } });
    count.set(id, (count.get(id) ?? 0) + 1);
  }

  function addMethods(owner: string, object: ts.ObjectLiteralExpression): void {
    for (const property of object.properties) {
      if (!ts.isMethodDeclaration(property) || !ts.isIdentifier(property.name) || !property.body) continue;
      const name = property.name.text;
      add(property as NamedMethod, owner + "." + name, "typescript-method:" + JSON.stringify([path, owner, name]));
    }
  }

  for (const declaration of functions) {
    const name = declaration.name.text;
    add(declaration, name, language + ":" + path + ":" + name);
    const object = language === "typescript" && returnedObject(declaration);
    if (object) addMethods(name, object);
  }

  if (language === "javascript") return entries;

  for (const item of source.statements) {
    if (!ts.isVariableStatement(item) || !(item.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const binding of item.declarationList.declarations) {
      if (ts.isIdentifier(binding.name) && binding.initializer && ts.isObjectLiteralExpression(binding.initializer)) {
        addMethods(binding.name.text, binding.initializer);
      }
    }
  }

  return entries.filter(({ node }) => count.get(node.id) === 1);
}

function relativeModule(request: string, importer: string): string | undefined {
  const normalized = request.replaceAll("\\", "/");
  if (!/^\.\.?\//.test(normalized)) return;
  const directory = posix.dirname(importer.slice(sourceRoot.length + 1));
  const path = posix.join(directory, normalized);
  if (path !== ".." && !path.startsWith("../")) return normalized;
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
  if (!ts.isStringLiteral(moduleSpecifier) ||
      !relativeModule(moduleSpecifier.text, clause.getSourceFile().fileName)) return;
  const module = checker.getSymbolAtLocation(moduleSpecifier)?.valueDeclaration;
  if (module && ts.isSourceFile(module)) return module;
}

function valueBinding(
  checker: ts.TypeChecker, name: ts.Identifier,
): { symbol: ts.Symbol; source: ts.SourceFile } | undefined {
  const symbol = checker.getSymbolAtLocation(name);
  if (!symbol) return;
  if (!(symbol.flags & ts.SymbolFlags.Alias)) return { symbol, source: name.getSourceFile() };

  const source = importedSource(checker, symbol);
  if (!source) return;
  const exports = checker.getImmediateAliasedSymbol(symbol)?.declarations;
  if (exports?.some(binding =>
    ts.isExportSpecifier(binding) && (binding.isTypeOnly || binding.parent.parent.isTypeOnly))) return;
  return { symbol: checker.getAliasedSymbol(symbol), source };
}

function functionTarget(
  checker: ts.TypeChecker, name: ts.Identifier, declarations: ReadonlyMap<ts.Node, CodeNode>,
): ts.FunctionDeclaration | undefined {
  const binding = valueBinding(checker, name);
  if (!binding) return;
  let result: ts.FunctionDeclaration | undefined;
  for (const declaration of binding.symbol.declarations ?? []) {
    if (declaration.getSourceFile() !== binding.source || !ts.isFunctionDeclaration(declaration) ||
        !declarations.has(declaration)) continue;
    if (result) return;
    result = declaration;
  }
  return result;
}

function constReceiver(checker: ts.TypeChecker, name: ts.Identifier): ts.VariableDeclaration | undefined {
  const binding = valueBinding(checker, name);
  const declaration = binding?.symbol.valueDeclaration;
  if (binding && declaration?.getSourceFile() === binding.source && ts.isVariableDeclaration(declaration) &&
      ts.isVariableDeclarationList(declaration.parent) && (declaration.parent.flags & ts.NodeFlags.Const)) return declaration;
}

function receiversWithPropertyWrites(program: ts.Program, checker: ts.TypeChecker): Set<ts.VariableDeclaration> {
  const receivers = new Set<ts.VariableDeclaration>();

  function visit(node: ts.Node): void {
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && ts.isIdentifier(node.expression)) {
      const parent = node.parent;
      const assigned = ts.isBinaryExpression(parent) && parent.left === node &&
        parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
      const incremented = (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) &&
        (parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken);
      if (assigned || incremented || ts.isDeleteExpression(parent)) {
        let receiver = constReceiver(checker, node.expression);
        while (receiver && !receivers.has(receiver)) {
          receivers.add(receiver);
          const initializer = receiver.initializer;
          receiver = initializer && ts.isIdentifier(initializer) ? constReceiver(checker, initializer) : undefined;
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  for (const source of program.getSourceFiles()) visit(source);
  return receivers;
}

function methodTarget(
  checker: ts.TypeChecker, access: ts.PropertyAccessExpression, declarations: ReadonlyMap<ts.Node, CodeNode>,
  writtenReceivers: ReadonlySet<ts.VariableDeclaration>,
): ts.MethodDeclaration | undefined {
  if (!ts.isIdentifier(access.expression) || ts.isOptionalChain(access)) return;
  const receiver = constReceiver(checker, access.expression);
  if (!receiver?.initializer || writtenReceivers.has(receiver)) return;
  const initializer = receiver.initializer;
  let object: ts.ObjectLiteralExpression | undefined;
  if (ts.isObjectLiteralExpression(initializer)) object = initializer;
  else if (ts.isCallExpression(initializer) && !initializer.questionDotToken && ts.isIdentifier(initializer.expression)) {
    const factory = functionTarget(checker, initializer.expression, declarations);
    if (factory) object = returnedObject(factory);
  }
  if (!object) return;

  // 인터페이스의 선언 대신 수신 객체의 리터럴에서 유일한 실제 본문을 찾는다.
  let target: ts.MethodDeclaration | undefined;
  for (const property of object.properties) {
    if (ts.isSpreadAssignment(property) || (property.name && ts.isComputedPropertyName(property.name))) return;
    if (!property.name || (!ts.isIdentifier(property.name) && !ts.isStringLiteral(property.name)) ||
        property.name.text !== access.name.text) continue;
    if (target || !ts.isMethodDeclaration(property) || !declarations.has(property)) return;
    target = property;
  }
  return target;
}

export function resolveScriptGraph(
  sources: ReadonlyMap<string, string>, language: ScriptLanguage,
): Pick<Graph, "nodes" | "relations" | "unresolvedCalls"> {
  const files = new Map([...sources].map(([path, text]) => [sourceRoot + "/" + path, text]));
  const options: ts.CompilerOptions = {
    noEmit: true,
    noLib: true,
    allowJs: language === "javascript",
    types: [],
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.Latest,
  };
  // 모듈 해석 중에도 등록 범위와 제외 규칙을 통과한 소스만 읽는다.
  const host: ts.CompilerHost = {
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
    writeFile: () => { throw new Error("소스 분석은 파일을 출력하지 않습니다."); },
    resolveModuleNames(names, importer) {
      return names.map(name => {
        const request = relativeModule(name, importer);
        return request ? ts.resolveModuleName(request, importer, options, host).resolvedModule : undefined;
      });
    },
  };
  const program = ts.createProgram([...files.keys()], options, host);
  const declarations = new Map<Callable, CodeNode>();
  for (const path of sources.keys()) {
    const source = program.getSourceFile(sourceRoot + "/" + path);
    if (!source) continue;
    for (const { declaration, node } of fileCallables(source, path, language)) declarations.set(declaration, node);
  }

  const checker = program.getTypeChecker();
  const writtenReceivers = language === "typescript" ? receiversWithPropertyWrites(program, checker) : undefined;
  const relations: CodeRelation[] = [];
  let unresolvedCalls = 0;
  for (const [declaration, node] of declarations) {
    const source = declaration.getSourceFile();
    function visit(child: ts.Node): void {
      // 중첩 구현과 타입 전용 구문은 바깥 함수의 실행 범위에서 제외한다.
      if (ts.isFunctionLike(child) || ts.isClassLike(child) || ts.isTypeNode(child) ||
          ts.isInterfaceDeclaration(child) || ts.isTypeAliasDeclaration(child)) return;
      if (ts.isCallExpression(child)) {
        let targetDeclaration: ts.Node | undefined;
        if (!child.questionDotToken) {
          if (ts.isIdentifier(child.expression)) targetDeclaration = functionTarget(checker, child.expression, declarations);
          else if (writtenReceivers && ts.isPropertyAccessExpression(child.expression)) {
            targetDeclaration = methodTarget(checker, child.expression, declarations, writtenReceivers);
          }
        }
        const target = targetDeclaration && declarations.get(targetDeclaration as Callable);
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

export function readScriptDeclaration(text: string, node: CodeNode): { line: number; text: string } | undefined {
  const source = ts.createSourceFile(node.path, text, ts.ScriptTarget.Latest, true);
  const language = node.path.endsWith(".js") ? "javascript" : "typescript";
  const callable = fileCallables(source, node.path, language).find(item => item.node.id === node.id && item.node.line === node.line);
  if (callable) return { line: node.line, text: callable.declaration.getText(source) };
}
