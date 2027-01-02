import { createHash } from "node:crypto";
import { readPublishedSource } from "./database.js";
import type { AnalysisRequest, CodeNode, PublishedSource } from "./graph.js";
import { isScriptSource, readScopedSource } from "./sources.js";
import { readSwiftDeclaration } from "./swift.js";

type SourceRequest = Omit<Extract<AnalysisRequest, { mode: "source" }>, "mode" | "analysisId">;
type Excerpt = Omit<PublishedSource, "publication" | "node">;

async function declarationOf(source: string, node: CodeNode) {
  return isScriptSource(node.path)
    ? (await import("./typescript.js")).readScriptDeclaration(source, node)
    : readSwiftDeclaration(source, node);
}

export async function readPublishedNode(request: SourceRequest, includeFunctions = false, analyzed?: Map<string, string>): Promise<{
  excerpt: Excerpt;
  file: string;
  functions?: CodeNode[];
} | "missing" | null> {
  const published = await readPublishedSource(request.databasePath, request.target, includeFunctions);
  if (!published?.digest) return "missing";
  const { node, digest, previousRulePaths } = published;
  const source = analyzed?.get(node.path) ??
    (await readScopedSource(request.sourcePath, node.path, previousRulePaths, request.rootIdentity)).source;
  if (createHash("sha256").update(source).digest("hex") !== digest) return null;
  if (node.kind === "file") return { excerpt: { path: node.path, line: 1, text: source }, file: source,
    functions: published.functions };
  const declaration = await declarationOf(source, node);
  return declaration ? { excerpt: { path: node.path, ...declaration, unresolvedSites: published.unresolvedSites },
    file: source, functions: published.functions } : "missing";
}

// 파일이나 타입의 점은 함수 점이 없는 구간에만 사용할 수 있다.
export async function hasFunctionOwner(file: string, functions: CodeNode[], line: number, lines: number): Promise<boolean> {
  const candidate = functions.find(node => node.line < line + lines);
  if (!candidate) return false;
  const declaration = await declarationOf(file, candidate);
  return !declaration || declaration.line + declaration.text.split(/\r?\n/).length > line;
}
