import assert from "node:assert/strict";
import { test } from "node:test";
import { focusFlowOverview, resolveFlowGraph } from "../dist/flow-graph.js";
import { matchHttp } from "../dist/group.js";

const capture = { requestId: "question", title: "사진 첨부와 전송" };
const code = (id, line, path = "photo.ts", label = id) => ({ id, kind: "function", label, line, path });
const call = (from, to, path = "photo.ts", line = 40) => ({ from, to, kind: "calls", path, line });
const at = (repository, node) => ({ repository, path: node.path, symbol: node.label, line: node.line });
function repository(id, nodes, relations = [], http = [], publication = id + "-v1", name = id) {
  return { repository: { id, path: "/projects/" + name, status: "ready" }, publication,
    graph: { nodes, relations, http, unresolvedCalls: 0, syntaxIssues: 0 } };
}
function run(repositories, result, publications = Object.fromEntries(
  repositories.map(entry => [entry.repository.id, entry.publication]))) {
  const connections = matchHttp(repositories.map(entry => ({ id: entry.repository.id, facts: entry.graph?.http ?? [] })));
  return resolveFlowGraph({ repositories, connections }, { result: { ...capture, ...result }, publications });
}
const pairs = result => result.connections.map(edge => [edge.from.node, edge.to.node, edge.kind]);

test("부분 그래프는 정상 및 실패 분기와 명시한 재시도 순환만 포함한다", () => {
  const [start, attach, send, ok, fail, retry, other] =
    ["start", "attach", "send", "ok", "fail", "retry", "other"].map((id, i) => code(id, i + 1));
  const app = repository("app", [start, attach, send, ok, fail, retry, other], [
    call("start", "attach"), call("attach", "send"), call("send", "ok"), call("send", "fail"),
    call("fail", "retry"), call("retry", "send"), call("start", "other"),
  ]);
  const section = (from, to, label) => ({ kind: "call", from: at("app", from), to: at("app", to), label });
  const result = run([app], { start: at("app", start), segments: [
    section(start, send), section(send, ok, "성공"), section(send, fail, "실패"), section(fail, retry),
    section(retry, send, "재전송"), section(retry, send, "업로드 재사용"),
  ] });
  assert.deepEqual(result.nodes.map(({ node }) => node.id), ["start", "attach", "send", "ok", "fail", "retry"]);
  assert.deepEqual(pairs(result), [
    ["start", "attach", "call"], ["attach", "send", "call"], ["send", "ok", "call"],
    ["send", "fail", "call"], ["fail", "retry", "call"], ["retry", "send", "call"],
  ]);
  assert.deepEqual(result.connections.at(-1).labels, ["재전송", "업로드 재사용"]);
  assert.deepEqual(result.boundaries, []);
  const retryOnly = run([app], { start: at("app", fail), segments: [section(fail, retry), section(retry, send)] });
  assert.deepEqual(retryOnly.nodes.map(({ node }) => node.id), ["fail", "retry", "send"]);
});

test("직접 재귀 호출이 확인될 때만 같은 함수로 돌아오는 재시도를 연결한다", () => {
  const send = code("send", 1);
  const from = at("app", send);
  const result = { start: from, segments: [{ kind: "call", from, to: from, label: "재전송" }] };
  const recursive = run([repository("app", [send], [call(send.id, send.id)])], result);
  assert.deepEqual(pairs(recursive), [["send", "send", "call"]]);
  assert.deepEqual(recursive.connections[0].labels, ["재전송"]);
  assert.deepEqual(recursive.boundaries, []);
  const missing = run([repository("app", [send])], result);
  assert.deepEqual(pairs(missing), []);
  assert.equal(missing.boundaries[0].reason, "call-unresolved");
});

