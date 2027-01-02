import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { readRecordFile, withRecordLock, writeRecordFile } from "./finish-record.js";
import type { ConnectionEvidence as Endpoint, EvidenceResult, HttpFact, ManualConnection } from "./graph.js";
import { httpMethods, isStaticHttpPath } from "./group.js";
import { RequestError } from "./local-http.js";
import { hasFunctionOwner, readPublishedNode } from "./published-source.js";

type Connection = {
  id: string;
  from: Endpoint;
  to: Endpoint;
  http?: ManualConnection["http"];
  status: "confirmed" | "review";
};
type Registry = { schemaVersion: 1; revision: string; connections: Connection[] };

export type ConnectionSource = {
  publication?: string;
  ready: boolean;
  evidence?: EvidenceResult[];
  http: HttpFact[];
  read: (node: string) => Promise<Awaited<ReturnType<typeof readPublishedNode>> | undefined>;
};
type Sources = Map<string, ConnectionSource>;
type Snapshot = { sources: Sources; current: () => boolean };
type Submission = { connection: Connection; revision: string; publications: [string, string] };
type Result = { registry: Registry; active: Connection[]; changed: boolean };
const invalid = () => new RequestError(400, "연결 ID와 양쪽 저장소, 노드, 원문 범위와 지문을 확인해 주세요.");
const conflict = () => new RequestError(409, "지도 또는 연결 기록이 바뀌었습니다. 최신 지도에서 양쪽 원문을 다시 확인해 주세요.");
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 &&
  value.length <= 8192 && !value.includes("\0");

function endpoint(value: unknown): Endpoint {
  const { repository, node, path, line, lines, digest } = (value ?? {}) as Endpoint;
  if (!text(repository) || !text(node) || !text(path) || path.includes("\\") ||
      path.split("/").some(part => !part || part === "." || part === "..") ||
      !Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(lines) || lines < 1 || lines > 100 ||
      !text(digest) || !/^[a-f0-9]{64}$/.test(digest)) throw invalid();
  return { repository, node, path, line, lines, digest };
}

function connection(value: unknown, status: Connection["status"]): Connection {
  const item = (value ?? {}) as Connection;
  const { id, http } = item;
  if (!text(id) || !/^[a-zA-Z0-9_-]{1,100}$/.test(id) || !["confirmed", "review"].includes(status)) throw invalid();
  const from = endpoint(item.from), to = endpoint(item.to);
  if (from.repository === to.repository) throw invalid();
  if (http === undefined) return { id, from, to, status };
  if (!http || !httpMethods.has(http.method) || !text(http.path) || !isStaticHttpPath(http.path)) throw invalid();
  return { id, from, to, status, http: { method: http.method, path: http.path } };
}

function submission(input: Record<string, unknown>): Submission {
  const { revision, from, to } = input;
  const left = (from as { publication?: unknown })?.publication;
  const right = (to as { publication?: unknown })?.publication;
  if (!text(revision) || !text(left) || !text(right)) throw invalid();
  return { connection: connection(input, "confirmed"), revision, publications: [left, right] };
}

function validateRegistry(value: Registry): Registry {
  if (value?.schemaVersion !== 1 || !text(value.revision) || !Array.isArray(value.connections)) throw invalid();
  const ids = new Set<string>(), pairs = new Set<string>(), routes = new Set<string>();
  const connections = value.connections.map(item => {
    const link = connection(item, item?.status);
    const { id, from, to, http } = link;
    const pair = JSON.stringify([from.repository, from.node, to.repository, to.node]);
    const route = http && JSON.stringify([from.repository, to.repository, http.method, http.path]);
    if (ids.has(id) || pairs.has(pair) || route && routes.has(route)) {
      throw new RequestError(409, "같은 연결이 이미 있습니다. 기존 연결 ID를 확인해 주세요.");
    }
    ids.add(id);
    pairs.add(pair);
    if (route) routes.add(route);
    return link;
  });
  return { schemaVersion: 1, revision: value.revision, connections };
}

