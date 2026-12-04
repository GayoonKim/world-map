import { basename } from "node:path";
import { createHash } from "node:crypto";
import { assertCopyBasis, readPublishedImplementation, readPublishedSource, readSourceSnapshot, readSwiftRulePaths, writeGraph, type SourceSnapshot } from "./database.js";
import { prepareReplica } from "./replica.js";
import { discoverSources, isAnalyzedSource, isHttpSource, readScopedSource } from "./sources.js";
import { analyzeSwiftImplementation, collectSwiftFacts, readSwiftDeclaration, resolveSwiftGraph } from "./swift.js";
import type { AnalysisRequest, AnalysisResult, Graph, SourceExcerpt } from "./graph.js";

function resolveGraph(snapshot: SourceSnapshot): Graph {
  const graph = resolveSwiftGraph(snapshot);
  graph.http = snapshot.httpFiles.flatMap((file) => file.facts);
  for (const file of snapshot.httpFiles) {
    graph.nodes.push({ id: `http-file:${file.path}`, kind: "file", label: basename(file.path), path: file.path, line: 1 });
  }
  return graph;
}

async function readNodeSource(request: Extract<AnalysisRequest, { mode: "source" }>): Promise<SourceExcerpt | "missing" | null> {
  const published = await readPublishedSource(request.databasePath, request.target);
  if (!published?.digest) return "missing";
  const { node, digest, previousRulePaths } = published;
  const { source } = await readScopedSource(request.sourcePath, node.path, previousRulePaths, request.rootIdentity);
  if (createHash("sha256").update(source).digest("hex") !== digest) return null;
  if (node.kind === "file") return { path: node.path, line: 1, text: source };
  const declaration = await readSwiftDeclaration(source, node);
  return declaration ? { path: node.path, ...declaration } : "missing";
}

process.once("message", async (request: AnalysisRequest) => {
  let result: AnalysisResult;
  try {
    if (request.mode === "implementation") {
      const { analysisId, databasePath, target, sourcePath, rootIdentity } = request;
      const result = await readPublishedImplementation(databasePath, target, ({ node, digest, calls, previousRulePaths }) =>
        analyzeSwiftImplementation(node, async path => {
          const expected = await digest(path);
          if (!expected) return null;
          const { source } = await readScopedSource(sourcePath, path, previousRulePaths, rootIdentity);
          return createHash("sha256").update(source).digest("hex") === expected ? source : null;
        }, calls));
      process.send?.({ analysisId, ok: true, ...result } satisfies AnalysisResult, () => process.disconnect?.());
      return;
    }
    if (request.mode === "source") {
      const source = await readNodeSource(request);
      process.send?.({ analysisId: request.analysisId, ok: true, source } satisfies AnalysisResult, () => process.disconnect?.());
      return;
    }
    const { analysisId, sourcePath, databasePath } = request;
    const update = request.mode === "update" ? request : undefined;
    if (update) await assertCopyBasis(update.baseDatabasePath);
    const replication = update ? await prepareReplica(update.baseDatabasePath, databasePath) : undefined;
    const previous = update ? await readSourceSnapshot(databasePath) : undefined;
    const previousRulePaths = request.mode === "recover" ? await readSwiftRulePaths(request.baseDatabasePath) : previous?.rulePaths;
    const sources = await discoverSources(sourcePath, isAnalyzedSource, previousRulePaths);
    if (!sources.files.size && request.mode === "initial") throw new Error("분석할 Swift 또는 JavaScript 및 TypeScript 파일이 없습니다.");
    const swift = await collectSwiftFacts(sourcePath, sources, update && previous ? { previous, changedPaths: update.changedPaths } : undefined);
    const http = [...sources.files.keys()].some(isHttpSource)
      ? await (await import("./http.js")).collectHttpFacts(sourcePath, sources.files, previous?.httpFiles, update?.changedPaths)
      : { files: [], parsedFiles: 0 };
    const snapshot = { ...swift.snapshot, httpFiles: http.files };
    const parsedFiles = swift.parsedFiles + http.parsedFiles;
    const changed = !previous || parsedFiles !== 0 || snapshot.files.length !== previous.files.length ||
      snapshot.httpFiles.length !== previous.httpFiles.length ||
      JSON.stringify(snapshot.rulePaths) !== JSON.stringify(previous.rulePaths);
    if (changed) await writeGraph(databasePath, resolveGraph(snapshot), snapshot,
      previous && { graph: resolveGraph(previous), snapshot: previous });
    const flowBasis = createHash("sha256").update(JSON.stringify([
      snapshot.files.map(({ path, digest }) => [path, digest]).sort(),
      [...snapshot.rulePaths].sort(),
    ])).digest("hex");
    result = { analysisId, ok: true, changed, parsedFiles, flowBasis, replication };
  } catch (error) {
    result = {
      analysisId: request.analysisId, ok: false,
      error: (request.mode === "implementation" || request.mode === "source") && (error as NodeJS.ErrnoException).code
        ? "지정한 소스의 경로와 읽기 권한을 확인한 뒤 다시 저장해 주세요." : (error as Error).message,
    };
  }
  process.send?.(result, () => process.disconnect?.());
});