test("질문별 지도는 검증한 경로를 대표 단계로 묶고 재시도만 강조한다", () => {
  const [start, helper, send, ok, fail, retry] =
    ["start", "helper", "send", "ok", "fail", "retry"].map((id, index) => code(id, index + 1));
  const app = repository("app", [start, helper, send, ok, fail, retry], [
    call("start", "helper"), call("helper", "send"), call("send", "ok"), call("send", "fail"),
    { ...call("fail", "retry"), kind: "callback" }, call("retry", "send"),
  ]);
  const segment = (from, to) => ({ kind: "call", from: at("app", from), to: at("app", to) });
  const step = (node, label) => ({ location: at("app", node), label });
  const steps = [step(start, "사진 첨부"), step(send, "메시지 전송"), step(ok, "성공"), step(fail, "실패"), step(retry, "재전송")];
  const previous = run([app], {
    start: at("app", start),
    segments: [segment(start, helper), segment(helper, send), segment(send, ok), segment(send, fail),
      segment(fail, retry), segment(retry, send)],
    overview: { steps, links: [
      { segments: [0, 1] }, { segments: [2] }, { segments: [3] }, { segments: [4], label: "재전송 선택 시" },
      { segments: [5], label: "기존 사진 재사용" }, { segments: [2, 5], label: "이어지지 않는 구간" },
    ] },
  });
  assert.deepEqual(previous.presentation.nodes.map(node => node.label), steps.map(item => item.label));
  assert.deepEqual(pairs(previous.presentation), [
    ["start", "send", "call"], ["send", "ok", "call"], ["send", "fail", "call"],
    ["fail", "retry", "callback"], ["retry", "send", "call"],
  ]);
  assert.equal(previous.nodes.some(({ node }) => node.id === "helper"), true);
  const followUp = run([app], { requestId: "follow-up", start: at("app", fail),
    segments: [segment(fail, retry), segment(retry, send)],
    overview: { followUp: true, steps: steps.filter(item => ["fail", "retry", "send"].includes(item.location.symbol)),
      links: [{ segments: [0], focus: true }, { segments: [1], focus: true }] },
  });
  const focused = focusFlowOverview(previous, followUp);
  assert.equal(focused.requestId, "follow-up");
  assert.equal(focused.overviewRequestId, previous.requestId);
  assert.deepEqual(focused.boundaries.map(({ reason }) => reason), ["overview-unresolved"]);
  assert.deepEqual(focused.presentation.nodes, previous.presentation.nodes);
  assert.deepEqual(focused.presentation.connections.filter(edge => edge.focus).map(edge => edge.labels), [
    ["재전송 선택 시"], ["기존 사진 재사용"],
  ]);
  const unavailable = { reason: "location-missing", to: { ...at("app", send), symbol: "missing" } };
  assert.ok(focusFlowOverview(previous, { ...followUp, boundaries: [unavailable] }).boundaries.includes(unavailable));
  const simple = run([app], { start: at("app", start), segments: [segment(start, send)],
    overview: { steps: [steps[0], steps[1]], links: [{ segments: [0] }] } });
  assert.deepEqual(simple.presentation.nodes.map(node => node.label), ["사진 첨부", "메시지 전송"]);
  assert.deepEqual(pairs(simple.presentation), [["start", "send", "call"]]);
});

test("공유 함수에 이르는 경로가 여러 개면 공통 호출만 유지하고 확인된 중간점으로 좁힌다", () => {
  const [start, choice, direct, helper, end] = ["start", "choice", "direct", "helper", "end"].map((id, i) => code(id, i + 1));
  const app = repository("app", [start, choice, direct, helper, end], [
    call("start", "choice"), call("choice", "end"), call("choice", "direct"), call("direct", "helper"), call("helper", "end"),
  ]);
  const result = run([app], { start: at("app", start), end: at("app", end) });
  assert.deepEqual(pairs(result), [["start", "choice", "call"]]);
  assert.deepEqual(result.boundaries.map(({ reason }) => reason), ["call-ambiguous"]);
  const narrowed = run([app], { start: at("app", start), segments: [
    { kind: "call", from: at("app", start), to: at("app", direct) },
    { kind: "call", from: at("app", direct), to: at("app", end) },
  ] });
  assert.deepEqual(pairs(narrowed), [
    ["start", "choice", "call"], ["choice", "direct", "call"], ["direct", "helper", "call"], ["helper", "end", "call"],
  ]);
  assert.deepEqual(narrowed.boundaries, []);
});