// 줄 번호는 힌트다. 동일한 구간이 파일에서 한 번만 나오고 같은 선언 안에 있어야 한다.
function locate(endpoint: Endpoint, file: string, excerpt: { path: string; line: number; text: string }): Endpoint | null {
  if (excerpt.path !== endpoint.path) return null;
  const lines = file.split(/\r?\n/);
  const declaration = excerpt.text.split(/\r?\n/);
  // 선언 첫 줄의 들여쓰기는 발췌문에서 빠진다. 두 지문 모두 같은 범위로 중복을 검사한다.
  const first = declaration.slice(0, endpoint.lines).join("\n");
  const firstLine = lines.slice(excerpt.line - 1, excerpt.line - 1 + endpoint.lines).join("\n");
  const declarationStart = endpoint.lines <= declaration.length && first === firstLine.replace(/^[ \t]+/, "") &&
    (digest(firstLine) === endpoint.digest || digest(first) === endpoint.digest);
  let match: number | undefined;
  for (let i = 0; i + endpoint.lines <= lines.length; i++) {
    const span = lines.slice(i, i + endpoint.lines).join("\n");
    if (!span.trim()) continue;
    if (declarationStart ? span.replace(/^[ \t]+/, "") !== first : digest(span) !== endpoint.digest) continue;
    if (match !== undefined) return null;
    const offset = i + 1 - excerpt.line;
    if (offset < 0 || offset + endpoint.lines > declaration.length) return null;
    if (declarationStart ? offset !== 0 : declaration.slice(offset, offset + endpoint.lines).join("\n") !== span) return null;
    match = i + 1;
  }
  return match === undefined ? null : { ...endpoint, line: match };
}

type NodeRead = Awaited<ReturnType<typeof readPublishedNode>>;

async function checkEvidence(endpoint: Endpoint, node: NodeRead): Promise<Endpoint | null | undefined> {
  if (node === null) return undefined;
  if (node === "missing") return null;
  const match = locate(endpoint, node.file, node.excerpt);
  if (match && node.functions && await hasFunctionOwner(node.file, node.functions, match.line, match.lines)) return null;
  return match;
}

export async function analyzeEvidence(
  targets: Endpoint[], databasePath: string, sourcePath: string, rootIdentity: { dev: number; ino: number },
  analyzed: Map<string, string>,
): Promise<EvidenceResult[]> {
  const results: EvidenceResult[] = [];
  for (const evidence of targets) {
    const node = await readPublishedNode({ target: evidence.node, databasePath, sourcePath, rootIdentity }, true, analyzed);
    const match = await checkEvidence(evidence, node);
    if (match !== undefined) results.push({ evidence, line: match?.line ?? null });
  }
  return results;
}

function proofKey(side: Endpoint, publication?: string) {
  return JSON.stringify([publication, side.repository, side.node, side.path, side.lines, side.digest]);
}

async function verifyEndpoint(endpoint: Endpoint, sources: Sources, verified: Set<string>): Promise<Endpoint | null | undefined> {
  const source = sources.get(endpoint.repository);
  if (!source) return null;
  if (!source.publication) return undefined;
  const key = proofKey(endpoint, source.publication);
  const result = source.evidence?.find(item => proofKey(item.evidence, source.publication) === key);
  if (result?.line === null) return null;
  const node = await source.read(endpoint.node);
  // 저장과 분석 사이에는 이미 확인한 같은 공개본의 선을 유지한다.
  // 읽기 실패나 새 공개본에는 이전 결과를 사용하지 않는다.
  if (node === null && !source.ready && (verified.has(key) || result)) return { ...endpoint, line: result?.line ?? endpoint.line };
  return node === undefined ? undefined : checkEvidence(endpoint, node);
}

function matchesHttp(link: Connection, sources: Sources): boolean {
  const { http, from, to } = link;
  if (!http) return true;
  const matches = (endpoint: Endpoint, kind: HttpFact["kind"]) =>
    sources.get(endpoint.repository)?.http.some(fact => fact.kind === kind && fact.file === endpoint.path &&
      fact.method === http.method && fact.path === http.path && fact.line >= endpoint.line &&
      fact.line < endpoint.line + endpoint.lines);
  return Boolean(matches(from, "request") && matches(to, "route"));
}

