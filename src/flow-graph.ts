import type { FlowDelivery, FlowLocation, FlowOverview, FlowSegment } from "./flow-input.js";
import type { CodeNode, Graph, GroupView, HttpFact } from "./graph.js";

export interface FlowNode {
  repository: string;
  publication: string;
  node: CodeNode;
  label?: string;
}

interface FlowEndpoint {
  repository: string;
  node: string;
}

export interface FlowConnection {
  kind: "call" | "callback" | "request" | "response";
  from: FlowEndpoint;
  to: FlowEndpoint;
  labels?: string[];
  focus?: boolean;
  http?: { method: string; path: string; request: FlowLocation; route: FlowLocation };
}

type BoundaryReason = "repository-missing" | "repository-ambiguous" | "map-unavailable" |
  "location-missing" | "location-ambiguous" | "publication-changed" | "disconnected" |
  "call-unresolved" | "call-ambiguous" | "search-limit" | "http-unresolved" | "http-ambiguous" | "response-unresolved" |
  "overview-unresolved";

export interface FlowBoundary {
  reason: BoundaryReason;
  segment?: number;
  from?: FlowLocation;
  to?: FlowLocation;
}

export interface ResolvedFlowGraph {
  requestId: string;
  overviewRequestId?: string;
  title: string;
  layout?: "hierarchy";
  nodes: FlowNode[];
  connections: FlowConnection[];
  boundaries: FlowBoundary[];
  presentation?: { nodes: FlowNode[]; connections: FlowConnection[]; summarized: boolean };
}

export function flowIncludesFile(flow: ResolvedFlowGraph, repository: string, path: string): boolean {
  return flow.nodes.some(item => item.repository === repository && item.node.path === path &&
    (item.node.kind === "file" || item.node.kind === "function"));
}

type RepositoryView = GroupView["repositories"][number];
type RepositoryIndex = {
  nodes: Map<string, CodeNode>;
  files: Map<string, CodeNode[]>;
  callsAt: Map<string, Set<string>>;
  outgoing: Map<string, Set<string>>;
  incoming: Map<string, Set<string>>;
  callbacks: Map<string, Set<string>>;
};
type SearchResult = { nodes: string[]; reason?: BoundaryReason };

const maxHops = 32;
const maxScannedCalls = 8192;
const key = (...parts: (string | number)[]) => JSON.stringify(parts);
const endpoint = (value: FlowNode): FlowEndpoint => ({ repository: value.repository, node: value.node.id });
const nodeKey = (value: FlowNode) => key(value.repository, value.node.id);
const endpointKey = ({ repository, node }: FlowEndpoint) => key(repository, node);
const linkKey = ({ from, to }: FlowConnection) => key(endpointKey(from), endpointKey(to));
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
  const callbacks = new Map<string, Set<string>>();
  for (const call of graph.relations) {
    if (!nodes.has(call.from) || !nodes.has(call.to)) continue;
    if (call.kind === "callback") {
      include(callbacks, call.from, call.to);
      continue;
    }
    if (call.kind !== "calls") continue;
    include(outgoing, call.from, call.to);
    include(incoming, call.to, call.from);
    include(callsAt, key(call.path, call.line), call.from);
  }
  return { nodes, files, callsAt, outgoing, incoming, callbacks };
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

function describeFlow(
  start: FlowNode, nodes: Map<string, FlowNode>, verified: Map<number, FlowConnection>,
  overview: FlowOverview | undefined, resolve: (location: FlowLocation) => FlowNode | BoundaryReason,
  boundaries: FlowBoundary[],
): NonNullable<ResolvedFlowGraph["presentation"]> {
  if (!overview) {
    const endpoints = new Set([nodeKey(start)]);
    const connections = new Map<string, FlowConnection>();
    for (const link of verified.values()) {
      endpoints.add(endpointKey(link.from));
      endpoints.add(endpointKey(link.to));
      const id = key(link.kind, linkKey(link), link.http?.method ?? "", link.http?.path ?? "");
      const existing = connections.get(id);
      if (!existing) connections.set(id, link);
      else if (link.labels) existing.labels = [...new Set([...(existing.labels ?? []), ...link.labels])];
    }
    return { nodes: [...endpoints].map(id => nodes.get(id)!), connections: [...connections.values()], summarized: false };
  }
  const steps = new Map<string, FlowNode>();
  for (const { location, label } of overview.steps) {
    const found = resolve(location);
    if (typeof found !== "string" && nodes.has(nodeKey(found))) steps.set(nodeKey(found), { ...found, label });
  }
  const connections = new Map<string, FlowConnection>();
  let missingLink = false;
  for (const { segments, label, focus } of overview.links) {
    const path = segments.map(number => verified.get(number));
    const first = path[0], last = path.at(-1);
    if (!first || !last || !steps.has(endpointKey(first.from)) || !steps.has(endpointKey(last.to)) ||
        path.some((edge, index) => !edge || (index > 0 &&
          endpointKey(path[index - 1]!.to) !== endpointKey(edge.from)))) {
      missingLink = true;
      continue;
    }
    const callback = path.some(edge => edge?.kind === "callback");
    const transportDetail = label && path.some(edge => edge?.http &&
      (label.includes(`${edge.http.method} ${edge.http.path}`) || /\b(?:HTTP|[1-5]\d{2})\b/i.test(label)));
    const caption = (transportDetail ? undefined : label) ?? (callback ? "콜백 실행 시" : undefined);
    const edge: FlowConnection = { kind: callback ? "callback" : "call", from: first.from, to: last.to,
      ...(caption ? { labels: [caption] } : {}), ...(focus ? { focus: true } : {}) };
    const id = linkKey(edge);
    const duplicate = connections.get(id);
    if (duplicate) {
      if (edge.labels) duplicate.labels = [...new Set([...(duplicate.labels ?? []), ...edge.labels])];
      if (focus) duplicate.focus = true;
    } else connections.set(id, edge);
  }
  const endpoints = new Set([...connections.values()].flatMap(link => [endpointKey(link.from), endpointKey(link.to)]));
  const visible = [...steps.values()].filter(step => endpoints.has(nodeKey(step)) || nodeKey(step) === nodeKey(start));
  if (missingLink && !boundaries.length) boundaries.push({ reason: "overview-unresolved" });
  return { nodes: visible.length ? visible : [start], connections: [...connections.values()], summarized: true };
}