test("동명 심벌과 저장소를 구분하고 질의의 시작점과 무관한 구간은 추가하지 않는다", () => {
  const first = code("first", 1, "src/photo.swift", "send()");
  const second = code("second", 19, "src/photo.swift", "send()");
  const unrelated = code("unrelated", 1, "other.swift", "send()");
  const app = repository("app", [first, second, unrelated], [call("second", "unrelated", "src/photo.swift", 21)], [], "a1", "photos");
  const duplicate = repository("other-app", [first], [], [], "a2", "photos");
  const ambiguous = run([app, duplicate], { start: at("photos", first) });
  assert.deepEqual(ambiguous.boundaries.map(({ reason }) => reason), ["repository-ambiguous"]);
  const sameName = run([app, duplicate], { start: { repository: "app", path: first.path, symbol: "send" } });
  assert.deepEqual(sameName.boundaries.map(({ reason }) => reason), ["location-ambiguous"]);
  const isolated = run([app, duplicate], { start: at("app", first), segments: [
    { kind: "call", from: at("app", second), to: at("app", unrelated) },
  ] });
  assert.deepEqual(isolated.nodes.map(({ repository, node }) => [repository, node.id]), [["app", "first"]]);
  assert.deepEqual(isolated.boundaries.map(({ reason }) => reason), ["disconnected"]);
});

function transport() {
  const [start, request, response, handler] = [
    code("start", 1), code("network", 8), code("response", 15), code("network", 2, "routes.ts", "receivePhoto"),
  ];
  const http = { method: "POST", path: "/images" };
  const app = repository("app", [start, request, response], [call("start", "network"), call("network", "response")],
    [{ kind: "request", ...http, file: request.path, line: 10, anchor: { node: request.id, operation: "fetch" } }]);
  const backend = repository("backend", [handler], [],
    [{ kind: "route", ...http, file: handler.path, line: 6, anchor: { node: handler.id, operation: "app.post" } }]);
  return { app, backend, handler, segments: [
    { kind: "call", from: at("app", start), to: at("app", request) },
    { kind: "request", from: at("app", request), to: at("backend", handler),
      request: { ...at("app", request), line: 10 }, route: { ...at("backend", handler), line: 6 } },
    { kind: "response", from: at("backend", handler), to: at("app", response), requestSegment: 1 },
  ], start: at("app", start) };
}

test("HTTP 요청과 응답은 양쪽 코드 위치 및 연결 근거가 맞을 때 연결된다", () => {
  const { app, backend, start, segments } = transport();
  const result = run([app, backend], { start, segments });
  assert.deepEqual(result.nodes.map(({ repository, node }) => [repository, node.id]), [
    ["app", "start"], ["app", "network"], ["backend", "network"], ["app", "response"],
  ]);
  const [send, receive] = result.connections.filter(edge => edge.kind !== "call");
  assert.deepEqual([send.kind, send.from.repository, send.to.repository], ["request", "app", "backend"]);
  assert.deepEqual([receive.kind, receive.from.repository, receive.to.repository], ["response", "backend", "app"]);
  assert.deepEqual([send.http.method, send.http.path, send.http.request.line, send.http.route.line], ["POST", "/images", 10, 6]);
  assert.deepEqual(result.boundaries, []);
  const summary = run([app, backend], { start, segments, overview: {
    steps: [{ location: start, label: "사진 첨부" }, { location: segments[1].to, label: "서버 처리" },
      { location: segments[2].to, label: "전송 실패" }],
    links: [{ segments: [0, 1], label: "POST /images" }, { segments: [2], label: "503 반환" }],
  } });
  assert.deepEqual(summary.presentation.connections.map(edge => edge.labels), [undefined, undefined]);
  assert.equal(summary.connections.filter(edge => edge.http).length, 2);
  const unrelated = run([app, backend], { start, segments: [segments[0], segments[1], { ...segments[2], requestSegment: 0 }] });
  assert.ok(unrelated.connections.some(edge => edge.kind === "request"));
  assert.equal(unrelated.connections.some(edge => edge.kind === "response"), false);
  assert.equal(unrelated.boundaries.at(-1).reason, "response-unresolved");
});