export function manualReferences(active: Connection[]): ManualConnection[] {
  const reference = ({ repository, node }: Endpoint) => ({ repository, node });
  return active.map(({ id, from, to, http }) => ({
    id, from: reference(from), to: reference(to), ...(http ? { http } : {}),
  }));
}

export class ConnectionRegistry {
  private readonly path: string;
  private queue: Promise<unknown> = Promise.resolve();
  private verified = new Set<string>();
  revision = "empty";

  constructor(config: string, private readonly snapshot: () => Snapshot) {
    this.path = join(config, "connections.json");
  }

  private async read(path = this.path): Promise<Registry> {
    try {
      const file = await readRecordFile<Registry>(path);
      return file === undefined ? { schemaVersion: 1, revision: "empty", connections: [] } : validateRegistry(file);
    } catch {
      throw new RequestError(409, "연결 기록을 읽을 수 없습니다. .worldmap/connections.json의 형식과 접근 권한을 확인해 주세요.");
    }
  }

  // 등록, 재검사, 상태 저장을 같은 순서로 처리하고 다른 프로세스가 갱신한 기록은 덮어쓰지 않는다.
  update(input?: Record<string, unknown>): Promise<Result> {
    const result = this.queue.then(() => this.reconcile(input && submission(input)));
    this.queue = result.catch(() => undefined);
    return result;
  }

  async drain(): Promise<void> {
    await this.queue;
  }

  async targets(repository: string): Promise<Endpoint[]> {
    const registry = await this.read();
    return registry.connections.filter(link => link.status === "confirmed")
      .flatMap(link => [link.from, link.to]).filter(side => side.repository === repository);
  }

  private async reconcile(submit?: Submission): Promise<Result> {
    for (;;) {
      const registry = await this.read();
      const { sources, current } = this.snapshot();
      const next = [...registry.connections];
      if (submit) {
        const { connection, publications } = submit;
        if (submit.revision !== registry.revision || [connection.from, connection.to].some((side, i) => {
          const source = sources.get(side.repository);
          return !source?.ready || source.publication !== publications[i];
        })) throw conflict();
        const index = next.findIndex(item => item.id === connection.id);
        if (index < 0) next.push(connection);
        else next[index] = connection;
      }
      const active: Connection[] = [];
      const verified = new Set<string>();
      for (const [index, link] of next.entries()) {
        if (link.status === "review") continue;
        const [from, to] = await Promise.all([verifyEndpoint(link.from, sources, this.verified),
          verifyEndpoint(link.to, sources, this.verified)]);
        for (const side of [from, to]) if (side) verified.add(proofKey(side, sources.get(side.repository)?.publication));
        if (from === null || to === null || from && to && !matchesHttp({ ...link, from, to }, sources)) {
          next[index] = { ...link, status: "review" };
        } else if (from && to) {
          next[index] = { ...link, from, to };
          active.push(next[index]);
        }
        if (link === submit?.connection && (!from || !to || from.line !== link.from.line ||
            to.line !== link.to.line || next[index].status !== "confirmed")) throw conflict();
      }
      if (!current()) {
        if (submit) throw conflict();
        continue;
      }
      const changed = JSON.stringify(next) !== JSON.stringify(registry.connections);
      if (!changed) {
        this.revision = registry.revision;
        this.verified = verified;
        return { registry, active, changed };
      }
      const updated = validateRegistry({ schemaVersion: 1, revision: randomUUID(), connections: next });
      const saved = await withRecordLock(this.path + ".lock", async () => {
        const latest = await this.read();
        if (!current() || JSON.stringify(latest) !== JSON.stringify(registry)) return false;
        await writeRecordFile(this.path, updated, async temporary => {
          const written = await this.read(temporary);
          if (JSON.stringify(written) !== JSON.stringify(updated) || !current()) throw conflict();
        });
        return true;
      });
      if (!saved) {
        if (submit) throw conflict();
        continue;
      }
      this.revision = updated.revision;
      if (!submit && !current()) continue;
      this.verified = verified;
      return { registry: updated, active, changed };
    }
  }
}
