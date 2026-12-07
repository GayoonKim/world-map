import { stat } from "node:fs/promises";
import { createRequire } from "node:module";
import type { CodeNode, CodeRelation, FlowDiagram, Graph, ProjectFlowLocation } from "./graph.js";
import type { HttpFileFacts } from "./http.js";
import { indexCode, rankCode, type SearchPosting } from "./search.js";
import type { SwiftFileFacts, SwiftSnapshot } from "./swift.js";
import { isJavaScriptSource, isScriptSource, isSwiftSource, isTypeScriptSource } from "./sources.js";

const requireFromWorldMap = createRequire(import.meta.url);

type QueryParameters = Record<string, string | number | number[]>;
type QueryResult = { getAll(): Promise<Record<string, unknown>[]>; close(): void };
type PreparedStatement = { isSuccess(): boolean };
type DatabaseHandle = { close(): Promise<void> };
type Connection = {
  query(statement: string): Promise<QueryResult | QueryResult[]>;
  prepare(statement: string): Promise<PreparedStatement>;
  execute(statement: PreparedStatement, parameters: QueryParameters): Promise<QueryResult | QueryResult[]>;
};
type LadybugModule = {
  Database: new (path: string, bufferPoolSize?: number, enableCompression?: boolean, readOnly?: boolean) => DatabaseHandle;
  Connection: new (database: DatabaseHandle) => Connection;
};