test("같은 라우트의 서버 충돌과 미등록 서버에서는 확인된 앱 구간을 유지한다", () => {
  const { app, backend, handler, start, segments } = transport();
  const duplicate = repository("another", [handler], [], backend.graph.http);
  const ambiguous = run([app, backend, duplicate], { start, segments });
  assert.deepEqual(pairs(ambiguous), [["start", "network", "call"]]);
  assert.ok(ambiguous.boundaries.some(({ reason }) => reason === "http-ambiguous"));
  const missing = run([app], { start, segments });
  assert.deepEqual(pairs(missing), [["start", "network", "call"]]);
  assert.ok(missing.boundaries.some(({ reason }) => reason === "repository-missing"));
  const invalid = run([app, backend], { start, segments: [
    segments[0], { ...segments[1], route: { ...segments[1].route, line: 999 } }, segments[2],
  ] });
  assert.deepEqual(pairs(invalid), [["start", "network", "call"]]);
  assert.equal(invalid.boundaries[0].reason, "http-unresolved");
});

test("HTTP 근거의 소속 함수가 확인되지 않으면 같은 파일의 함수에 연결하지 않는다", () => {
  for (const missing of ["request", "route"]) {
    const { app, backend, start, segments } = transport();
    const entry = missing === "request" ? app : backend;
    delete entry.graph.http[0].anchor;
    const result = run([app, backend], { start, segments });
    assert.deepEqual(pairs(result), [["start", "network", "call"]]);
    assert.equal(result.boundaries[0].reason, "http-unresolved");
  }
});

test("공개본이 바뀌면 현재 코드 위치와 호출 관계를 함께 확인한다", () => {
  const first = code("first", 1);
  const second = code("second", 4);
  const next = repository("app", [first, second], [call("first", "second")], [], "new");
  const result = { start: at("app", first), end: at("app", second) };
  const shown = run([next], result, { app: "old" });
  assert.deepEqual(shown.nodes.map(({ publication }) => publication), ["new", "new"]);
  const weak = run([next], { ...result, end: { ...result.end, line: undefined } }, { app: "old" });
  assert.deepEqual(weak.nodes.map(({ node }) => node.id), ["first"]);
  assert.equal(weak.boundaries[0].reason, "publication-changed");
  const disconnected = repository("app", [first, second], [], [], "new");
  const changed = run([disconnected], result, { app: "old" });
  assert.equal(changed.connections.length, 0);
  assert.equal(changed.boundaries[0].reason, "call-unresolved");
});

test("호출 탐색 한도를 넘으면 이미 확인한 구간까지만 유지한다", () => {
  const nodes = Array.from({ length: 50 }, (_, index) => code(String(index), index + 1));
  const app = repository("app", nodes, nodes.slice(1).map((node, i) => call(nodes[i].id, node.id)));
  const result = run([app], { start: at("app", nodes[0]), end: at("app", nodes.at(-1)) });
  assert.equal(result.connections.length, 32);
  assert.equal(result.nodes.length, 33);
  assert.equal(result.boundaries[0].reason, "search-limit");
});

test("실제 HTTP 호출 줄과 라우트 줄을 현재 그래프의 호출 함수 및 등록 핸들러에 대응한다", () => {
  const { app, backend, start, segments } = transport();
  const request = { ...segments[1].request, symbol: "fetch" };
  const route = { ...segments[1].route, symbol: "app.post" };
  const result = run([app, backend], { start, segments: [
    segments[0], { ...segments[1], from: request, to: route, request, route }, segments[2],
  ] }, { app: "older", backend: "older" });
  assert.deepEqual(result.boundaries, []);
  assert.equal(result.connections.find(edge => edge.kind === "request").to.repository, "backend");
  assert.ok(result.connections.some(edge => edge.kind === "response"));
});

test("Foundation을 명시한 Swift HTTP 호출 위치를 소속 함수에 대응한다", () => {
  const { backend, handler, segments } = transport();
  const request = code("send", 4, "PhotoSender.swift", "send(_:)");
  const app = repository("app", [request], [], [
    { kind: "request", method: "POST", path: "/images", file: request.path, line: 8,
      anchor: { node: request.id, operation: "URLSession.shared.upload" } },
  ]);
  const start = at("app", request);
  const callSite = { ...start, symbol: "Foundation.URLSession.shared.upload", line: 8 };
  const result = run([app, backend], { start, segments: [
    { ...segments[1], from: callSite, to: at("backend", handler), request: callSite },
  ] }, { app: "older", backend: "older" });
  assert.deepEqual(pairs(result), [["send", "network", "request"]]);
  assert.deepEqual(result.boundaries, []);
});
