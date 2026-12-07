import { readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import ts from "typescript";
import type { CodeNode, CodeRelation, FirebaseCallableFact, FlowDiagram, Graph } from "./graph.js";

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
  sources: ReadonlyMap<string, string>, language: ScriptLanguage, library?: { path: string; text: string },
): ts.Program {
  const files = new Map([...sources].map(([path, text]) => [sourceRoot + "/" + path, text]));
  if (library) files.set(library.path, library.text);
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

function firebaseOnCallImport(checker: ts.TypeChecker, name: ts.Identifier): boolean {
  const [binding] = checker.getSymbolAtLocation(name)?.declarations ?? [];
  if (!binding || !ts.isImportSpecifier(binding) || binding.isTypeOnly ||
      (binding.propertyName ?? binding.name).text !== "onCall" || binding.parent.parent.isTypeOnly) return false;
  const module = binding.parent.parent.parent.moduleSpecifier;
  return ts.isStringLiteral(module) && /^firebase-functions\/(?:v[12]\/)?https$/.test(module.text);
}

function firebaseCallableFactory(checker: ts.TypeChecker, name: ts.Identifier): boolean {
  if (firebaseOnCallImport(checker, name)) return true;
  const binding = valueBinding(checker, name);
  const [wrapper, ...others] = binding?.symbol.declarations ?? [];
  if (!wrapper || others.length || wrapper.getSourceFile() !== binding?.source ||
      !ts.isFunctionDeclaration(wrapper) || wrapper.body?.statements.length !== 1) return false;
  const [statement] = wrapper.body.statements;
  const returned = ts.isReturnStatement(statement) && statement.expression && withoutParentheses(statement.expression);
  return !!returned && namedCallExpression(returned) && firebaseOnCallImport(checker, returned.expression);
}

function firebaseExports(program: ts.Program, checker: ts.TypeChecker): FirebaseCallableFact[] {
  const facts: FirebaseCallableFact[] = [];
  for (const source of program.getSourceFiles()) {
    for (const statement of source.statements) {
      if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const) ||
          !statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue;
      for (const binding of statement.declarationList.declarations) {
        const value = binding.initializer && withoutParentheses(binding.initializer);
        if (ts.isIdentifier(binding.name) && value && namedCallExpression(value) && firebaseCallableFactory(checker, value.expression)) {
          facts.push({ kind: "export", name: binding.name.text, file: source.fileName.slice(sourceRoot.length + 1),
            line: lineOf(source, binding) });
        }
      }
    }
  }
  return facts;
}

export function resolveScriptGraph(
  sources: ReadonlyMap<string, string>, language: ScriptLanguage,
): Pick<Graph, "nodes" | "relations" | "unresolvedCalls" | "firebaseCallables"> {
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
  const firebaseCallables = firebaseExports(program, checker);
  return { nodes: [...declarations.values()], relations, unresolvedCalls,
    ...(firebaseCallables.length ? { firebaseCallables } : {}) };
}

function promiseAllAccess(node: ts.Node): node is ts.PropertyAccessExpression & { expression: ts.Identifier } {
  return ts.isPropertyAccessExpression(node) && !ts.isOptionalChain(node) && node.name.text === "all" &&
    ts.isIdentifier(node.expression) && node.expression.text === "Promise";
}

