import { basename } from "node:path";
import { createHash } from "node:crypto";
import { assertCopyBasis, readPublishedImplementation, readPublishedSource, readGraph, readSourceSnapshot, readSwiftRulePaths, writeGraph, type SourceSnapshot } from "./database.js";
import { prepareReplica } from "./replica.js";
import { discoverSources, isAnalyzedSource, isJavaScriptSource, isScriptSource, isTypeScriptSource, readScopedSource, readSource } from "./sources.js";
import { analyzeSwiftImplementation, collectSwiftFacts, readSwiftDeclaration, resolveSwiftGraph } from "./swift.js";
import type { AnalysisRequest, AnalysisResult, FlowBases, Graph, SourceExcerpt } from "./graph.js";

const httpFileId = (path: string) => "http-file:" + path;

function resolveGraph(snapshot: SourceSnapshot): Graph {
  const graph = resolveSwiftGraph(snapshot);
  graph.http = snapshot.httpFiles.flatMap((file) => file.facts);
  for (const file of snapshot.httpFiles) {
    graph.nodes.push({ id: httpFileId(file.path), kind: "file", label: basename(file.path), path: file.path, line: 1 });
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
  const declaration = isScriptSource(node.path)
    ? (await import("./typescript.js")).readScriptDeclaration(source, node)
    : await readSwiftDeclaration(source, node);
  return declaration ? { path: node.path, ...declaration } : "missing";
}

async function assembleGraph(
  databasePath: string, sourcePath: string, approvedSources: Map<string, string>,
  snapshot: SourceSnapshot, previous: SourceSnapshot | undefined, changedSources: Map<string, string>,
): Promise<{ graph: Graph; previousGraph?: Graph; additionalParsedFiles: number }> {
  const graph = resolveGraph(snapshot);
  const scriptFiles = snapshot.httpFiles;
  const previousGraph = previous
    ? previous.httpFiles.length ? await readGraph(databasePath) : resolveGraph(previous)
    : undefined;
  if (!scriptFiles.length) return { graph, previousGraph, additionalParsedFiles: 0 };

  if (previous && previousGraph && previous.httpFiles.length === scriptFiles.length &&
      scriptFiles.every(({ path, digest }, i) =>
        path === previous.httpFiles[i].path && digest === previous.httpFiles[i].digest &&
        previous.httpFiles[i].standardPromiseAll !== undefined)) {
    graph.nodes = graph.nodes.concat(previousGraph.nodes.filter(node => node.kind === "function" && isScriptSource(node.path)));
    graph.relations = graph.relations.concat(previousGraph.relations.filter(relation => isScriptSource(relation.path)));
    const exports = previousGraph.firebaseCallables?.filter(fact => fact.kind === "export");
    if (exports?.length) graph.firebaseCallables = (graph.firebaseCallables ?? []).concat(exports);
    graph.unresolvedCalls += previousGraph.unresolvedCalls - resolveSwiftGraph(previous).unresolvedCalls;
    return { graph, previousGraph, additionalParsedFiles: 0 };
  }

  const sources = { typescript: new Map<string, string>(), javascript: new Map<string, string>() };
  for (const { path, digest } of scriptFiles) {
    const filename = approvedSources.get(path);
    if (!filename) throw new Error("JavaScript 또는 TypeScript 분석 대상의 등록 범위를 확인해 주세요.");
    const text = changedSources.get(path) ?? await readSource(sourcePath, filename);
    if (createHash("sha256").update(text).digest("hex") !== digest) {
      throw new Error("JavaScript 또는 TypeScript 분석 중 소스가 바뀌었습니다. 다음 갱신에서 다시 확인합니다.");
    }
    sources[isTypeScriptSource(path) ? "typescript" : "javascript"].set(path, text);
  }

  const { resolveScriptGraph, collectStandardPromiseAll } = await import("./typescript.js");
  const standardPromiseAll = new Map<string, number[]>();
  for (const language of ["typescript", "javascript"] as const) {
    if (!sources[language].size) continue;
    const scriptGraph = resolveScriptGraph(sources[language], language);
    if (scriptGraph.firebaseCallables) {
      graph.firebaseCallables = (graph.firebaseCallables ?? []).concat(scriptGraph.firebaseCallables);
    }
    graph.nodes = graph.nodes.concat(scriptGraph.nodes);
    graph.relations = graph.relations.concat(scriptGraph.nodes.map(node => ({
      from: httpFileId(node.path), to: node.id, kind: "contains", path: node.path, line: node.line,
    })), scriptGraph.relations);
    graph.unresolvedCalls += scriptGraph.unresolvedCalls;
    for (const [path, positions] of collectStandardPromiseAll(sources[language], language)) {
      standardPromiseAll.set(path, positions);
    }
  }
  snapshot.httpFiles = scriptFiles.map(file => ({ ...file, standardPromiseAll: standardPromiseAll.get(file.path) ?? [] }));
  return { graph, previousGraph, additionalParsedFiles: scriptFiles.length - changedSources.size };
}

process.once("message", async (request: AnalysisRequest) => {
  let result: AnalysisResult;
  try {
    if (request.mode === "implementation") {
      const { analysisId, databasePath, target, sourcePath, rootIdentity } = request;
      const result = await readPublishedImplementation(databasePath, target, request.swiftOnly, async (
        { node, digest, calls, standardPromiseAll, previousRulePaths },
      ) => {
        const read = async (path: string) => {
          const expected = await digest(path);
          if (!expected) return null;
          const { source } = await readScopedSource(sourcePath, path, previousRulePaths, rootIdentity);
          return createHash("sha256").update(source).digest("hex") === expected ? source : null;
        };
        if (isScriptSource(node.path)) {
          const { analyzeScriptImplementation } = await import("./typescript.js");
          return analyzeScriptImplementation(node, read, calls, standardPromiseAll);
        }
        return analyzeSwiftImplementation(node, read, calls);
      });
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
    const http = [...sources.files.keys()].some(isScriptSource)
      ? await (await import("./http.js")).collectHttpFacts(sourcePath, sources.files, previous?.httpFiles, update?.changedPaths)
      : { files: [], parsedFiles: 0, changedSources: new Map<string, string>() };
    const snapshot = { ...swift.snapshot, httpFiles: http.files };
    let parsedFiles = swift.parsedFiles + http.parsedFiles;
    const changed = !previous || parsedFiles !== 0 || snapshot.files.length !== previous.files.length ||
      snapshot.httpFiles.length !== previous.httpFiles.length ||
      snapshot.httpFiles.some(file => file.standardPromiseAll === undefined) ||
      JSON.stringify(snapshot.rulePaths) !== JSON.stringify(previous.rulePaths);
    if (changed) {
      const { graph, previousGraph, additionalParsedFiles } = await assembleGraph(
        databasePath, sourcePath, sources.files, snapshot, previous, http.changedSources,
      );
      await writeGraph(databasePath, graph, snapshot, previous && previousGraph && { graph: previousGraph, snapshot: previous });
      parsedFiles += additionalParsedFiles;
    }
    const rulePaths = [...snapshot.rulePaths].sort();
    const flowBasis = createHash("sha256").update(JSON.stringify([
      snapshot.files.map(({ path, digest }) => [path, digest]).sort(), rulePaths,
    ])).digest("hex");
    const flowBases: NonNullable<FlowBases["flowBases"]> = {};
    for (const [language, includes] of [["typescript", isTypeScriptSource], ["javascript", isJavaScriptSource]] as const) {
      const files = snapshot.httpFiles.filter(({ path }) => includes(path));
      if (!files.length) continue;
      flowBases[language] = createHash("sha256").update(JSON.stringify([
        `${language}-v1`, files.map(({ path, digest }) => [path, digest]).sort(), rulePaths,
      ])).digest("hex");
    }
    result = { analysisId, ok: true, changed, parsedFiles, flowBasis,
      flowBases: Object.keys(flowBases).length ? flowBases : undefined, replication };
  } catch (error) {
    result = {
      analysisId: request.analysisId, ok: false,
      error: (request.mode === "implementation" || request.mode === "source") && (error as NodeJS.ErrnoException).code
        ? "지정한 소스의 경로와 읽기 권한을 확인한 뒤 다시 저장해 주세요." : (error as Error).message,
    };
  }
  process.send?.(result, () => process.disconnect?.());
});
