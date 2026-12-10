import type { ChatFlowDelivery, FlowLocation, FlowSegment } from "./chat-flow.js";
import type { CodeNode, Graph, GroupView, HttpFact } from "./graph.js";

export interface FlowNode {
  repository: string;
  publication: string;
  node: CodeNode;
}

interface FlowEndpoint {
  repository: string;
  node: string;
}

export interface FlowConnection {
  kind: "call" | "request" | "response";
  from: FlowEndpoint;
  to: FlowEndpoint;
  labels?: string[];
  http?: { method: string; path: string; request: FlowLocation; route: FlowLocation };
}

type BoundaryReason = "repository-missing" | "repository-ambiguous" | "map-unavailable" |
  "location-missing" | "location-ambiguous" | "publication-changed" | "disconnected" |
  "call-unresolved" | "call-ambiguous" | "search-limit" | "http-unresolved" | "http-ambiguous" | "response-unresolved";

export interface FlowBoundary {
  reason: BoundaryReason;
  segment?: number;
  from?: FlowLocation;
  to?: FlowLocation;
}

export interface ResolvedFlowGraph {
  requestId: string;
  title: string;
  nodes: FlowNode[];
  connections: FlowConnection[];
  boundaries: FlowBoundary[];
}

type RepositoryView = GroupView["repositories"][number];
type RepositoryIndex = {
  nodes: Map<string, CodeNode>;
  files: Map<string, CodeNode[]>;
  callsAt: Map<string, Set<string>>;
  outgoing: Map<string, Set<string>>;
  incoming: Map<string, Set<string>>;
};
type SearchResult = { nodes: string[]; reason?: BoundaryReason };

const maxHops = 32;
const maxScannedCalls = 8192;
const key = (...parts: (string | number)[]) => JSON.stringify(parts);
const endpoint = (value: FlowNode): FlowEndpoint => ({ repository: value.repository, node: value.node.id });
const nodeKey = (value: FlowNode) => key(value.repository, value.node.id);
const repositoryName = (path: string) => path.split(/[/\\]/).filter(Boolean).at(-1) ?? path;

function include(map: Map<string, Set<string>>, from: string, to: string): void {
  const values = map.get(from);
  if (values) values.add(to);
  else map.set(from, new Set([to]));
}

function indexGraph(graph: Graph): RepositoryIndex {
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const files = new Map<string, CodeNode[]>();
  for (const node of graph.nodes) {
    const file = files.get(node.path);
    if (file) file.push(node);
    else files.set(node.path, [node]);
  }
  const callsAt = new Map<string, Set<string>>();
  const outgoing = new Map<string, Set<string>>();
  const incoming = new Map<string, Set<string>>();
  for (const call of graph.relations) {
    if (call.kind !== "calls" || !nodes.has(call.from) || !nodes.has(call.to)) continue;
    include(outgoing, call.from, call.to);
    include(incoming, call.to, call.from);
    include(callsAt, key(call.path, call.line), call.from);
  }
  return { nodes, files, callsAt, outgoing, incoming };
}

function localRoute(graph: RepositoryIndex, start: string, end: string): SearchResult {
  const nodes = [start];
  const used = new Set(nodes);
  let scanned = 0;
  for (let current = start; current !== end; current = nodes.at(-1)!) {
    if (nodes.length > maxHops) return { nodes, reason: "search-limit" };
    const candidates = [...(graph.outgoing.get(current) ?? [])].filter(node => !used.has(node));
    if (!candidates.length) return { nodes, reason: "call-unresolved" };
    const eligible = new Set(candidates);
    const viable = [];
    const reachable = new Set([end]);
    const pending = [end];
    for (let i = 0; i < pending.length; i++) {
      const node = pending[i];
      if (eligible.has(node)) viable.push(node);
      if (viable.length > 1) return { nodes, reason: "call-ambiguous" };
      if (viable.length === eligible.size) break;
      for (const parent of graph.incoming.get(node) ?? []) {
        if (++scanned > maxScannedCalls) return { nodes, reason: "search-limit" };
        if (used.has(parent) || reachable.has(parent)) continue;
        reachable.add(parent);
        pending.push(parent);
      }
    }
    if (!viable.length) return { nodes, reason: "call-unresolved" };
    nodes.push(viable[0]);
    used.add(viable[0]);
  }
  return { nodes };
}