export function collectStandardPromiseAll(
  sources: ReadonlyMap<string, string>, language: ScriptLanguage,
): Map<string, number[]> {
  const positions = new Map<string, number[]>();
  if (![...sources.values()].some(source => source.includes("Promise") && source.includes("all"))) return positions;
  const name = "lib.es2015.promise.d.ts";
  const path = "/worldmap-language/" + name;
  const text = readFileSync(join(dirname(ts.getDefaultLibFilePath({})), name), "utf8");
  const program = scriptProgram(sources, language, { path, text });
  const checker = program.getTypeChecker();
  let possiblyReplaced = false;

  function binding(node: ts.Node): readonly ts.Declaration[] {
    return checker.getSymbolAtLocation(node)?.declarations ?? [];
  }

  for (const file of sources.keys()) {
    const source = program.getSourceFile(sourceRoot + "/" + file)!;
    const calls: number[] = [];
    function visit(node: ts.Node): void {
      if (ts.isIdentifier(node) && node.text === "Promise") {
        const parent = node.parent;
        const declarations = binding(node);
        if (declarations.some(item => item.getSourceFile().fileName === path) &&
            (declarations.some(item => item.getSourceFile().fileName !== path) ||
             !ts.isPartOfTypeNode(node) && !ts.isTypeQueryNode(parent) &&
             !(ts.isPropertyAccessExpression(parent) && parent.expression === node &&
               parent.name.text !== "prototype" && !changesProperty(parent)) &&
             !(ts.isNewExpression(parent) && parent.expression === node))) {
          possiblyReplaced = true;
        }
      }
      if (ts.isIdentifier(node) && ["globalThis", "global", "window", "self"].includes(node.text) &&
          !ts.isPartOfTypeNode(node) && !ts.isTypeQueryNode(node.parent)) {
        const parent = node.parent;
        // 전역 객체를 넘기거나 표준 생성자를 읽어 별칭을 만들면 교체 가능성을 배제할 수 없다.
        if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
          if (parent.name.text === "Promise" || parent.name.text === "Array") possiblyReplaced = true;
        } else if (ts.isElementAccessExpression(parent) && parent.expression === node ||
          ts.isCallExpression(parent) && parent.arguments.includes(node) ||
          ts.isVariableDeclaration(parent) && parent.initializer === node) possiblyReplaced = true;
      }
      if (ts.isIdentifier(node) && node.text === "Array") {
        const prototype = node.parent;
        const accessesPrototype = ts.isPropertyAccessExpression(prototype) && prototype.name.text === "prototype" ||
          ts.isElementAccessExpression(prototype) &&
            ts.isStringLiteral(prototype.argumentExpression) && prototype.argumentExpression.text === "prototype";
        if (accessesPrototype && prototype.expression === node) {
          const use = prototype.parent;
          const readsMember = (ts.isPropertyAccessExpression(use) || ts.isElementAccessExpression(use)) &&
            use.expression === prototype && !changesProperty(use);
          if (!readsMember && !ts.isTypeOfExpression(use)) possiblyReplaced = true;
        } else if (ts.isVariableDeclaration(prototype) && prototype.initializer === node ||
          ts.isCallExpression(prototype) && prototype.arguments.includes(node) ||
          ts.isReturnStatement(prototype) || changesProperty(node)) possiblyReplaced = true;
      }
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
        const receiver = node.expression;
        const member = ts.isPropertyAccessExpression(node) ? node.name.text
          : ts.isStringLiteral(node.argumentExpression) ? node.argumentExpression.text : undefined;
        const reflected = ts.isIdentifier(receiver) ? receiver.text
          : ts.isPropertyAccessExpression(receiver) && ts.isIdentifier(receiver.expression) &&
            ["globalThis", "global", "window", "self"].includes(receiver.expression.text) ? receiver.name.text : undefined;
        if ((reflected === "Object" || reflected === "Reflect") &&
            (member === "getPrototypeOf" || member === "setPrototypeOf")) possiblyReplaced = true;
      }
      if (ts.isCallExpression(node) && !ts.isOptionalChain(node) && promiseAllAccess(node.expression) &&
          binding(node.expression.expression).some(item => item.getSourceFile().fileName === path) &&
          binding(node.expression.name).some(item => item.getSourceFile().fileName === path)) {
        calls.push(node.getStart(source));
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    if (calls.length) positions.set(file, calls);
  }
  return possiblyReplaced ? new Map() : positions;
}

export function readScriptDeclaration(text: string, node: CodeNode): { line: number; text: string } | undefined {
  const source = ts.createSourceFile(node.path, text, ts.ScriptTarget.Latest, true);
  const language = node.path.endsWith(".js") ? "javascript" : "typescript";
  const callable = fileCallables(source, node.path, language).find(item => item.node.id === node.id && item.node.line === node.line);
  if (callable) return { line: node.line, text: callable.declaration.getText(source) };
}

type FlowStep = FlowDiagram["steps"][number];
type Incoming = Pick<FlowDiagram["links"][number], "from" | "condition">;
type FlowScope = { breaks?: Incoming[]; failures: Incoming[]; returns?: Incoming[] };
type Overview = { label: string; kind?: "condition" | "call" | "await" | "operation" | "error" | "exit"; sentence?: string };

function scriptSummary(facts: Overview[]): string | undefined {
  const first = (kind: Overview["kind"]) => facts.find(fact => fact.kind === kind && fact.sentence)?.sentence;
  const checks = first("condition");
  const processing = first("await") ?? first("call") ?? first("operation");
  const ending = first("error") ?? first("exit");
  return [checks, processing, ending].filter(Boolean).join(" ") || undefined;
}

function shortText(node: ts.Node): string {
  const text = node.getText();
  return text.length > 160 ? text.slice(0, 157) + "..." : text;
}

function hasParseError(node: ts.Node): boolean {
  return Boolean(node.flags & ts.NodeFlags.ThisNodeHasError) || ts.forEachChild(node, hasParseError) === true;
}

function withoutConditionPrefix(expression: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(expression) ||
      (ts.isPrefixUnaryExpression(expression) && expression.operator === ts.SyntaxKind.ExclamationToken)) {
    expression = ts.isParenthesizedExpression(expression) ? expression.expression : expression.operand;
  }
  return expression;
}

function containsInvocation(expression: ts.Expression, except?: ts.CallExpression): boolean {
  let found = false;
  visitRuntimeSyntax(expression, node => {
    if (node !== except && (ts.isCallExpression(node) || ts.isNewExpression(node) ||
        ts.isTaggedTemplateExpression(node) || ts.isAwaitExpression(node) || ts.isYieldExpression(node))) found = true;
  });
  return found;
}

function containsRuntimeSyntax(node: ts.Node, matches: (child: ts.Node) => boolean): boolean {
  let found = false;
  visitRuntimeSyntax(node, child => { if (matches(child)) found = true; });
  return found;
}

