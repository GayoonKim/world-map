import { posix } from "node:path";
import ts from "typescript";
import type { CodeNode, CodeRelation, Graph } from "./graph.js";

const sourceRoot = "/worldmap";

type NamedFunction = ts.FunctionDeclaration & { name: ts.Identifier; body: ts.Block };
type NamedMethod = ts.MethodDeclaration & { name: ts.Identifier; body: ts.Block };
type Callable = NamedFunction | NamedMethod;
type ScriptLanguage = "typescript" | "javascript";
type MethodReceiver = ts.VariableDeclaration | ts.ClassDeclaration;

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

export function fileCallables(source: ts.SourceFile, path: string, language: ScriptLanguage): { declaration: Callable; node: CodeNode }[] {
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
      add(property as NamedMethod, owner + "." + name, language + "-method:" + JSON.stringify([path, owner, name]));
    }
  }

  for (const declaration of functions) {
    const name = declaration.name.text;
    add(declaration, name, language + ":" + path + ":" + name);
    const object = returnedObject(declaration);
    if (object) addMethods(name, object);
  }

  for (const item of source.statements) {
    if (ts.isClassDeclaration(item) && item.name) {
      const owner = item.name.text;
      for (const member of item.members) {
        if (!ts.isMethodDeclaration(member) || !ts.isIdentifier(member.name) || !member.body || !staticMember(member)) continue;
        const name = member.name.text;
        add(member as NamedMethod, owner + "." + name, language + "-static-method:" + JSON.stringify([path, owner, name]));
      }
    }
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

function constDeclaration(declaration: ts.VariableDeclaration): boolean {
  return ts.isVariableDeclarationList(declaration.parent) && Boolean(declaration.parent.flags & ts.NodeFlags.Const);
}

function methodReceiver(declaration: ts.Declaration | undefined): MethodReceiver | undefined {
  if (!declaration) return;
  if (ts.isClassDeclaration(declaration) && ts.isSourceFile(declaration.parent)) return declaration;
  if (ts.isVariableDeclaration(declaration) && constDeclaration(declaration)) return declaration;
}

function receiverDeclaration(checker: ts.TypeChecker, name: ts.Identifier): MethodReceiver | undefined {
  const binding = valueBinding(checker, name);
  const declaration = binding?.symbol.valueDeclaration;
  if (binding && declaration?.getSourceFile() === binding.source) return methodReceiver(declaration);
}

function staticMember(member: ts.ClassElement): boolean {
  return Boolean(ts.getCombinedModifierFlags(member) & ts.ModifierFlags.Static);
}

function changesProperty(node: ts.Expression): boolean {
  while (ts.isParenthesizedExpression(node.parent) || ts.isAsExpression(node.parent) ||
    ts.isTypeAssertionExpression(node.parent) || ts.isNonNullExpression(node.parent)) node = node.parent;
  const parent = node.parent;
  return ts.isBinaryExpression(parent) && parent.left === node &&
    parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment ||
    (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) &&
    (parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken) ||
    ts.isDeleteExpression(parent);
}

function safeReceiverUse(name: ts.Identifier): boolean {
  const parent = name.parent;
  let typeName: ts.Node = name;
  while (ts.isQualifiedName(typeName.parent)) typeName = typeName.parent;
  return ts.isVariableDeclaration(parent) &&
      (parent.name === name || parent.initializer === name && constDeclaration(parent)) ||
    ts.isClassDeclaration(parent) && parent.name === name ||
    ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isExportSpecifier(parent) ||
    ts.isPartOfTypeNode(name) || ts.isTypeQueryNode(typeName.parent) || ts.isTypeOfExpression(parent) ||
    (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === name &&
      !changesProperty(parent) && (!ts.isPropertyAccessExpression(parent) || parent.name.text !== "prototype");
}

function unverifiedReceivers(program: ts.Program, checker: ts.TypeChecker): Set<MethodReceiver> {
  const receivers = new Set<MethodReceiver>();
  function visit(node: ts.Node): void {
    if (ts.isIdentifier(node) && !safeReceiverUse(node)) {
      const parent = node.parent;
      const symbol = ts.isShorthandPropertyAssignment(parent)
        ? checker.getShorthandAssignmentValueSymbol(parent) : checker.getSymbolAtLocation(node);
      const binding = symbol && (symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol);
      let receiver = methodReceiver(binding?.valueDeclaration);
      while (receiver && !receivers.has(receiver)) {
        receivers.add(receiver);
        const value = ts.isVariableDeclaration(receiver) ? receiver.initializer : undefined;
        receiver = value && ts.isIdentifier(value) ? receiverDeclaration(checker, value) : undefined;
      }
    }
    ts.forEachChild(node, visit);
  }

  for (const source of program.getSourceFiles()) visit(source);
  return receivers;
}

function usesThisOrSuper(node: ts.Node): boolean {
  return node.kind === ts.SyntaxKind.ThisKeyword || node.kind === ts.SyntaxKind.SuperKeyword ||
    ts.forEachChild(node, usesThisOrSuper) === true;
}

function uniqueMethod(
  members: readonly (ts.ClassElement | ts.ObjectLiteralElementLike)[], name: string,
  declarations: ReadonlyMap<ts.Node, CodeNode>,
): ts.MethodDeclaration | undefined {
  let target: ts.MethodDeclaration | undefined;
  for (const member of members) {
    if (ts.isSpreadAssignment(member) || member.name && ts.isComputedPropertyName(member.name)) return;
    if (!member.name || (!ts.isIdentifier(member.name) && !ts.isStringLiteral(member.name)) || member.name.text !== name) continue;
    if (target || !ts.isMethodDeclaration(member) || !declarations.has(member)) return;
    target = member;
  }
  return target;
}

function methodTarget(
  checker: ts.TypeChecker, access: ts.PropertyAccessExpression, declarations: ReadonlyMap<ts.Node, CodeNode>,
  unverified: ReadonlySet<MethodReceiver>,
): ts.MethodDeclaration | undefined {
  if (!ts.isIdentifier(access.expression) || ts.isOptionalChain(access)) return;
  const receiver = receiverDeclaration(checker, access.expression);
  if (!receiver || unverified.has(receiver)) return;
  if (ts.isClassDeclaration(receiver)) {
    if (receiver.heritageClauses?.some(clause => clause.token === ts.SyntaxKind.ExtendsKeyword) ||
        ts.getDecorators(receiver)?.length || usesThisOrSuper(receiver) ||
        receiver.members.some(member => ts.isClassStaticBlockDeclaration(member) ||
          member.name && ts.isComputedPropertyName(member.name) ||
          staticMember(member) && ts.isPropertyDeclaration(member) ||
          ts.canHaveDecorators(member) && ts.getDecorators(member)?.length)) return;
    return uniqueMethod(receiver.members.filter(staticMember), access.name.text, declarations);
  }
  if (!receiver.initializer) return;
  const initializer = receiver.initializer;
  let object: ts.ObjectLiteralExpression | undefined;
  if (ts.isObjectLiteralExpression(initializer)) object = initializer;
  else if (ts.isCallExpression(initializer) && !initializer.questionDotToken && ts.isIdentifier(initializer.expression)) {
    const factory = functionTarget(checker, initializer.expression, declarations);
    if (factory) object = returnedObject(factory);
  }
  if (object && !usesThisOrSuper(object)) return uniqueMethod(object.properties, access.name.text, declarations);
}

function visitRuntimeSyntax(node: ts.Node, visit: (node: ts.Node) => void): void {
  if (ts.isFunctionLike(node) || ts.isClassLike(node) || ts.isTypeNode(node) ||
      ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
  visit(node);
  ts.forEachChild(node, child => visitRuntimeSyntax(child, visit));
}

function scriptProgram(
  sources: ReadonlyMap<string, string>, language: ScriptLanguage,
): ts.Program {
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
  return ts.createProgram([...files.keys()], options, host);
}

export function resolveScriptGraph(
  sources: ReadonlyMap<string, string>, language: ScriptLanguage,
): Pick<Graph, "nodes" | "relations" | "unresolvedCalls"> {
  const program = scriptProgram(sources, language);
  const declarations = new Map<Callable, CodeNode>();
  for (const path of sources.keys()) {
    const source = program.getSourceFile(sourceRoot + "/" + path);
    if (!source) continue;
    for (const { declaration, node } of fileCallables(source, path, language)) declarations.set(declaration, node);
  }

  const checker = program.getTypeChecker();
  const unverified = unverifiedReceivers(program, checker);
  const relations: CodeRelation[] = [];
  let unresolvedCalls = 0;
  for (const [declaration, node] of declarations) {
    const source = declaration.getSourceFile();
    function visit(child: ts.Node): void {
      if (!ts.isCallExpression(child)) return;
      let targetDeclaration: ts.Node | undefined;
      if (!child.questionDotToken) {
        if (ts.isIdentifier(child.expression)) targetDeclaration = functionTarget(checker, child.expression, declarations);
        else if (ts.isPropertyAccessExpression(child.expression)) {
          targetDeclaration = methodTarget(checker, child.expression, declarations, unverified);
        }
      }
      const target = targetDeclaration && declarations.get(targetDeclaration as Callable);
      if (target) {
        relations.push({ from: node.id, to: target.id, kind: "calls", path: node.path, line: lineOf(source, child) });
      } else unresolvedCalls++;
    }
    for (const parameter of declaration.parameters) visitRuntimeSyntax(parameter, visit);
    visitRuntimeSyntax(declaration.body, visit);
  }
  return { nodes: [...declarations.values()], relations, unresolvedCalls };
}

export function readScriptDeclaration(text: string, node: CodeNode): { line: number; text: string } | undefined {
  const source = ts.createSourceFile(node.path, text, ts.ScriptTarget.Latest, true);
  const language = node.path.endsWith(".js") ? "javascript" : "typescript";
  const callable = fileCallables(source, node.path, language).find(item => item.node.id === node.id && item.node.line === node.line);
  if (callable) return { line: node.line, text: callable.declaration.getText(source) };
}
