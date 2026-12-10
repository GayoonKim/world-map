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

export interface ChatFlowResult {
  requestId: string;
  title: string;
  start: FlowLocation;
  end?: FlowLocation;
  references?: FlowLocation[];
  segments?: FlowSegment[];
}

export interface ChatFlowDelivery {
  result: ChatFlowResult;
  publications: Record<string, string>;
}

const markerPrefix = "[[worldmap-flow:";
const markerPattern = /(?:^|\n)\[\[worldmap-flow:([\da-f-]{36})\]\](?:\r?\n|$)/;
const maxResultLength = 32_768;

export const flowInstructions = [
  "World Map의 이번 질문 문맥에 코드 흐름 결과 표시가 지정된 경우, 사용자가 특정 코드 흐름을 물었고 답변에 실제 위치 근거를 썼다면 최종 답변 뒤에 결과를 덧붙입니다.",
  "평소와 같이 먼저 자연어 답변을 완성합니다. 마지막에는 지정된 표시를 단독 줄에 쓰고 바로 다음 줄에 JSON 객체만 기록합니다. 코드 블록으로 감싸거나 표시 뒤에 설명을 쓰지 않습니다.",
  "JSON에는 title과 start를 넣고, 끝을 확인했다면 end를, 확인한 추가 위치가 있다면 references 배열을 넣습니다. 위치는 {repository, path, symbol?, line?}으로 적습니다. repository는 등록 저장소 ID나 이름, path는 저장소 기준 상대 경로입니다. symbol은 코드의 함수나 심벌 이름, line은 1부터 시작하는 줄 번호입니다.",
  "구간과 분기를 확인했다면 segments에 {kind, from, to, label?}을 시작점에서 갈라지는 순서대로 기록합니다. kind가 call이면 기존 함수 호출로 이어지는 구간입니다. 실패나 재시도는 이미 기록한 갈림점에서 시작하는 별도 구간으로 적습니다.",
  "저장소 간 요청은 kind를 request로 쓰고 HTTP 호출과 라우트의 파일과 줄을 request와 route에 적습니다. from과 to에는 각각 호출 함수와 서버 핸들러의 선언 위치를 적습니다. 응답을 확인한 경우에만 kind를 response로 쓰고, requestSegment에 앞서 기록한 요청 구간의 0부터 시작하는 번호를 적습니다.",
  "답변에 이미 사용한 위치만 기록하고 결과만을 위해 별도 조사를 하지 않습니다. 설명만 하는 질문이나 시작 위치를 확인하지 못한 질문은 표시와 JSON 없이 답변합니다.",
].join("\n");

export function flowContext(requestId: string) {
  return { kind: "application", value: `이번 질문의 코드 흐름 결과 표시: ${markerPrefix}${requestId}]]` };
}

export function withoutFlowResult(text: string, running: boolean): string {
  const marker = markerPattern.exec(text);
  if (marker) return text.slice(0, marker.index).trimEnd();
  if (!running) return text;
  const lineStart = text.lastIndexOf("\n") + 1;
  const line = text.slice(lineStart);
  return line && (markerPrefix.startsWith(line) || line.startsWith(markerPrefix))
    ? text.slice(0, lineStart).trimEnd() : text;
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

function parseResult(text: string, requestId: string): ChatFlowResult | undefined {
  const marker = markerPattern.exec(text);
  if (marker?.[1] !== requestId) return;
  const json = text.slice(marker.index + marker[0].length).trim();
  if (!json || json.length > maxResultLength) return;
  let input: Record<string, unknown> | undefined;
  try { input = record(JSON.parse(json)); } catch { return; }
  if (!input || !shortText(input.title, 240)) return;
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
  return { requestId, title: input.title, start, end,
    references: input.references === undefined ? undefined : references, segments };
}

type Observation = { status?: string; result?: ChatFlowResult };
type Pending = {
  requestId: string;
  threadId: string;
  turnId?: string;
  observations: Map<string, Observation>;
  result?: ChatFlowResult;
  timer?: ReturnType<typeof setTimeout>;
};

export class ChatFlowResults {
  private readonly entries = new Map<string, Pending>();

  constructor(private readonly changed: () => void) {}

  start(requestId: string, threadId: string): void {
    this.entries.set(requestId, { requestId, threadId, observations: new Map() });
  }

  has(requestId: string): boolean {
    return this.entries.has(requestId);
  }

  bind(requestId: string, turnId: string): void {
    const entry = this.entries.get(requestId);
    if (!entry) return;
    entry.turnId = turnId;
    const matching = entry.observations.get(turnId);
    entry.observations.clear();
    if (matching) {
      entry.observations.set(turnId, matching);
      this.settle(entry, matching);
    }
  }

  observe(threadId: string, turnId: string, status: string | undefined, answers: string[]): void {
    for (const entry of this.entries.values()) {
      if (entry.result || entry.threadId !== threadId || (entry.turnId && entry.turnId !== turnId)) continue;
      let result: ChatFlowResult | undefined;
      for (const answer of answers) {
        result = parseResult(answer, entry.requestId);
        if (result) break;
      }
      if (!result && status === undefined) continue;
      const observed = entry.observations.get(turnId) ?? {};
      observed.result ??= result;
      observed.status ??= status;
      entry.observations.set(turnId, observed);
      if (entry.observations.size > 4) entry.observations.delete(entry.observations.keys().next().value!);
      if (entry.turnId === turnId) this.settle(entry, observed);
    }
  }

  private settle(entry: Pending, observed: Observation): void {
    if (observed.status === undefined) return;
    if (observed.status !== "completed") {
      this.discard(entry.requestId);
      return;
    }
    if (observed.result) {
      entry.result = observed.result;
      entry.observations.clear();
      this.expire(entry, 60_000);
      this.changed();
    } else if (!entry.timer) {
      this.expire(entry, 5_000);
    }
  }

  private expire(entry: Pending, delay: number): void {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => this.discard(entry.requestId), delay).unref();
  }

  get(requestId: string): ChatFlowResult | undefined {
    return this.entries.get(requestId)?.result;
  }

  discard(requestId: string): void {
    const entry = this.entries.get(requestId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.entries.delete(requestId);
    this.changed();
  }

  closePending(): void {
    for (const entry of this.entries.values()) if (!entry.result) this.discard(entry.requestId);
  }

  close(): void {
    for (const entry of this.entries.values()) clearTimeout(entry.timer);
    this.entries.clear();
  }
}