function loadLadybug(): LadybugModule {
  const platform = `${process.platform}-${process.arch}`;

  let prebuilt: string;
  try {
    prebuilt = requireFromWorldMap.resolve(`@ladybugdb/core-${platform}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "MODULE_NOT_FOUND") throw error;
    throw new Error(`${platform}용 LadybugDB 공식 바이너리를 찾을 수 없습니다. 지원 환경을 확인하고 npm 선택 의존성을 포함해 다시 설치해 주세요.`, { cause: error });
  }
  return requireFromWorldMap(prebuilt) as LadybugModule;
}

const { Connection: DatabaseConnection, Database } = loadLadybug();

export interface SourceSnapshot extends SwiftSnapshot {
  httpFiles: HttpFileFacts[];
}

async function consume<T>(result: QueryResult | QueryResult[], read: (result: QueryResult) => T | Promise<T>): Promise<T> {
  if (Array.isArray(result)) {
    for (const item of result) item.close();
    throw new Error("그래프 DB 조회 결과 형식이 올바르지 않습니다.");
  }
  try {
    return await read(result);
  } finally {
    result.close();
  }
}

export async function assertCopyBasis(path: string): Promise<void> {
  for (const suffix of [".wal", ".wal.checkpoint", ".pinned.tmp", ".shadow"]) {
    const companion = await stat(path + suffix).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (companion && (suffix !== ".wal" || companion.size !== 0)) {
      throw new Error("그래프 DB에 복제 전 정리해야 할 파일이 남아 있습니다.");
    }
  }
}

function queryRows(connection: Connection, statement: string) {
  return connection.query(statement).then((result) => consume(result, (rows) => rows.getAll()));
}

async function analysisRulePaths(connection: Connection): Promise<string[]> {
  const metadata = await queryRows(connection, "MATCH (a:Analysis {id: 'initial'}) RETURN a.rulePaths AS rulePaths");
  if (metadata.length !== 1) throw new Error("이전 그래프 DB에 분석 기록이 없습니다.");
  return JSON.parse(String(metadata[0].rulePaths)) as string[];
}

export async function readSwiftRulePaths(path: string): Promise<string[]> {
  const db = new Database(path, undefined, undefined, true);
  const connection = new DatabaseConnection(db);
  try {
    return await analysisRulePaths(connection);
  } finally {
    await db.close();
  }
}

export async function readSourceSnapshot(path: string): Promise<SourceSnapshot> {
  const db = new Database(path, undefined, undefined, true);
  const connection = new DatabaseConnection(db);
  try {
    const files = await queryRows(connection, "MATCH (f:SwiftFile) RETURN f.facts AS facts ORDER BY f.path");
    const httpFiles = await queryRows(connection, "MATCH (f:HttpFile) RETURN f.facts AS facts ORDER BY f.path");
    return {
      files: files.map(({ facts }) => JSON.parse(String(facts)) as SwiftFileFacts),
      httpFiles: httpFiles.map(({ facts }) => JSON.parse(String(facts)) as HttpFileFacts),
      rulePaths: await analysisRulePaths(connection),
    };
  } finally {
    await db.close();
  }
}

function relationGroups(relations: CodeRelation[]): Map<string, CodeRelation[]> {
  const groups = new Map<string, CodeRelation[]>();
  for (const relation of relations) {
    const key = JSON.stringify([relation.from, relation.to, relation.kind, relation.path, relation.line]);
    const group = groups.get(key) ?? [];
    group.push(relation);
    groups.set(key, group);
  }
  return groups;
}

export async function writeGraph(
  path: string, graph: Graph, snapshot: SourceSnapshot, previous?: { graph: Graph; snapshot: SourceSnapshot },
): Promise<void> {
  const db = new Database(path);
  const connection = new DatabaseConnection(db);
  const statements = new Map<string, Awaited<ReturnType<Connection["prepare"]>>>();
  async function execute(query: string, fields: QueryParameters): Promise<void> {
    let prepared = statements.get(query);
    if (!prepared) {
      prepared = await connection.prepare(query);
      statements.set(query, prepared);
    }
    await consume(await connection.execute(prepared, fields), () => undefined);
  }
  const query = async (statement: string) => await consume(await connection.query(statement), () => undefined);
  try {
    if (!previous) {
      for (const statement of [
        "CREATE NODE TABLE Code(id STRING, kind STRING, label STRING, path STRING, line INT64, PRIMARY KEY(id))",
        "CREATE REL TABLE Relation(FROM Code TO Code, kind STRING, path STRING, line INT64)",
        "CREATE NODE TABLE Analysis(id STRING, unresolvedCalls INT64, syntaxIssues INT64, rulePaths STRING, http STRING, firebaseCallables STRING, PRIMARY KEY(id))",
        "CREATE NODE TABLE SwiftFile(path STRING, facts STRING, PRIMARY KEY(path))",
        "CREATE NODE TABLE HttpFile(path STRING, facts STRING, PRIMARY KEY(path))",
        "CREATE NODE TABLE SearchTerm(token STRING, postings STRING, PRIMARY KEY(token))",
      ]) await query(statement);
    }

    await query("BEGIN TRANSACTION");
    const oldNodes = new Map(previous?.graph.nodes.map((node) => [node.id, node]));
    const newNodes = new Map(graph.nodes.map((node) => [node.id, node]));
    const oldRelations = relationGroups(previous?.graph.relations ?? []);
    const newRelations = relationGroups(graph.relations);
    for (const [key, group] of oldRelations) {
      if (newRelations.get(key)?.length === group.length) continue;
      await execute(
        "MATCH (a:Code {id: $from})-[r:Relation]->(b:Code {id: $to}) WHERE r.kind = $kind AND r.path = $path AND r.line = $line DELETE r",
        { ...group[0] },
      );
    }
    for (const id of oldNodes.keys()) {
      if (!newNodes.has(id)) await execute("MATCH (n:Code {id: $id}) DELETE n", { id });
    }
    for (const node of graph.nodes) {
      const old = oldNodes.get(node.id);
      if (old?.kind === node.kind && old.label === node.label && old.path === node.path && old.line === node.line) continue;
      await execute(
        "MERGE (n:Code {id: $id}) SET n.kind = $kind, n.label = $label, n.path = $path, n.line = $line",
        { ...node },
      );
    }
    for (const [key, group] of newRelations) {
      if (oldRelations.get(key)?.length === group.length) continue;
      for (const relation of group) {
        await execute(
          "MATCH (a:Code {id: $from}), (b:Code {id: $to}) CREATE (a)-[:Relation {kind: $kind, path: $path, line: $line}]->(b)",
          { ...relation },
        );
      }
    }
    await updateFiles("SwiftFile", snapshot.files, previous?.snapshot.files);
    await updateFiles("HttpFile", snapshot.httpFiles, previous?.snapshot.httpFiles);
    const oldIndex = indexCode(previous?.graph.nodes ?? []);
    const newIndex = indexCode(graph.nodes);
    for (const [token, list] of newIndex) {
      const postings = JSON.stringify(list);
      if (postings === JSON.stringify(oldIndex.get(token))) continue;
      await execute("MERGE (t:SearchTerm {token: $token}) SET t.postings = $postings", { token, postings });
    }
    for (const token of oldIndex.keys()) {
      if (!newIndex.has(token)) await execute("MATCH (t:SearchTerm {token: $token}) DELETE t", { token });
    }
    await execute(
      "MERGE (a:Analysis {id: 'initial'}) SET a.unresolvedCalls = $unresolved, a.syntaxIssues = $syntax, a.rulePaths = $rulePaths, a.http = $http, a.firebaseCallables = $firebaseCallables",
      { unresolved: graph.unresolvedCalls, syntax: graph.syntaxIssues, rulePaths: JSON.stringify(snapshot.rulePaths), http: JSON.stringify(graph.http ?? []),
        firebaseCallables: JSON.stringify(graph.firebaseCallables ?? []) },
    );
    await query("COMMIT");
    await query("CHECKPOINT");
  } finally {
    await db.close();
  }
  await assertCopyBasis(path);

  async function updateFiles<T extends { path: string; digest: string; standardPromiseAll?: number[] }>(
    table: "SwiftFile" | "HttpFile", files: T[], previous?: T[],
  ) {
    const oldFiles = new Map(previous?.map(file => [file.path, file]));
    const newFiles = new Set(files.map((file) => file.path));
    for (const path of oldFiles.keys()) {
      if (!newFiles.has(path)) await execute(`MATCH (n:${table} {path: $path}) DELETE n`, { path });
    }
    for (const file of files) {
      const old = oldFiles.get(file.path);
      if (old?.digest === file.digest && JSON.stringify(old.standardPromiseAll) === JSON.stringify(file.standardPromiseAll)) continue;
      await execute(`MERGE (f:${table} {path: $path}) SET f.facts = $facts`, { path: file.path, facts: JSON.stringify(file) });
    }
  }
}

const codeById = "MATCH (n:Code {id: $id}) RETURN n.id AS id, n.kind AS kind, n.label AS label, n.path AS path, n.line AS line";

export async function readPublishedSource(path: string, id: string): Promise<{
  node: CodeNode; digest: string; previousRulePaths: string[];
} | undefined> {
  const db = new Database(path, undefined, undefined, true);
  const connection = new DatabaseConnection(db);
  try {
    const [code] = await consume(await connection.execute(await connection.prepare(codeById), { id }), rows => rows.getAll());
    if (!code) return;
    const node = { ...code, line: Number(code.line) } as CodeNode;
    const table = isSwiftSource(node.path) ? "SwiftFile" : isScriptSource(node.path) ? "HttpFile" : undefined;
    if (!table) return;
    const query = await connection.prepare(`MATCH (f:${table} {path: $path}) RETURN f.facts AS facts`);
    const [file] = await consume(await connection.execute(query, { path: node.path }), rows => rows.getAll());
    if (!file) return;
    const { digest } = JSON.parse(String(file.facts)) as { digest: string };
    return { node, digest, previousRulePaths: await analysisRulePaths(connection) };
  } finally {
    await db.close();
  }
}

export async function readPublishedImplementation(path: string, target: string | Pick<ProjectFlowLocation, "file" | "declaration">,
  swiftOnly: boolean | undefined, analyze: (input: {
    node: CodeNode;
    previousRulePaths: string[];
    digest: (path: string) => Promise<string | undefined>;
    calls: (node: CodeNode, lines: number[]) => Promise<{ line: number; target: CodeNode }[]>;
    standardPromiseAll: (path: string) => Promise<readonly number[]>;
  }) => Promise<FlowDiagram | "missing" | null>,
): Promise<{ implementation: FlowDiagram | "missing" | null; node?: string }> {
  const db = new Database(path, undefined, undefined, true);
  const connection = new DatabaseConnection(db);
  try {
    const lookup = await connection.prepare("MATCH (f:SwiftFile {path: $path}) RETURN f.facts AS facts");
    const files = new Map<string, SwiftFileFacts | undefined>();
    async function fileFacts(path: string): Promise<SwiftFileFacts | undefined> {
      if (!files.has(path)) {
        const [file] = await consume(await connection.execute(lookup, { path }), result => result.getAll());
        files.set(path, file && (JSON.parse(String(file.facts)) as SwiftFileFacts));
      }
      return files.get(path);
    }
    let node: CodeNode | undefined;
    if (typeof target === "string") {
      const [code] = await consume(await connection.execute(await connection.prepare(codeById), { id: target }), result => result.getAll());
      if (code?.kind === "function") node = { ...code, line: Number(code.line) } as CodeNode;
    } else if (isSwiftSource(target.file)) {
      const file = await fileFacts(target.file);
      const matches = file?.declarations.filter(item => `${item.type.label}.${item.node.label}` === target.declaration);
      if (matches?.length === 1) node = matches[0].node;
    } else if (!swiftOnly && isScriptSource(target.file)) {
      const query = await connection.prepare("MATCH (n:Code {path: $path, label: $label, kind: 'function'}) " +
        "RETURN n.id AS id, n.kind AS kind, n.label AS label, n.path AS path, n.line AS line");
      const matches = await consume(await connection.execute(query, { path: target.file, label: target.declaration }), result => result.getAll());
      if (matches.length === 1) node = { ...matches[0], line: Number(matches[0].line) } as CodeNode;
    }
    if (!node || (!isSwiftSource(node.path) && (swiftOnly || !isScriptSource(node.path)))) return { implementation: "missing" };
    const isStartingScriptLanguage = isTypeScriptSource(node.path) ? isTypeScriptSource : isJavaScriptSource;
    const httpLookup = isScriptSource(node.path)
      ? await connection.prepare("MATCH (f:HttpFile {path: $path}) RETURN f.facts AS facts") : undefined;
    const scriptFiles = new Map<string, HttpFileFacts | undefined>();
    async function scriptFacts(path: string): Promise<HttpFileFacts | undefined> {
      if (!httpLookup || !isStartingScriptLanguage(path)) return;
      if (!scriptFiles.has(path)) {
        const [file] = await consume(await connection.execute(httpLookup, { path }), result => result.getAll());
        scriptFiles.set(path, file && JSON.parse(String(file.facts)) as HttpFileFacts);
      }
      return scriptFiles.get(path);
    }
    const relations = await connection.prepare(
      "MATCH (a:Code {id: $id})-[r:Relation]->(b:Code) WHERE r.kind = 'calls' AND r.line IN $lines " +
      "RETURN r.line AS at, b.id AS id, b.kind AS kind, b.label AS label, b.path AS path, b.line AS line",
    );
    const implementation = await analyze({
      node,
      previousRulePaths: await analysisRulePaths(connection),
      async digest(path) {
        if (!httpLookup) return (await fileFacts(path))?.digest;
        return (await scriptFacts(path))?.digest;
      },
      async standardPromiseAll(path) {
        return (await scriptFacts(path))?.standardPromiseAll ?? [];
      },
      async calls(node, lines) {
        const rows = await consume(await connection.execute(relations, { id: node.id, lines }), result => result.getAll());
        return rows.map(({ at, ...target }) => ({
          line: Number(at), target: { ...target, line: Number(target.line) } as CodeNode,
        }));
      },
    });
    return { implementation, node: node.id };
  } finally {
    await db.close();
  }
}

export async function readCodeSearch(path: string, terms: string[][]): Promise<CodeNode[]> {
  const db = new Database(path, undefined, undefined, true);
  const connection = new DatabaseConnection(db);
  try {
    const lookup = await connection.prepare("MATCH (t:SearchTerm {token: $token}) RETURN t.postings AS postings");
    const index = new Map<string, SearchPosting[]>();
    for (const token of new Set(terms.flat())) {
      const [row] = await consume(await connection.execute(lookup, { token }), (result) => result.getAll());
      if (row) index.set(token, JSON.parse(String(row.postings)) as SearchPosting[]);
    }
    const ids = rankCode(terms, index);
    if (!ids.length) return [];
    const readNode = await connection.prepare(codeById);
    const matches: CodeNode[] = [];
    for (const id of ids) {
      const [node] = await consume(await connection.execute(readNode, { id }), (result) => result.getAll());
      if (!node) throw new Error("검색 색인에서 가리킨 코드가 그래프에 없습니다.");
      matches.push({ ...node, line: Number(node.line) } as CodeNode);
    }
    return matches;
  } finally {
    await db.close();
  }
}

export async function readGraph(path: string): Promise<Graph> {
  const db = new Database(path, undefined, undefined, true);
  const dbConnection = new DatabaseConnection(db);
  try {
    const nodes = await queryRows(dbConnection,
      "MATCH (n:Code) RETURN n.id AS id, n.kind AS kind, n.label AS label, n.path AS path, n.line AS line ORDER BY n.path, n.line, n.id",
    );
    const relations = await queryRows(dbConnection,
      "MATCH (a:Code)-[r:Relation]->(b:Code) RETURN a.id AS sourceId, b.id AS targetId, r.kind AS kind, r.path AS path, r.line AS line ORDER BY r.path, r.line, a.id, b.id",
    );
    const info = await queryRows(dbConnection,
      "MATCH (a:Analysis {id: 'initial'}) RETURN a.unresolvedCalls AS unresolvedCalls, a.syntaxIssues AS syntaxIssues, a.http AS http, a.firebaseCallables AS firebaseCallables",
    );
    if (info.length !== 1) throw new Error("그래프 DB의 분석 기록을 확인할 수 없습니다.");
    const firebaseCallables = JSON.parse(String(info[0].firebaseCallables));
    return {
      nodes: nodes.map(({ id, kind, label, path, line }) => ({ id, kind, label, path, line: Number(line) }) as CodeNode),
      relations: relations.map(({ sourceId, targetId, kind, path, line }) =>
        ({ from: sourceId, to: targetId, kind, path, line: Number(line) }) as CodeRelation),
      unresolvedCalls: Number(info[0].unresolvedCalls),
      syntaxIssues: Number(info[0].syntaxIssues),
      http: JSON.parse(String(info[0].http)),
      ...(firebaseCallables.length ? { firebaseCallables } : {}),
    };
  } finally {
    await db.close();
  }
}
