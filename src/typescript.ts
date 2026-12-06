import { posix } from "node:path";
import ts from "typescript";
import type { CodeNode, CodeRelation, FlowDiagram, Graph } from "./graph.js";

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

function visitRuntimeSyntax(node: ts.Node, visit: (node: ts.Node) => void): void {
  if (ts.isFunctionLike(node) || ts.isClassLike(node) || ts.isTypeNode(node) ||
      ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
  visit(node);
  ts.forEachChild(node, child => visitRuntimeSyntax(child, visit));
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
      if (!ts.isCallExpression(child)) return;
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

type FlowStep = FlowDiagram["steps"][number];
type Incoming = Pick<FlowDiagram["links"][number], "from" | "condition">;
type FlowScope = { breaks?: Incoming[]; failures: Incoming[]; returns?: Incoming[] };

function shortText(node: ts.Node): string {
  const text = node.getText();
  return text.length > 160 ? text.slice(0, 157) + "..." : text;
}

function hasParseError(node: ts.Node): boolean {
  return Boolean(node.flags & ts.NodeFlags.ThisNodeHasError) || ts.forEachChild(node, hasParseError) === true;
}

function directCall(expression: ts.Expression): ts.CallExpression | undefined {
  while (ts.isParenthesizedExpression(expression) ||
      (ts.isPrefixUnaryExpression(expression) && expression.operator === ts.SyntaxKind.ExclamationToken)) {
    expression = ts.isParenthesizedExpression(expression) ? expression.expression : expression.operand;
  }
  if (ts.isCallExpression(expression) && !expression.questionDotToken && ts.isIdentifier(expression.expression)) return expression;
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
): Promise<FlowDiagram | "missing" | null> {
  const files = new Map<string, ts.SourceFile | undefined>();
  const active = new Set<string>();
  const changed = new Error("상세 분석 중 소스가 바뀌었습니다.");
  let remaining = 256;

  async function expand(node: CodeNode, allowAsync: boolean): Promise<FlowDiagram | undefined> {
    if (!files.has(node.path)) {
      const text = await readSource(node.path);
      if (text === null) throw changed;
      const source = ts.createSourceFile(node.path, text, ts.ScriptTarget.Latest, true);
      files.set(node.path, hasParseError(source) ? undefined : source);
    }
    const source = files.get(node.path);
    if (!source) return;
    const declaration = topLevelFunctions(source).find(item => item.name.text === node.label && lineOf(source, item) === node.line);
    if (!declaration || declaration.asteriskToken) return;
    const asyncFunction = Boolean(ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Async);
    if (asyncFunction && !allowAsync) return;
    const diagram: FlowDiagram = { path: node.path, sourceNode: node.id, steps: [], links: [] };
    let hasLoopFlow = false;
    let hasLoopAwaitFlow = false;
    let hasLoopExitFlow = false;
    let hasLoopReturnAwaitFlow = false;
    let hasFinallyFlow = false;
    let hasCatchFinallyFlow = false;
    const sites: { line: number; step: FlowStep; awaited: boolean }[] = [];
    const callCounts = new Map<number, number>();
    function countCall(node: ts.Node): void {
      if (ts.isCallExpression(node)) {
        const line = lineOf(node.getSourceFile(), node);
        callCounts.set(line, (callCounts.get(line) ?? 0) + 1);
      }
    }
    for (const parameter of declaration.parameters) visitRuntimeSyntax(parameter, countCall);
    visitRuntimeSyntax(declaration.body, countCall);

    function connect(incoming: Incoming[], to: string): void {
      for (const edge of incoming) diagram.links.push({ id: String(diagram.links.length), ...edge, to });
    }

    function add(line: number | undefined, label: string, incoming: Incoming[], unresolved?: string): FlowStep | undefined {
      if (remaining <= 0) {
        diagram.summary = "분석 단계 한도까지 표시했습니다.";
        return;
      }
      remaining--;
      const step = { id: String(diagram.steps.length), line, label, unresolved };
      diagram.steps.push(step);
      connect(incoming, step.id);
      return step;
    }

    function recordCall(call: ts.CallExpression, step: FlowStep, awaited: boolean): void {
      const line = lineOf(call.getSourceFile(), call);
      step.unresolved = "공개본에서 직접 호출의 대상을 확인할 수 없습니다.";
      if (callCounts.get(line) === 1) sites.push({ line, step, awaited });
      else step.unresolved = "같은 줄의 여러 호출은 각각의 대상을 확인할 수 없습니다.";
    }

    function expressionCall(expression: ts.Expression, incoming: Incoming[]): Incoming[] {
      if (!incoming.length) return [];
      const call = directCall(expression);
      if (!call || containsInvocation(expression, call)) return incoming;
      const line = lineOf(call.getSourceFile(), call);
      const step = add(line, shortText(call), incoming);
      if (!step) return [];
      recordCall(call, step, false);
      return [{ from: step.id }];
    }

    function awaitFlow(awaited: ts.AwaitExpression, incoming: Incoming[], failures: Incoming[], cleanup?: string): Incoming[] {
      if (!incoming.length) return [];
      const operand = withoutParentheses(awaited.expression);
      const call = ts.isCallExpression(operand) && !operand.questionDotToken && ts.isIdentifier(operand.expression) &&
        !containsInvocation(operand, operand) ? operand : undefined;
      const label = cleanup ? cleanup + " (" + shortText(awaited) + ")" : shortText(awaited);
      const step = add(lineOf(awaited.getSourceFile(), awaited), label, incoming, !call && containsInvocation(operand)
        ? "대기 대상 식의 상세 실행 순서는 확인할 수 없습니다." : undefined);
      if (!step) return [];
      if (call) recordCall(call, step, true);
      if (!primitiveLiteral(operand)) {
        failures.push({ from: step.id, condition: cleanup ? "정리 대상 평가 또는 대기에 실패할 때" : "대상 평가 또는 대기에 실패할 때" });
      }
      return [{ from: step.id, condition: cleanup ? "정리가 정상 완료된 뒤" : "대기가 정상 완료된 뒤" }];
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
      const step = add(line, label, incoming, unmodeledExpression(value));
      if (!step) return [];
      const call = directCall(value);
      if (call && !containsInvocation(value, call)) recordCall(call, step, false);
      scope.failures.push({ from: step.id, condition: "반환식 평가 중 예외가 발생할 때" });
      return [{ from: step.id, condition: "반환식이 값을 산출한 뒤" }];
    }

    function resumeReturn(returning: Incoming[], scope: FlowScope): void {
      if (!returning.length) return;
      if (scope.returns) scope.returns.push(...returning);
      else add(undefined, "보류한 반환 처리 재개", returning);
    }

    function advanceCatch(body: ts.Block, handler: ts.CatchClause, incoming: Incoming[], scope: FlowScope): Incoming[] {
      const caught: Incoming[] = [];
      const normal = advance(body, incoming, { ...scope, failures: caught });
      if (!caught.length) return normal;
      const binding = handler.variableDeclaration?.name;
      const label = binding ? "catch (" + shortText(binding) + ")" : "catch";
      const entry = add(lineOf(handler.getSourceFile(), handler), label, caught);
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
        const step = add(line, `조건 확인 (${shortText(statement.expression)})`, edges, unmodeledExpression(statement.expression));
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
        const loop = add(line, `${shortText(expression)}의 항목을 하나씩 순회`, edges, unresolved || undefined);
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
          const close = add(line, `${reason} 반복 종료 처리 (${shortText(expression)})`, exits);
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
        const step = add(line, shortText(statement), incoming);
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
        const step = add(line, shortText(statement), incoming, unmodeledExpression(statement.expression));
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
            expression && !ts.isAwaitExpression(withoutParentheses(expression)) ? unmodeledExpression(expression) : undefined);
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
          if (initializer) edges = expressionFlow(initializer, edges, scope, ts.isIdentifier(binding.name));
          if (!edges.length) break;
          const step = add(lineOf(binding.getSourceFile(), binding), shortText(binding), edges,
            initializer && !ts.isAwaitExpression(withoutParentheses(initializer)) ? unmodeledExpression(initializer) : undefined);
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

    const start = add(node.line, declaration.name.text, [], declaration.parameters.some(item => item.initializer)
      ? "매개변수 기본값의 실행 순서는 확인할 수 없습니다." : undefined);
    if (!start) return;
    const failures: Incoming[] = [];
    const pending = sequence(declaration.body.statements, [{ from: start.id }], { failures });
    if (pending.length) add(source.getLineAndCharacterOfPosition(declaration.body.end - 1).line + 1, "함수 끝", pending);
    if (failures.length) add(undefined, asyncFunction ? "함수가 반환한 Promise 거절" : "함수가 예외를 던져 종료", failures);
    active.add(node.id);
    const matches = sites.length ? await calls(node, sites.map(({ line }) => line)) : [];
    for (const { line, step, awaited } of sites) {
      const targets = matches.filter(match => match.line === line);
      if (targets.length !== 1) continue;
      const target = targets[0].target;
      if (active.has(target.id) || remaining <= 0) {
        step.unresolved = active.has(target.id) ? "이미 따라가는 함수로 돌아오는 호출입니다." : "분석 단계 한도에 도달했습니다.";
        continue;
      }
      const implementation = await expand(target, awaited);
      if (implementation) {
        step.implementation = implementation;
        delete step.unresolved;
      } else {
        step.unresolved = "호출 대상의 상세 흐름을 확인할 수 없습니다.";
      }
    }
    active.delete(node.id);
    if (asyncFunction || hasLoopFlow || hasLoopExitFlow) {
      // 이전 계획의 참조가 새 분석 단계에 잘못 연결되는 것을 막습니다.
      const prefix = hasCatchFinallyFlow ? "async-catch-finally-v1:"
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