export function focusFlowOverview(base: ResolvedFlowGraph, followUp: ResolvedFlowGraph): ResolvedFlowGraph | undefined {
  if (!base.presentation?.summarized || !followUp.presentation?.summarized) return;
  const focus = new Set(followUp.presentation.connections.filter(link => link.focus).map(linkKey));
  const baseLinks = new Set(base.presentation.connections.map(linkKey));
  if (!focus.size || followUp.presentation.connections.some(link => !baseLinks.has(linkKey(link)))) return;
  const boundaries = new Map([...base.boundaries, ...followUp.boundaries].map(boundary =>
    [JSON.stringify([boundary.reason, boundary.from, boundary.to]), boundary]));
  return { ...base, requestId: followUp.requestId, overviewRequestId: base.requestId,
    boundaries: [...boundaries.values()],
    presentation: { ...base.presentation,
      connections: base.presentation.connections.map(({ focus: _baseFocus, ...link }) =>
        focus.has(linkKey(link)) ? { ...link, focus: true } : link),
    },
  };
}

export function resolveFlowGraph(view: GroupView, delivery: FlowDelivery): ResolvedFlowGraph {
  const { result, publications } = delivery;
  const nodes = new Map<string, FlowNode>();
  const connections = new Map<string, FlowConnection>();
  const boundaries: FlowBoundary[] = [];
  const indexes = new Map<string, RepositoryIndex>();
  const verifiedRequests = new Map<number, { from: FlowNode; to: FlowNode; http: NonNullable<FlowConnection["http"]> }>();
  const verified = new Map<number, FlowConnection>();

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

  function verify(index: number, from: FlowNode, to: FlowNode, kind: FlowConnection["kind"],
    label?: string, http?: FlowConnection["http"]): void {
    verified.set(index, { kind, from: endpoint(from), to: endpoint(to), ...(label ? { labels: [label] } : {}), ...(http ? { http } : {}) });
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

  const detail = { requestId: result.requestId, title: result.title, ...(result.layout ? { layout: result.layout } : {}) };
  const start = resolve(result.start);
  if (typeof start === "string") {
    return { ...detail, nodes: [], connections: [], boundaries: [{ reason: start, from: result.start }] };
  }
  nodes.set(nodeKey(start), start);
  if (result.layout === "hierarchy") {
    for (const location of result.references ?? []) {
      const reference = resolve(location);
      if (typeof reference === "string") boundaries.push({ reason: reference, to: location });
      else nodes.set(nodeKey(reference), reference);
    }
  }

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
      if (indexed.callbacks.get(from.node.id)?.has(to.node.id) && !indexed.outgoing.get(from.node.id)?.has(to.node.id)) {
        nodes.set(nodeKey(to), to);
        connect(from, to, "callback", part.label);
        verify(segment, from, to, "callback", part.label);
      } else if (from.node.id === to.node.id) {
        if (indexed.outgoing.get(from.node.id)?.has(to.node.id)) {
          connect(from, to, "call", part.label);
          verify(segment, from, to, "call", part.label);
        }
        else boundaries.push({ ...boundary, reason: "call-unresolved" });
      } else {
        const route = localRoute(indexed, from.node.id, to.node.id);
        appendCalls(from, route, part.label);
        if (route.reason) boundaries.push({ ...boundary, reason: route.reason });
        else verify(segment, from, to, "call", part.label);
      }
    } else if (part.kind === "request") {
      const http = verifyRequest(part, from, to);
      if (typeof http === "string") boundaries.push({ ...boundary, reason: http });
      else {
        nodes.set(nodeKey(to), to);
        connect(from, to, "request", part.label, http);
        verify(segment, from, to, "request", part.label, http);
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
      verify(segment, from, to, "response", part.label, request.http);
    }
  }
  const presentation = result.layout === "hierarchy" ? undefined : describeFlow(start, nodes, verified, result.overview, resolve, boundaries);
  return { ...detail, nodes: [...nodes.values()], connections: [...connections.values()], boundaries, presentation };
}
