import { createHash } from "node:crypto";
import ts from "typescript";
import type { HttpFact } from "./graph.js";
import { isHttpSource, isTypeScriptSource, readSource } from "./sources.js";

export interface HttpFileFacts {
  path: string;
  digest: string;
  facts: HttpFact[];
}

const methods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

function literal(node: ts.Node | undefined): string | undefined {
  return node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined;
}

function staticPath(node: ts.Node | undefined): string | undefined {
  const path = literal(node);
  return path && path.length <= 1024 && /^\/(?:[\w.~\-]+(?:\/[\w.~\-]+)*\/?)?$/.test(path) &&
    !path.split("/").some((segment) => segment === "." || segment === "..") ? path : undefined;
}

function requestMethod(node: ts.Expression | undefined): string | undefined {
  if (!node) return "GET";
  if (!ts.isObjectLiteralExpression(node)) return;
  let method = "GET";
  for (const item of node.properties) {
    // 동적 옵션은 앞서 읽은 메서드를 덮어쓸 수 있다.
    if (!ts.isPropertyAssignment(item) || ts.isComputedPropertyName(item.name)) return;
    const name = ts.isIdentifier(item.name) ? item.name.text : literal(item.name);
    if (name !== "method") continue;
    const value = literal(item.initializer);
    if (!value || !methods.has(value)) return;
    method = value;
  }
  return method;
}

export function extractHttpFacts(path: string, text: string): { facts: HttpFact[]; syntaxIssue: boolean } {
  const filename = path.endsWith(".ts") ? "/source.ts" : "/source.js";
  const options: ts.CompilerOptions = { noLib: true, noResolve: true, allowJs: true, target: ts.ScriptTarget.Latest };
  const source = ts.createSourceFile(filename, text, ts.ScriptTarget.Latest, true);
  const program = ts.createProgram([filename], options, {
    getSourceFile: (name) => name === filename ? source : undefined,
    fileExists: (name) => name === filename,
    readFile: (name) => name === filename ? text : undefined,
    getDefaultLibFileName: () => "",
    getCurrentDirectory: () => "/",
    getCanonicalFileName: (name) => name,
    getNewLine: () => "\n",
    useCaseSensitiveFileNames: () => true,
    writeFile: () => { throw new Error("HTTP 소스 분석은 파일을 출력하지 않습니다."); },
  });
  if (program.getSyntacticDiagnostics(source).length) return { facts: [], syntaxIssue: true };
  const checker = program.getTypeChecker();
  const expressFactories = new Set<ts.Symbol>();
  const expressApps = new Set<ts.Symbol>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || literal(statement.moduleSpecifier) !== "express") continue;
    const name = statement.importClause?.name;
    if (!name || statement.importClause?.isTypeOnly) continue;
    const symbol = checker.getSymbolAtLocation(name);
    if (symbol) expressFactories.add(symbol);
  }
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const declaration of statement.declarationList.declarations) {
      const init = declaration.initializer;
      if (!ts.isIdentifier(declaration.name) || !init || !ts.isCallExpression(init) || !ts.isIdentifier(init.expression)) continue;
      const factory = checker.getSymbolAtLocation(init.expression);
      const app = checker.getSymbolAtLocation(declaration.name);
      if (factory && app && expressFactories.has(factory)) expressApps.add(app);
    }
  }

  const facts: HttpFact[] = [];
  function add(kind: HttpFact["kind"], method: string | undefined, node: ts.CallExpression) {
    const route = staticPath(node.arguments[0]);
    if (!route || !method || !methods.has(method)) return;
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    facts.push({ kind, method, path: route, file: path, line });
  }
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && !node.questionDotToken) {
      const { expression } = node;
      if (ts.isIdentifier(expression) && expression.text === "fetch" && !checker.getSymbolAtLocation(expression)) {
        add("request", requestMethod(node.arguments[1]), node);
      } else if (ts.isPropertyAccessExpression(expression) && !expression.questionDotToken &&
          ts.isIdentifier(expression.expression) && ts.isExpressionStatement(node.parent) && node.parent.parent === source &&
          node.arguments.length >= 2) {
        const app = checker.getSymbolAtLocation(expression.expression);
        const name = expression.name.text;
        if (app && expressApps.has(app) && name === name.toLowerCase()) add("route", name.toUpperCase(), node);
      }
    }
    node.forEachChild(visit);
  }
  visit(source);
  return { facts, syntaxIssue: false };
}

export async function collectHttpFacts(
  root: string, sources: Map<string, string>, previous: HttpFileFacts[] = [], changedPaths: string[] = [],
): Promise<{ files: HttpFileFacts[]; parsedFiles: number; changedTypeScriptSources: Map<string, string> }> {
  const cached = new Map(previous.map((file) => [file.path, file]));
  const changes = new Set(changedPaths);
  const files: HttpFileFacts[] = [];
  const changedTypeScriptSources = new Map<string, string>();
  let parsedFiles = 0;
  for (const [path, filename] of sources) {
    if (!isHttpSource(path)) continue;
    const old = cached.get(path);
    if (old && !changes.has(path)) { files.push(old); continue; }
    const text = await readSource(root, filename);
    const digest = createHash("sha256").update(text).digest("hex");
    if (old?.digest === digest) { files.push(old); continue; }
    const { facts, syntaxIssue } = extractHttpFacts(path, text);
    if (syntaxIssue) throw new Error(`HTTP 분석 대상 ${path}의 구문을 확인해 주세요.`);
    files.push({ path, digest, facts });
    if (isTypeScriptSource(path)) changedTypeScriptSources.set(path, text);
    parsedFiles++;
  }
  return { files, parsedFiles, changedTypeScriptSources };
}