function matchingRepositories(view: GroupView, identity: string): RepositoryView[] {
  const exact = view.repositories.find(entry => entry.repository.id === identity);
  return exact ? [exact] : view.repositories.filter(
    entry => repositoryName(entry.repository.path) === identity || entry.repository.path === identity);
}

export function resolveFlowGraph(view: GroupView, delivery: ChatFlowDelivery): ResolvedFlowGraph {
  const { result, publications } = delivery;
  const nodes = new Map<string, FlowNode>();
  const connections = new Map<string, FlowConnection>();
  const boundaries: FlowBoundary[] = [];
  const indexes = new Map<string, RepositoryIndex>();
  const verifiedRequests = new Map<number, { from: FlowNode; to: FlowNode; http: NonNullable<FlowConnection["http"]> }>();

  function index(id: string, graph: Graph): RepositoryIndex {
    let indexed = indexes.get(id);
    if (!indexed) {
      indexed = indexGraph(graph);
      indexes.set(id, indexed);
    }
    return indexed;
  }

  function resolve(location: FlowLocation): FlowNode | BoundaryReason {
    const matches = matchingRepositories(view, location.repository);
    if (!matches.length) return "repository-missing";
    if (matches.length !== 1) return "repository-ambiguous";
    const entry = matches[0];
    if (!entry.graph || !entry.publication) return "map-unavailable";
    const graph = index(entry.repository.id, entry.graph);
    let candidates = graph.files.get(location.path) ?? [];
    if (location.symbol !== undefined) {
      const symbol = location.symbol;
      const exact = candidates.filter(node => node.label === symbol);
      candidates = exact.length ? exact : candidates.filter(
        node => node.kind === "function" && node.label.split("(")[0] === symbol);
    }
    if (location.line !== undefined) {
      const callers = graph.callsAt.get(key(location.path, location.line));
      const anchors = new Map<string, CodeNode>();
      const operation = location.path.endsWith(".swift")
        ? location.symbol?.replace(/^Foundation\.(?=URLSession\.shared\.)/, "") : location.symbol;
      for (const fact of entry.graph.http ?? []) {
        if (fact.file !== location.path || fact.line !== location.line || !fact.anchor) continue;
        const node = graph.nodes.get(fact.anchor.node);
        if (node?.path === location.path &&
            (!location.symbol || candidates.includes(node) || operation === fact.anchor.operation)) {
          anchors.set(node.id, node);
        }
      }
      for (const node of candidates) {
        if (node.line === location.line || callers?.has(node.id)) anchors.set(node.id, node);
      }
      candidates = [...anchors.values()];
      if (!location.symbol && candidates.some(node => node.kind !== "file")) {
        candidates = candidates.filter(node => node.kind !== "file");
      }
    } else if (!location.symbol) candidates = candidates.filter(node => node.kind === "file");

    const changed = publications[entry.repository.id] !== entry.publication;
    if (changed && (!location.symbol || location.line === undefined || !candidates.length)) return "publication-changed";
    if (!candidates.length) return "location-missing";
    if (candidates.length !== 1) return "location-ambiguous";
    return { repository: entry.repository.id, publication: entry.publication, node: candidates[0] };
  }

  function connect(from: FlowNode, to: FlowNode, kind: FlowConnection["kind"], label?: string, http?: FlowConnection["http"]): void {
    const id = key(kind, nodeKey(from), nodeKey(to), http?.method ?? "", http?.path ?? "");
    const existing = connections.get(id);
    if (existing) {
      if (label && !existing.labels?.includes(label)) (existing.labels ??= []).push(label);
      return;
    }
    connections.set(id, { kind, from: endpoint(from), to: endpoint(to), ...(label ? { labels: [label] } : {}), ...(http ? { http } : {}) });
  }

  function appendCalls(from: FlowNode, route: SearchResult, label?: string): void {
    let previous = from;
    const indexed = indexes.get(from.repository)!;
    for (const [i, id] of route.nodes.slice(1).entries()) {
      const next = { ...from, node: indexed.nodes.get(id)! };
      nodes.set(nodeKey(next), next);
      connect(previous, next, "call", i === 0 ? label : undefined);
      previous = next;
    }
  }

  function httpFacts(location: FlowLocation, owner: FlowNode, kind: HttpFact["kind"]): HttpFact[] {
    if (location.line === undefined || location.path !== owner.node.path) return [];
    const candidates = matchingRepositories(view, location.repository);
    const entry = candidates.length === 1 ? candidates[0] : undefined;
    if (entry?.repository.id !== owner.repository) return [];
    return entry.graph?.http?.filter(fact =>
      fact.kind === kind && fact.file === location.path && fact.line === location.line &&
      (owner.node.kind === "file" || fact.anchor?.node === owner.node.id)) ?? [];
  }

  function verifyRequest(part: Extract<FlowSegment, { kind: "request" }>, from: FlowNode, to: FlowNode):
    NonNullable<FlowConnection["http"]> | BoundaryReason {
    if (from.repository === to.repository) return "http-unresolved";
    const request = part.request ?? part.from;
    const route = part.route ?? part.to;
    const requests = httpFacts(request, from, "request");
    const routes = httpFacts(route, to, "route");
    const matches = view.connections.filter(connection =>
      connection.from === from.repository && connection.to === to.repository &&
      requests.some(fact => fact.method === connection.method && fact.path === connection.path) &&
      routes.some(fact => fact.method === connection.method && fact.path === connection.path));
    if (matches.length > 1 || matches.some(connection => connection.ambiguous)) return "http-ambiguous";
    const match = matches[0];
    if (!match) return "http-unresolved";
    return { method: match.method, path: match.path, request, route };
  }

  const detail = { requestId: result.requestId, title: result.title };
  const start = resolve(result.start);
  if (typeof start === "string") {
    return { ...detail, nodes: [], connections: [], boundaries: [{ reason: start, from: result.start }] };
  }
  nodes.set(nodeKey(start), start);

  const fallback: FlowSegment[] = result.end ? [{ kind: "call", from: result.start, to: result.end }] : [];
  for (const [segment, part] of (result.segments ?? fallback).entries()) {
    const boundary = { segment, from: part.from, to: part.to };
    const from = resolve(part.from);
    if (typeof from === "string" || !nodes.has(nodeKey(from))) {
      boundaries.push({ ...boundary, reason: typeof from === "string" ? from : "disconnected" });
      continue;
    }
    const to = resolve(part.to);
    if (typeof to === "string") {
      boundaries.push({ ...boundary, reason: to });
      continue;
    }

    if (part.kind === "call") {
      if (from.repository !== to.repository) {
        boundaries.push({ ...boundary, reason: "call-unresolved" });
        continue;
      }
      const indexed = indexes.get(from.repository)!;
      if (from.node.id === to.node.id) {
        if (indexed.outgoing.get(from.node.id)?.has(to.node.id)) connect(from, to, "call", part.label);
        else boundaries.push({ ...boundary, reason: "call-unresolved" });
        continue;
      }
      const route = localRoute(indexed, from.node.id, to.node.id);
      appendCalls(from, route, part.label);
      if (route.reason) boundaries.push({ ...boundary, reason: route.reason });
    } else if (part.kind === "request") {
      const http = verifyRequest(part, from, to);
      if (typeof http === "string") boundaries.push({ ...boundary, reason: http });
      else {
        nodes.set(nodeKey(to), to);
        connect(from, to, "request", part.label, http);
        verifiedRequests.set(segment, { from, to, http });
      }
    } else {
      const request = verifiedRequests.get(part.requestSegment);
      if (!request || nodeKey(request.to) !== nodeKey(from) || request.from.repository !== to.repository) {
        boundaries.push({ ...boundary, reason: "response-unresolved" });
        continue;
      }
      const route = localRoute(indexes.get(to.repository)!, request.from.node.id, to.node.id);
      if (route.reason) {
        boundaries.push({ ...boundary, reason: "response-unresolved" });
        continue;
      }
      appendCalls(request.from, route);
      connect(from, to, "response", part.label, request.http);
    }
  }
  return { ...detail, nodes: [...nodes.values()], connections: [...connections.values()], boundaries };
}
