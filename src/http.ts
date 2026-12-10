import { createHash } from "node:crypto";
import { extname } from "node:path";
import ts from "typescript";
import type { HttpFact } from "./graph.js";
import { isJavaScriptSource, isScriptSource, readSource } from "./sources.js";
import { fileCallables } from "./typescript.js";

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
  const filename = "/source" + extname(path);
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

  const language = isJavaScriptSource(path) ? "javascript" : "typescript";
  const callables = new Map<ts.Node, string>(fileCallables(source, path, language)
    .map(({ declaration, node }) => [declaration, node.id]));
  const facts: HttpFact[] = [];
  function add(kind: HttpFact["kind"], method: string | undefined, node: ts.CallExpression, owner?: string, operation?: string) {
    const route = staticPath(node.arguments[0]);
    if (!route || !method || !methods.has(method)) return;
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    const anchor = owner && operation ? { node: owner, operation } : undefined;
    facts.push({ kind, method, path: route, file: path, line, ...(anchor ? { anchor } : {}) });
  }
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && !node.questionDotToken) {
      const { expression } = node;
      if (ts.isIdentifier(expression) && expression.text === "fetch" && !checker.getSymbolAtLocation(expression)) {
        let owner = node.parent;
        while (owner && !ts.isFunctionLike(owner)) owner = owner.parent;
        add("request", requestMethod(node.arguments[1]), node, owner && callables.get(owner), expression.text);
      } else if (ts.isPropertyAccessExpression(expression) && !expression.questionDotToken &&
          ts.isIdentifier(expression.expression) && ts.isExpressionStatement(node.parent) && node.parent.parent === source &&
          node.arguments.length >= 2) {
        const app = checker.getSymbolAtLocation(expression.expression);
        const name = expression.name.text;
        if (app && expressApps.has(app) && name === name.toLowerCase()) {
          const handler = node.arguments.at(-1);
          const declaration = handler && ts.isIdentifier(handler) ? checker.getSymbolAtLocation(handler)?.valueDeclaration : undefined;
          add("route", name.toUpperCase(), node,
            declaration && callables.get(declaration), expression.expression.text + "." + name);
        }
      }
    }
    node.forEachChild(visit);
  }
  visit(source);
  return { facts, syntaxIssue: false };
}

export async function collectHttpFacts(
  root: string, sources: Map<string, string>, previous: HttpFileFacts[] = [], changedPaths: string[] = [],
): Promise<{ files: HttpFileFacts[]; parsedFiles: number; changedSources: Map<string, string> }> {
  const cached = new Map(previous.map((file) => [file.path, file]));
  const changes = new Set(changedPaths);
  const files: HttpFileFacts[] = [];
  const changedSources = new Map<string, string>();
  let parsedFiles = 0;
  for (const [path, filename] of sources) {
    if (!isScriptSource(path)) continue;
    const old = cached.get(path);
    if (old && !changes.has(path)) { files.push(old); continue; }
    const text = await readSource(root, filename);
    const digest = createHash("sha256").update(text).digest("hex");
    if (old?.digest === digest) { files.push(old); continue; }
    const { facts, syntaxIssue } = extractHttpFacts(path, text);
    if (syntaxIssue) throw new Error(`HTTP 분석 대상 ${path}의 구문을 확인해 주세요.`);
    files.push({ path, digest, facts });
    changedSources.set(path, text);
    parsedFiles++;
  }
  return { files, parsedFiles, changedSources };
}
