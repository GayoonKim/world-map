export interface FlowLocation {
  repository: string;
  path: string;
  symbol?: string;
  line?: number;
}

export type FlowSegment = { from: FlowLocation; to: FlowLocation; label?: string } & (
  | { kind: "call" }
  | { kind: "request"; request?: FlowLocation; route?: FlowLocation }
  | { kind: "response"; requestSegment: number }
);

export interface FlowOverview {
  steps: { location: FlowLocation; label: string }[];
  links: { segments: number[]; label?: string; focus?: boolean }[];
  followUp?: boolean;
}

export interface FlowResult {
  requestId: string;
  title: string;
  start: FlowLocation;
  layout?: "hierarchy";
  end?: FlowLocation;
  references?: FlowLocation[];
  segments?: FlowSegment[];
  overview?: FlowOverview;
}

export interface FlowDelivery {
  result: FlowResult;
  publications: Record<string, string>;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const shortText = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length <= max && Boolean(value.trim()) && !/[\x00-\x1f\x7f]/.test(value);

function location(value: unknown): FlowLocation | undefined {
  const input = record(value);
  if (!input) return;
  const { repository, path, symbol, line } = input;
  if (!shortText(repository, 256) || !shortText(path, 1024) || /[\\:]/.test(path) ||
      path.split("/").some(part => part === "" || part === "." || part === "..")) return;
  if (symbol !== undefined && !shortText(symbol, 256)) return;
  if (line !== undefined && (typeof line !== "number" || !Number.isSafeInteger(line) || line < 1)) return;
  return { repository, path, symbol, line };
}

function segment(value: unknown, index: number): FlowSegment | undefined {
  const input = record(value);
  if (!input) return;
  const from = location(input.from);
  const to = location(input.to);
  const { kind, label } = input;
  if (!from || !to || (label !== undefined && !shortText(label, 120))) return;
  const endpoints = { from, to, label };
  if (kind === "call") return { ...endpoints, kind };
  if (kind === "request") {
    const request = location(input.request);
    const route = location(input.route);
    if ((input.request !== undefined && !request) || (input.route !== undefined && !route)) return;
    return { ...endpoints, kind, request, route };
  }
  const { requestSegment } = input;
  if (kind === "response" && typeof requestSegment === "number" &&
      Number.isSafeInteger(requestSegment) && requestSegment >= 0 && requestSegment < index) {
    return { ...endpoints, kind, requestSegment };
  }
}

function parseOverview(value: unknown, segmentCount: number): FlowOverview | undefined {
  const input = record(value);
  if (!input || !Array.isArray(input.steps) || !input.steps.length || input.steps.length > 48 ||
      !Array.isArray(input.links) || input.links.length > 48 ||
      (input.followUp !== undefined && typeof input.followUp !== "boolean")) return;
  const steps: FlowOverview["steps"] = [];
  for (const item of input.steps) {
    const step = record(item);
    const place = location(step?.location);
    if (!place || !shortText(step?.label, 80)) return;
    steps.push({ location: place, label: step.label });
  }
  const links: FlowOverview["links"] = [];
  for (const item of input.links) {
    const link = record(item);
    if (!link || !Array.isArray(link.segments) || !link.segments.length || link.segments.length > 48 ||
        !link.segments.every(index => Number.isSafeInteger(index) && index >= 0 && index < segmentCount) ||
        (link.label !== undefined && !shortText(link.label, 120)) ||
        (link.focus !== undefined && typeof link.focus !== "boolean")) return;
    links.push({ segments: link.segments, label: link.label, focus: link.focus });
  }
  return { steps, links, followUp: input.followUp };
}

export function parseFlowResult(value: unknown, requestId: string): FlowResult | undefined {
  const input = record(value);
  if (!input || !shortText(input.title, 240) ||
      (input.layout !== undefined && input.layout !== "hierarchy")) return;
  const start = location(input.start);
  const end = location(input.end);
  if (!start || (input.end !== undefined && !end)) return;
  const references: FlowLocation[] = [];
  if (input.references !== undefined) {
    if (!Array.isArray(input.references) || input.references.length > 48) return;
    for (const value of input.references) {
      const reference = location(value);
      if (!reference) return;
      references.push(reference);
    }
  }
  let segments: FlowSegment[] | undefined;
  if (input.segments !== undefined) {
    if (!Array.isArray(input.segments) || !input.segments.length || input.segments.length > 48) return;
    segments = [];
    for (const value of input.segments) {
      const item = segment(value, segments.length);
      if (!item) return;
      segments.push(item);
    }
  }
  const overview = parseOverview(input.overview, segments?.length ?? 0);
  return { requestId, title: input.title, start, end, ...(input.layout ? { layout: input.layout } : {}), ...(overview ? { overview } : {}),
    references: input.references === undefined ? undefined : references, segments };
}
