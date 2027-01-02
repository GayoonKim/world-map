import { basename } from "node:path";
import { createHash } from "node:crypto";
import { assertCopyBasis, readGraph, readSourceSnapshot, readSwiftRulePaths, writeGraph, type SourceSnapshot } from "./database.js";
import { readPublishedNode } from "./published-source.js";
import { analyzeEvidence } from "./connections.js";
import { lstat } from "node:fs/promises";
import { prepareReplica } from "./replica.js";
import { discoverSources, isAnalyzedSource, isScriptSource, isTypeScriptSource, readSource } from "./sources.js";
import { collectSwiftFacts, resolveSwiftGraph, swiftAnalysisVersion } from "./swift.js";
import type { AnalysisRequest, AnalysisResult, Graph, UnresolvedCallSite } from "./graph.js";

const httpFileId = (path: string) => "http-file:" + path;

function resolveGraph(snapshot: SourceSnapshot): Graph & { unresolvedSites: UnresolvedCallSite[] } {
  const graph = resolveSwiftGraph(snapshot);
  graph.http = [...(graph.http ?? []), ...snapshot.httpFiles.flatMap((file) => file.facts)];
  for (const file of snapshot.httpFiles) {
    graph.nodes.push({ id: httpFileId(file.path), kind: "file", label: basename(file.path), path: file.path, line: 1 });
  }
  return graph;
}

async function assembleGraph(
  databasePath: string, sourcePath: string, approvedSources: Map<string, string>,
  snapshot: SourceSnapshot, previous: SourceSnapshot | undefined, changedSources: Map<string, string>,
): Promise<{ graph: ReturnType<typeof resolveGraph>; previousGraph?: Graph; additionalParsedFiles: number }> {
  const graph = resolveGraph(snapshot);
  const scriptFiles = snapshot.httpFiles;
  const previousGraph = previous ? await readGraph(databasePath) : undefined;
  if (!scriptFiles.length) return { graph, previousGraph, additionalParsedFiles: 0 };

  if (previous && previousGraph && previous.files.every(file => file.analysisVersion === swiftAnalysisVersion) &&
      previous.httpFiles.length === scriptFiles.length &&
      scriptFiles.every(({ path, digest }, i) =>
        path === previous.httpFiles[i].path && digest === previous.httpFiles[i].digest)) {
    graph.nodes = graph.nodes.concat(previousGraph.nodes.filter(node => node.kind === "function" && isScriptSource(node.path)));
    graph.relations = graph.relations.concat(previousGraph.relations.filter(relation => isScriptSource(relation.path)));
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

  const { resolveScriptGraph } = await import("./typescript.js");
  for (const language of ["typescript", "javascript"] as const) {
    if (!sources[language].size) continue;
    const scriptGraph = resolveScriptGraph(sources[language], language);
    graph.nodes = graph.nodes.concat(scriptGraph.nodes);
    graph.relations = graph.relations.concat(scriptGraph.nodes.map(node => ({
      from: httpFileId(node.path), to: node.id, kind: "contains", path: node.path, line: node.line,
    })), scriptGraph.relations);
    graph.unresolvedCalls += scriptGraph.unresolvedCalls;
  }
  return { graph, previousGraph, additionalParsedFiles: scriptFiles.length - changedSources.size };
}

process.once("message", async (request: AnalysisRequest) => {
  let result: AnalysisResult;
  try {
    if (request.mode === "source") {
      const result = await readPublishedNode(request);
      const source = result && result !== "missing" ? result.excerpt : result;
      process.send?.({ analysisId: request.analysisId, ok: true, source } satisfies AnalysisResult, () => process.disconnect?.());
      return;
    }
    const { analysisId, sourcePath, databasePath } = request;
    const update = request.mode === "update" ? request : undefined;
    if (update) await assertCopyBasis(update.baseDatabasePath);
    const replication = update ? await prepareReplica(update.baseDatabasePath, databasePath) : undefined;
    const previous = update ? await readSourceSnapshot(databasePath) : undefined;
    const previousRulePaths = request.mode === "recover" ? await readSwiftRulePaths(request.baseDatabasePath) : previous?.rulePaths;
    const sources = await discoverSources(sourcePath, isAnalyzedSource, previousRulePaths, request.mode !== "update");
    if (!sources.files.size && request.mode === "initial" && !request.allowEmpty) {
      throw new Error("분석할 Swift 또는 JavaScript 및 TypeScript 파일이 없습니다.");
    }
    const targets = new Set(request.evidence?.map(side => side.path));
    const analyzed = new Map<string, string>();
    const swift = await collectSwiftFacts(sourcePath, {
      ...sources,
      read: async path => {
        const source = await readSource(sourcePath, sources.files.get(path)!);
        if (targets.has(path)) analyzed.set(path, source);
        return source;
      },
    }, update && previous ? { previous, changedPaths: update.changedPaths } : undefined);
    const http = [...sources.files.keys()].some(isScriptSource)
      ? await (await import("./http.js")).collectHttpFacts(sourcePath, sources.files, previous?.httpFiles, update?.changedPaths)
      : { files: [], parsedFiles: 0, changedSources: new Map<string, string>() };
    const snapshot = { ...swift.snapshot, httpFiles: http.files };
    let parsedFiles = swift.parsedFiles + http.parsedFiles;
    const changed = !previous || parsedFiles !== 0 || snapshot.files.length !== previous.files.length ||
      snapshot.httpFiles.length !== previous.httpFiles.length ||
      JSON.stringify(snapshot.rulePaths) !== JSON.stringify(previous.rulePaths);
    if (changed) {
      const { graph, previousGraph, additionalParsedFiles } = await assembleGraph(
        databasePath, sourcePath, sources.files, snapshot, previous, http.changedSources,
      );
      const evidence = new Map<string, UnresolvedCallSite[]>();
      for (const site of graph.unresolvedSites) {
        const sites = evidence.get(site.path) ?? [];
        sites.push(site);
        evidence.set(site.path, sites);
      }
      const published = { ...snapshot, files: snapshot.files.map(file => {
        const unresolvedSites = evidence.get(file.path);
        return JSON.stringify(unresolvedSites) === JSON.stringify(file.unresolvedSites) ? file : { ...file, unresolvedSites };
      }) };
      await writeGraph(databasePath, graph, published, previous && previousGraph && { graph: previousGraph, snapshot: previous });
      parsedFiles += additionalParsedFiles;
    }
    // 원문이 다음 저장으로 바뀌기 전에 이 발행본에 대한 근거 판정만 전달한다.
    for (const path of targets) {
      const script = http.changedSources.get(path);
      if (script !== undefined) analyzed.set(path, script);
    }
    const evidence = changed && request.evidence?.length ?
      await analyzeEvidence(request.evidence, databasePath, sourcePath, await lstat(sourcePath), analyzed) : undefined;
    result = { analysisId, ok: true, changed, parsedFiles, replication, evidence, ruleInputs: sources.ruleInputs };
  } catch (error) {
    result = {
      analysisId: request.analysisId, ok: false,
      error: request.mode === "source" && (error as NodeJS.ErrnoException).code
        ? "지정한 소스의 경로와 읽기 권한을 확인한 뒤 다시 저장해 주세요." : (error as Error).message,
    };
  }
  process.send?.(result, () => process.disconnect?.());
});