function containsLoopExit(node: ts.Node): boolean {
  return containsRuntimeSyntax(node, child => ts.isForOfStatement(child) && !child.awaitModifier &&
    !(child.initializer.flags & ts.NodeFlags.Using) &&
    containsRuntimeSyntax(child.statement, statement =>
      ts.isBreakStatement(statement) && !statement.label ||
      ts.isReturnStatement(statement) &&
        (!statement.expression || !containsRuntimeSyntax(statement.expression, ts.isAwaitExpression))));
}

function withoutParentheses(expression: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(expression)) expression = expression.expression;
  return expression;
}

type NamedCallExpression = ts.CallExpression & { expression: ts.Identifier };

function namedCallExpression(node: ts.Node): node is NamedCallExpression {
  return ts.isCallExpression(node) && !ts.isOptionalChain(node) && ts.isIdentifier(node.expression);
}

function simpleArgument(node: ts.Expression): boolean {
  return ts.isIdentifier(node) || primitiveLiteral(node);
}

function nestedNamedArgument(operand: ts.Expression): NamedCallExpression | undefined {
  if (!namedCallExpression(operand)) return;
  let nested;
  for (const parameter of operand.arguments) {
    const arg = withoutParentheses(parameter);
    if (simpleArgument(arg)) continue;
    if (nested || !namedCallExpression(arg) || arg.expression.text === operand.expression.text ||
        !arg.arguments.every(value => simpleArgument(withoutParentheses(value)))) return;
    nested = arg;
  }
  return nested;
}

function primitiveLiteral(expression: ts.Expression): boolean {
  return ts.isNumericLiteral(expression) || ts.isBigIntLiteral(expression) || ts.isStringLiteralLike(expression) ||
    expression.kind === ts.SyntaxKind.TrueKeyword || expression.kind === ts.SyntaxKind.FalseKeyword ||
    expression.kind === ts.SyntaxKind.NullKeyword;
}

function cleanupAwait(block: ts.Block): ts.AwaitExpression | undefined {
  const [statement] = block.statements;
  if (block.statements.length !== 1 || !ts.isExpressionStatement(statement)) return;
  const expression = withoutParentheses(statement.expression);
  if (!ts.isAwaitExpression(expression)) return;
  const call = withoutParentheses(expression.expression);
  if (ts.isCallExpression(call) && !ts.isOptionalChain(call) && !containsInvocation(call, call)) return expression;
}

export async function analyzeScriptImplementation(
  entry: CodeNode,
  readSource: (path: string) => Promise<string | null>,
  calls: (node: CodeNode, lines: number[]) => Promise<{ line: number; target: CodeNode }[]>,
  standardPromiseAll: (path: string) => Promise<readonly number[]> = async () => [],
): Promise<FlowDiagram | "missing" | null> {
  const files = new Map<string, { source: ts.SourceFile; declarations: Map<string, Callable>; promiseAll: Set<number> } | undefined>();
  const active = new Set<string>();
  const changed = new Error("상세 분석 중 소스가 바뀌었습니다.");
  let remaining = 256;

  async function loadScript(node: CodeNode) {
    if (!files.has(node.path)) {
      const text = await readSource(node.path);
      if (text === null) throw changed;
      const source = ts.createSourceFile(node.path, text, ts.ScriptTarget.Latest, true);
      const language = node.path.endsWith(".js") ? "javascript" : "typescript";
      files.set(node.path, hasParseError(source) ? undefined : {
        source, promiseAll: new Set(await standardPromiseAll(node.path)),
        declarations: new Map(fileCallables(source, node.path, language).map(entry => [entry.node.id, entry.declaration])),
      });
    }
    return files.get(node.path);
  }

  async function expand(node: CodeNode, allowAsync: boolean): Promise<FlowDiagram | undefined> {
    const file = await loadScript(node);
    if (!file) return;
    const { source, declarations, promiseAll } = file;
    const declaration = declarations.get(node.id);
    if (!declaration || declaration.asteriskToken || lineOf(source, declaration) !== node.line) return;
    const asyncFunction = Boolean(ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Async);
    if (asyncFunction && !allowAsync) return;
    const diagram: FlowDiagram = { path: node.path, sourceNode: node.id, steps: [], links: [] };
    let hasLoopFlow = false;
    let hasLoopAwaitFlow = false;
    let hasLoopExitFlow = false;
    let hasLoopReturnAwaitFlow = false;
    let hasFinallyFlow = false;
    let hasCatchFinallyFlow = false;
    let hasMethodFlow = ts.isMethodDeclaration(declaration);
    let hasParallelFlow = false;
    let hasAwaitBindingFlow = false;
    let hasNestedArgumentFlow = false;
    const overviewFacts: Overview[] = [];
    const sites: { line: number; step: FlowStep; allowAsync: boolean; targetLabel?: string }[] = [];
    const callCounts = new Map<number, number>();
    const memberLines = new Set<number>();
    const nestedOperands = new Map<number, { outer: NamedCallExpression; argument: NamedCallExpression }>();
    const aliases = new Set<string>();
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement)) continue;
      const clause = statement.importClause;
      if (clause?.name) aliases.add(clause.name.text);
      const imported = clause?.namedBindings;
      if (imported && ts.isNamedImports(imported)) {
        for (const specifier of imported.elements) if (specifier.propertyName) aliases.add(specifier.name.text);
      }
    }
    function countCall(node: ts.Node): void {
      if (ts.isAwaitExpression(node)) {
        const outer = withoutParentheses(node.expression);
        if (namedCallExpression(outer)) {
          const argument = nestedNamedArgument(outer);
          const line = lineOf(source, outer);
          if (argument && lineOf(source, argument) === line && !aliases.has(outer.expression.text) &&
              !aliases.has(argument.expression.text)) nestedOperands.set(line, { outer, argument });
        }
      }
      if (ts.isCallExpression(node)) {
        const line = lineOf(node.getSourceFile(), node);
        callCounts.set(line, (callCounts.get(line) ?? 0) + 1);
        if (ts.isPropertyAccessExpression(node.expression) && !ts.isOptionalChain(node)) memberLines.add(line);
      }
    }
    for (const parameter of declaration.parameters) visitRuntimeSyntax(parameter, countCall);
    visitRuntimeSyntax(declaration.body, countCall);
    const methodLines = [...memberLines].filter(line => callCounts.get(line) === 1);
    const memberMatches = methodLines.length ? await calls(node, methodLines) : [];
    const nestedLines = [...nestedOperands.keys()].filter(line => callCounts.get(line) === 2);
    const nestedMatches = nestedLines.length ? await calls(node, nestedLines) : [];
    for (const line of nestedOperands.keys()) {
      const { outer, argument } = nestedOperands.get(line)!;
      const targets = nestedMatches.filter(match => match.line === line);
      const resolvedArgument = targets.find(({ target }) => target.label === argument.expression.text)?.target;
      if (targets.length !== 2 || !resolvedArgument || !targets.some(({ target }) => target.label === outer.expression.text)) {
        nestedOperands.delete(line);
        continue;
      }
      const file = await loadScript(resolvedArgument);
      const declaration = file?.declarations.get(resolvedArgument.id);
      if (!file || !declaration || declaration.asteriskToken || lineOf(file.source, declaration) !== resolvedArgument.line ||
          ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Async) nestedOperands.delete(line);
    }

    function recognizedCall(expression: ts.Expression): ts.CallExpression | undefined {
      if (!ts.isCallExpression(expression) || ts.isOptionalChain(expression)) return;
      if (ts.isIdentifier(expression.expression)) return expression;
      if (!ts.isPropertyAccessExpression(expression.expression)) return;
      const line = lineOf(source, expression);
      const matches = memberMatches.filter(match => match.line === line);
      if (matches.length === 1 && /^(typescript|javascript)-(static-)?method:/.test(matches[0].target.id)) return expression;
    }

    function directCall(expression: ts.Expression): ts.CallExpression | undefined {
      return recognizedCall(withoutConditionPrefix(expression));
    }

    function connect(incoming: Incoming[], to: string): void {
      for (const edge of incoming) diagram.links.push({ id: String(diagram.links.length), ...edge, to });
    }

    function add(line: number | undefined, label: string, incoming: Incoming[], unresolved?: string,
      overview?: Overview): FlowStep | undefined {
      if (remaining <= 0) {
        diagram.summary = "분석 단계 한도까지 표시했습니다.";
        diagram.partial = true;
        return;
      }
      remaining--;
      const step: FlowStep = { id: String(diagram.steps.length), line, label, unresolved };
      if (overview) {
        step.overviewLabel = overview.label;
        overviewFacts.push(overview);
      }
      diagram.steps.push(step);
      connect(incoming, step.id);
      return step;
    }

    function recordCall(call: ts.CallExpression, step: FlowStep, allowAsync: boolean, targetLabel?: string): void {
      const line = lineOf(call.getSourceFile(), call);
      hasMethodFlow ||= ts.isPropertyAccessExpression(call.expression);
      step.unresolved = "공개본에서 직접 호출의 대상을 확인할 수 없습니다.";
      if (targetLabel || callCounts.get(line) === 1) sites.push({ line, step, allowAsync, targetLabel });
      else step.unresolved = "같은 줄의 여러 호출은 각각의 대상을 확인할 수 없습니다.";
    }

    function expressionCall(expression: ts.Expression, incoming: Incoming[]): Incoming[] {
      if (!incoming.length) return [];
      const call = directCall(expression);
      if (!call || containsInvocation(expression, call)) return incoming;
      const line = lineOf(call.getSourceFile(), call);
      const label = shortText(call);
      const step = add(line, label, incoming, undefined, {
        label, kind: "call", sentence: `‘${label}’ 호출로 이어지는 경로가 있습니다.`,
      });
      if (!step) return [];
      recordCall(call, step, false);
      return [{ from: step.id }];
    }

    function awaitFlow(awaited: ts.AwaitExpression, incoming: Incoming[], failures: Incoming[], cleanup?: string): Incoming[] {
      if (!incoming.length) return [];
      const operand = withoutParentheses(awaited.expression);
      const group = !cleanup && promiseAll.has(operand.getStart(source)) && promiseCalls(operand);
      if (group && remaining >= group.length + 1) return awaitCalls(awaited, group, incoming, failures);
      const candidate = recognizedCall(operand);
      const pair = !cleanup && nestedOperands.get(lineOf(source, operand));
      const nested = pair && pair.outer === operand ? pair : undefined;
      const call = candidate && (nested || !containsInvocation(operand, candidate)) ? candidate : undefined;
      if (nested) {
        const argument = nested.argument;
        const label = shortText(argument);
        const evaluated = add(lineOf(source, argument), label, incoming, undefined, { label, kind: "call" });
        if (!evaluated) return [];
        hasNestedArgumentFlow = true;
        recordCall(argument, evaluated, false, argument.expression.text);
        failures.push({ from: evaluated.id, condition: "인자를 평가하다 예외가 발생할 때" });
        incoming = [{ from: evaluated.id, condition: "인자 호출이 반환된 뒤" }];
      }
      const label = cleanup ? cleanup + " (" + shortText(awaited) + ")" : shortText(awaited);
      const step = add(lineOf(awaited.getSourceFile(), awaited), label, incoming, !call && containsInvocation(operand)
        ? "대기 대상 식의 상세 실행 순서는 확인할 수 없습니다." : undefined, {
        label: cleanup ?? shortText(operand) + " 결과 대기", kind: "await",
        sentence: `‘${shortText(operand)}’의 결과를 기다리는 경로가 있습니다.`,
      });
      if (!step) return [];
      if (call) recordCall(call, step, true, nested?.outer.expression.text);
      if (!primitiveLiteral(operand)) {
        failures.push({ from: step.id, condition: cleanup ? "정리 대상 평가 또는 대기에 실패할 때" : "대상 평가 또는 대기에 실패할 때" });
      }
      return [{ from: step.id, condition: cleanup ? "정리가 정상 완료된 뒤" : "대기가 정상 완료된 뒤" }];
    }

    function promiseCalls(expression: ts.Expression): ts.CallExpression[] | undefined {
      if (!ts.isCallExpression(expression) || expression.arguments.length !== 1) return;
      const array = withoutParentheses(expression.arguments[0]);
      if (!ts.isArrayLiteralExpression(array) || array.elements.length < 2) return;
      const started: ts.CallExpression[] = [];
      for (const item of array.elements) {
        const call = recognizedCall(withoutParentheses(item));
        if (!call || containsInvocation(call, call)) return;
        started.push(call);
      }
      return started;
    }

    function awaitCalls(awaited: ts.AwaitExpression, group: ts.CallExpression[], incoming: Incoming[],
      failures: Incoming[]): Incoming[] {
      hasParallelFlow = true;
      for (const call of group) {
        const label = "호출 시작 (" + shortText(call) + ")";
        const step = add(lineOf(source, call), label, incoming, undefined, { label })!;
        recordCall(call, step, true);
        failures.push({ from: step.id, condition: "호출을 평가하거나 시작하다 예외가 발생할 때" });
        incoming = [{ from: step.id, condition: "호출이 반환된 뒤" }];
      }
      const wait = add(lineOf(source, awaited), `작업 ${group.length}개의 결과를 기다림 (Promise.all)`, incoming, undefined, {
        label: `작업 ${group.length}개 결과 대기`, kind: "await",
        sentence: `${group.length}개 호출이 반환한 결과를 Promise.all에서 함께 기다립니다.`,
      })!;
      wait.note = "표준 Promise.all과 기본 배열 순회 기준입니다. 묶음이 거절돼도 이미 시작한 다른 작업은 계속 진행할 수 있습니다.";
      failures.push({ from: wait.id, condition: "묶음 생성 또는 대기에 실패할 때" });
      return [{ from: wait.id, condition: "모든 결과가 준비된 뒤" }];
    }

    function expressionFlow(expression: ts.Expression, incoming: Incoming[], scope: FlowScope, allowAwait: boolean): Incoming[] {
      if (!asyncFunction || !containsRuntimeSyntax(expression, ts.isAwaitExpression)) return expressionCall(expression, incoming);
      const awaited = withoutParentheses(expression);
      if (!allowAwait || !ts.isAwaitExpression(awaited) ||
          containsRuntimeSyntax(awaited.expression, ts.isAwaitExpression)) {
        add(lineOf(awaited.getSourceFile(), awaited), shortText(expression), incoming,
          "이 식에서 await를 포함한 실행 순서는 확인할 수 없습니다.");
        return [];
      }
      const completed = awaitFlow(awaited, incoming, scope.failures);
      if (scope.breaks && completed.length) hasLoopAwaitFlow = true;
      return completed;
    }

    function returnExpressionFlow(expression: ts.Expression, incoming: Incoming[], scope: FlowScope): Incoming[] {
      const value = withoutParentheses(expression);
      if (!scope.returns || primitiveLiteral(value) ||
          containsRuntimeSyntax(value, ts.isAwaitExpression)) {
        const evaluated = expressionFlow(expression, incoming, scope, true);
        if (asyncFunction && scope.breaks && evaluated.length && ts.isAwaitExpression(value)) hasLoopReturnAwaitFlow = true;
        return evaluated;
      }
      const line = lineOf(value.getSourceFile(), value);
      const label = "반환식 평가 (" + shortText(value) + ")";
      if (!ts.isIdentifier(value) && !ts.isPropertyAccessExpression(value) &&
          !ts.isElementAccessExpression(value) && !ts.isCallExpression(value)) {
        add(line, label, incoming, "반환식의 평가와 정리 흐름을 확인할 수 없습니다.");
        return [];
      }
      const step = add(line, label, incoming, unmodeledExpression(value), { label });
      if (!step) return [];
      const call = directCall(value);
      if (call && !containsInvocation(value, call)) recordCall(call, step, false);
      scope.failures.push({ from: step.id, condition: "반환식 평가 중 예외가 발생할 때" });
      return [{ from: step.id, condition: "반환식이 값을 산출한 뒤" }];
    }

    function resumeReturn(returning: Incoming[], scope: FlowScope): void {
      if (!returning.length) return;
      if (scope.returns) scope.returns.push(...returning);
      else add(undefined, "보류한 반환 처리 재개", returning, undefined, {
        label: "결과 반환", kind: "exit", sentence: "정상 정리 뒤 보류한 반환을 재개하는 경로가 있습니다.",
      });
    }

    function advanceCatch(body: ts.Block, handler: ts.CatchClause, incoming: Incoming[], scope: FlowScope): Incoming[] {
      const caught: Incoming[] = [];
      const normal = advance(body, incoming, { ...scope, failures: caught });
      if (!caught.length) return normal;
      const binding = handler.variableDeclaration?.name;
      const label = binding ? "catch (" + shortText(binding) + ")" : "catch";
      const entry = add(lineOf(handler.getSourceFile(), handler), label, caught, undefined, { label: "예외 처리" });
      return entry ? normal.concat(advance(handler.block, [{ from: entry.id }], scope)) : normal;
    }

    function advanceFinally(statement: ts.TryStatement, cleanup: ts.AwaitExpression, incoming: Incoming[],
      scope: FlowScope): Incoming[] {
      const before = diagram.steps.length;
      const failures: Incoming[] = [];
      const returns: Incoming[] = [];
      const local = { ...scope, failures, returns };
      const { tryBlock, catchClause } = statement;
      const normal = catchClause ? advanceCatch(tryBlock, catchClause, incoming, local) : advance(tryBlock, incoming, local);

      const continued = awaitFlow(cleanup, normal, scope.failures, "정상 진행 후 정리");
      resumeReturn(awaitFlow(cleanup, returns, scope.failures, "반환 전 정리"), scope);
      const failed = awaitFlow(cleanup, failures, scope.failures, "실패 후 정리");
      for (const { from } of failed) scope.failures.push({ from, condition: "정리가 정상 완료돼 기존 오류를 전달할 때" });
      if (diagram.steps.length !== before) {
        hasFinallyFlow = true;
        hasCatchFinallyFlow ||= !!catchClause;
      }
      return continued;
    }

    function unmodeledExpression(expression: ts.Expression): string | undefined {
      return containsInvocation(expression, directCall(expression)) ? "이 식 안의 실행 순서는 확인할 수 없습니다." : undefined;
    }

    function advance(statement: ts.Statement, incoming: Incoming[], scope: FlowScope): Incoming[] {
      if (!incoming.length) return [];
      if (ts.isBlock(statement)) return sequence(statement.statements, incoming, scope);
      const line = lineOf(statement.getSourceFile(), statement);
      if (ts.isIfStatement(statement)) {
        const edges = expressionFlow(statement.expression, incoming, scope, false);
        if (!edges.length) return [];
        const condition = shortText(statement.expression);
        const label = `조건 확인 (${condition})`;
        const step = add(line, label, edges, unmodeledExpression(statement.expression), {
          label, kind: "condition", sentence: `‘${condition}’의 참과 거짓에 따라 경로가 나뉩니다.`,
        });
        if (!step) return [];
        const yes = advance(statement.thenStatement, [{ from: step.id, condition: "참" }], scope);
        const no = [{ from: step.id, condition: "거짓" }];
        return yes.concat(statement.elseStatement ? advance(statement.elseStatement, no, scope) : no);
      }
      if (ts.isForOfStatement(statement) && !statement.awaitModifier &&
          !(statement.initializer.flags & ts.NodeFlags.Using)) {
        const { expression, initializer } = statement;
        if (asyncFunction && containsRuntimeSyntax(initializer, ts.isAwaitExpression)) {
          add(line, shortText(statement), incoming, "반복 항목을 바인딩할 때의 대기 흐름은 확인할 수 없습니다.");
          return [];
        }
        const item = ts.isVariableDeclarationList(initializer) ? initializer.declarations[0]?.name : initializer;
        const unresolved = [unmodeledExpression(expression),
          item && ts.isIdentifier(item) ? undefined : "항목을 바인딩하는 상세 흐름은 확인할 수 없습니다."].filter(Boolean).join(" ");
        const edges = expressionFlow(expression, incoming, scope, false);
        if (!edges.length) return [];
        const list = shortText(expression);
        const loop = add(line, `${list}의 항목을 하나씩 순회`, edges, unresolved || undefined, {
          label: "항목을 하나씩 처리", kind: "operation", sentence: `‘${list}’의 항목을 하나씩 처리합니다.`,
        });
        hasLoopFlow ||= loop !== undefined || edges !== incoming;
        if (!loop) return [];
        const breaks: Incoming[] = [];
        const returns: Incoming[] = [];
        const failures: Incoming[] = [];
        const bodyEnds = advance(statement.statement, [{ from: loop.id, condition: "항목을 가져와 바인딩을 마친 뒤" }],
          { breaks, returns, failures });
        connect(bodyEnds.map(({ from, condition }) => ({
          from, condition: condition ? `${condition}, 다음 항목 확인` : "다음 항목 확인",
        })), loop.id);

        function closeIterator(reason: string, exits: Incoming[]): FlowStep | undefined {
          if (!exits.length) return;
          const close = add(line, `${reason} 반복 종료 처리 (${shortText(expression)})`, exits, undefined, {
            label: reason + " 반복 종료 처리",
          });
          if (close) close.note = "반복기에 종료 메서드가 있으면 호출합니다.";
          return close;
        }

        function closeBeforeExit(reason: string, exits: Incoming[]): Incoming[] {
          const close = closeIterator(reason, exits);
          if (!close) return [];
          scope.failures.push({ from: close.id, condition: "반복의 종료 처리에 실패할 때" });
          return [{ from: close.id, condition: "반복의 종료 처리가 정상 완료된 뒤" }];
        }

        const continued = closeBeforeExit("중단 전", breaks);
        resumeReturn(closeBeforeExit("반환 전", returns), scope);
        const failed = closeIterator("실패 후", failures);
        if (failed) scope.failures.push({ from: failed.id, condition: "반복 종료 처리 후 기존 오류 전달" });
        return [{ from: loop.id, condition: "더 가져올 항목이 없을 때" }, ...continued];
      }
      if (scope.breaks && ts.isBreakStatement(statement) && !statement.label) {
        const step = add(line, shortText(statement), incoming, undefined, { label: "반복 중단" });
        if (step) {
          hasLoopExitFlow = true;
          scope.breaks.push({ from: step.id });
        }
        return [];
      }
      if (!scope.breaks && ts.isTryStatement(statement)) {
        const { tryBlock, catchClause, finallyBlock } = statement;
        const binding = catchClause?.variableDeclaration?.name;
        const hasAsyncFailure = catchClause && asyncFunction && containsRuntimeSyntax(tryBlock,
          child => ts.isAwaitExpression(child) || ts.isThrowStatement(child));
        const canCatch = catchClause && (!binding || ts.isIdentifier(binding)) &&
          (hasAsyncFailure || containsLoopExit(tryBlock));
        if (finallyBlock && asyncFunction) {
          const cleanup = cleanupAwait(finallyBlock);
          if (cleanup && (catchClause ? canCatch :
            !containsRuntimeSyntax(tryBlock, child => ts.isIterationStatement(child, false)))) {
            return advanceFinally(statement, cleanup, incoming, scope);
          }
        } else if (!finallyBlock && catchClause && canCatch) {
          hasLoopExitFlow ||= !hasAsyncFailure;
          return advanceCatch(tryBlock, catchClause, incoming, scope);
        }
      }
      if (asyncFunction && !scope.breaks && ts.isThrowStatement(statement) &&
          !containsRuntimeSyntax(statement.expression, ts.isAwaitExpression)) {
        const step = add(line, shortText(statement), incoming, unmodeledExpression(statement.expression), {
          label: "예외를 던짐", kind: "error", sentence: "예외를 던지는 경로가 있습니다.",
        });
        if (step) scope.failures.push({ from: step.id, condition: "예외를 던질 때" });
        return [];
      }
      if (ts.isReturnStatement(statement)) {
        const expression = statement.expression;
        if (scope.breaks && (!expression || !containsRuntimeSyntax(expression, ts.isAwaitExpression))) hasLoopExitFlow = true;
        const edges = expression ? returnExpressionFlow(expression, incoming, scope) : incoming;
        if (edges.length) {
          const text = shortText(statement);
          const step = add(line, scope.returns ? "반환 준비 (" + text + ")" : text, edges,
            expression && !ts.isAwaitExpression(withoutParentheses(expression)) ? unmodeledExpression(expression) : undefined,
            scope.returns ? { label: "반환 준비" } : {
              label: "결과 반환", kind: "exit", sentence: "결과를 반환하는 경로가 있습니다.",
            });
          if (step) scope.returns?.push({ from: step.id });
        }
        return [];
      }
      if (ts.isExpressionStatement(statement)) {
        const edges = expressionFlow(statement.expression, incoming, scope, true);
        if (edges !== incoming) return edges;
        const step = add(line, shortText(statement), incoming, unmodeledExpression(statement.expression));
        return step ? [{ from: step.id }] : [];
      }
      if (ts.isVariableStatement(statement)) {
        if (asyncFunction && (statement.declarationList.flags & ts.NodeFlags.Using)) {
          add(line, shortText(statement), incoming, "이 구문의 자원 정리 흐름은 확인할 수 없습니다.");
          return [];
        }
        let edges = incoming;
        for (const binding of statement.declarationList.declarations) {
          if (!edges.length) break;
          const { initializer } = binding;
          if (asyncFunction && containsRuntimeSyntax(binding.name, ts.isAwaitExpression)) {
            add(lineOf(binding.getSourceFile(), binding), shortText(binding), edges,
              "변수 바인딩에 포함된 대기 흐름은 확인할 수 없습니다.");
            return [];
          }
          const value = initializer && withoutParentheses(initializer);
          const destructuresAwait = asyncFunction && value && ts.isAwaitExpression(value) &&
            ts.isObjectBindingPattern(binding.name) && binding.name.elements.every(element =>
              ts.isIdentifier(element.name) && !element.dotDotDotToken && !element.initializer &&
              (!element.propertyName || !ts.isComputedPropertyName(element.propertyName)));
          if (initializer) {
            edges = expressionFlow(initializer, edges, scope, ts.isIdentifier(binding.name) || Boolean(destructuresAwait));
          }
          if (!edges.length) break;
          const step = add(lineOf(binding.getSourceFile(), binding), shortText(binding), edges,
            initializer && value && !ts.isAwaitExpression(value) ? unmodeledExpression(initializer) : undefined,
            destructuresAwait ? { label: "대기 결과 구조 분해" } : undefined);
          if (step && destructuresAwait) {
            hasAwaitBindingFlow = true;
            scope.failures.push({ from: step.id, condition: "구조 분해에 실패할 때" });
          }
          edges = step ? [{ from: step.id }] : [];
        }
        return edges;
      }
      if (ts.isEmptyStatement(statement) || ts.isFunctionDeclaration(statement)) return incoming;
      add(line, shortText(statement), incoming, "이 구문 뒤의 실행 흐름은 확인할 수 없습니다.");
      return [];
    }

    function sequence(statements: ts.NodeArray<ts.Statement>, incoming: Incoming[], scope: FlowScope): Incoming[] {
      for (const statement of statements) {
        incoming = advance(statement, incoming, scope);
        if (!incoming.length) break;
      }
      return incoming;
    }

    const start = add(node.line, node.label, [], declaration.parameters.some(item => item.initializer)
      ? "매개변수 기본값의 실행 순서는 확인할 수 없습니다." : undefined);
    if (!start) return;
    const failures: Incoming[] = [];
    const pending = sequence(declaration.body.statements, [{ from: start.id }], { failures });
    if (pending.length) add(source.getLineAndCharacterOfPosition(declaration.body.end - 1).line + 1, "함수 끝", pending, undefined,
      { label: "함수 종료" });
    if (failures.length) add(undefined, asyncFunction ? "함수가 반환한 Promise 거절" : "함수가 예외를 던져 종료", failures, undefined, {
      label: asyncFunction ? "Promise 거절" : "오류로 중단", kind: "error", sentence: "오류로 종료하는 경로가 있습니다.",
    });
    active.add(node.id);
    const directLines = [...new Set(sites.filter(site => !site.targetLabel && !memberLines.has(site.line)).map(site => site.line))];
    const directMatches = directLines.length ? await calls(node, directLines) : [];
    const matches = memberMatches.concat(directMatches, nestedMatches);
    for (const { line, step, allowAsync, targetLabel } of sites) {
      const targets = matches.filter(match => match.line === line && (!targetLabel || match.target.label === targetLabel));
      if (targets.length !== 1) continue;
      const target = targets[0].target;
      if (active.has(target.id) || remaining <= 0) {
        step.unresolved = active.has(target.id) ? "이미 따라가는 함수로 돌아오는 호출입니다." : "분석 단계 한도에 도달했습니다.";
        continue;
      }
      const implementation = await expand(target, allowAsync);
      if (implementation) {
        step.implementation = implementation;
        delete step.unresolved;
      } else {
        step.unresolved = "호출 대상의 상세 흐름을 확인할 수 없습니다.";
      }
    }
    active.delete(node.id);
    diagram.summary ??= scriptSummary(overviewFacts);
    if (asyncFunction || hasLoopFlow || hasLoopExitFlow || hasMethodFlow) {
      // 이전 계획의 참조가 새 분석 단계에 잘못 연결되는 것을 막습니다.
      const prefix = hasAwaitBindingFlow || hasNestedArgumentFlow ? "async-expression-v1:"
        : hasParallelFlow ? "async-parallel-v1:"
        : hasMethodFlow ? "method-flow-v1:"
        : hasCatchFinallyFlow ? "async-catch-finally-v1:"
        : hasLoopReturnAwaitFlow ? "async-loop-return-v1:"
        : hasLoopExitFlow ? "loop-exit-v1:"
        : hasLoopAwaitFlow ? "async-loop-await-v1:"
        : hasFinallyFlow ? "async-finally-v1:"
        : asyncFunction ? "async-v1:" : "for-of-v1:";
      for (const step of diagram.steps) step.id = prefix + step.id;
      for (const link of diagram.links) {
        link.id = prefix + link.id;
        link.from = prefix + link.from;
        link.to = prefix + link.to;
      }
    }
    return diagram;
  }

  try {
    return (await expand(entry, true)) ?? "missing";
  } catch (error) {
    if (error === changed) return null;
    throw error;
  }
}
