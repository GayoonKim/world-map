import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { mergedPull, mergedPullBatch, PullQueryError } from "../dist/remote-sync.js";

const first = { ref: { repository: "worldmap/photos", number: 17 }, branch: "main" };
const second = { ref: { repository: "worldmap/backend", number: 17 }, branch: "main" };
const confirmed = target => ({
  ...target.ref,
  base: target.branch, head: "a".repeat(40), merge: "b".repeat(40),
});
const response = target => ({
  number: target.ref.number, url: "https://github.com/" + target.ref.repository + "/pull/" + target.ref.number,
  state: "MERGED", mergedAt: "2026-12-01T00:00:00Z", baseRefName: target.branch,
  headRefOid: "a".repeat(40), mergeCommit: { oid: "b".repeat(40) }, reviewDecision: "APPROVED",
});

async function fixture(t, setup) {
  const root = await mkdtemp(join(tmpdir(), "wm-pull-read-"));
  const executable = join(root, "gh");
  const calls = join(root, "calls");
  const old = process.env.PATH;
  t.after(async () => {
    process.env.PATH = old;
    await rm(root, { recursive: true, force: true });
  });
  process.env.PATH = root + ":" + old;
  await writeFile(join(root, "response.json"), JSON.stringify(setup));
  await writeFile(executable, "#!" + process.execPath + "\n" + [
    'const { appendFileSync, readFileSync } = require("node:fs");',
    'const { join } = require("node:path");',
    'const setup = JSON.parse(readFileSync(join(__dirname, "response.json"), "utf8"));',
    'const args = process.argv.slice(2);',
    'appendFileSync(join(__dirname, "calls"), JSON.stringify(args) + "\\n");',
    'if (args[0] === "pr") { console.log(JSON.stringify(setup.single)); process.exit(0); }',
    'const graph = args.includes("graphql");',
    'const payload = graph ? setup.graph : setup.branch;',
    'if (args.includes("--include")) {',
    '  process.stdout.write("HTTP/2 " + (graph ? (setup.status ?? 200) : 200) + "\\r\\n" +',
    '    Object.entries(graph ? (setup.headers ?? {}) : (setup.branchHeaders ?? {})).map(([k,v]) => k + ": " + v + "\\r\\n").join("") + "\\r\\n");',
    '}',
    'console.log(JSON.stringify(payload));',
    'if (graph && setup.exit) process.exitCode = setup.exit;',
  ].join("\n"));
  await chmod(executable, 0o700);
  return { root, calls: async () => (await readFile(calls, "utf8")).trim().split("\n").map(JSON.parse) };
}
function captureLimit() {
  const pauses = [];
  const quotas = [];
  return { pauses, quotas, control: { blocked: () => pauses.length > 0, pause: timestamp => pauses.push(timestamp),
    observeGraphqlQuota: quota => quotas.push(quota) } };
}
const results = async (root, refs, control) => Promise.allSettled(await mergedPullBatch(root, refs, control));

test("개별·묶음 조회는 저장소와 브랜치 및 같은 번호의 PR을 각각 대조한다", async t => {
  const otherBranch = { ...second, branch: "release" };
  const { root, calls } = await fixture(t, { single: response(first),
    graph: { data: { r0: { p0: response(first) }, r1: { p1: response(second) } } } });
  const { control } = captureLimit();
  assert.deepEqual(await mergedPull(root, first.ref, first.branch), confirmed(first));
  const [valid, wrong] = await results(root, [first, otherBranch], control);
  assert.deepEqual(valid.value, confirmed(first));
  assert.equal(wrong.status, "rejected");
  assert.match(wrong.reason.message, /목표 브랜치/);
  const graph = (await calls()).find(args => args.includes("graphql")).at(-1);
  assert.match(graph, /r0:repository\(owner:"worldmap",name:"photos"\)\{p0:pullRequest\(number:17\)/);
  assert.match(graph, /r1:repository\(owner:"worldmap",name:"backend"\)\{p1:pullRequest\(number:17\)/);
});

test("CLI 종료 값 1과 오류 경로가 있어도 정상 응답은 병합 확인에 쓴다", async t => {
  const { root } = await fixture(t, { exit: 1, graph: {
    data: { r0: { p0: response(first) }, r1: { p1: null } },
    errors: [{ path: ["r1", "p1"], message: "Repository access denied" }],
  } });
  const { control } = captureLimit();
  const [valid, failed] = await results(root, [first, second], control);
  assert.deepEqual(valid.value, confirmed(first));
  assert.equal(failed.reason.kind, "unavailable");
});

test("리뷰 결정이 비어 있으면 개별 조회와 묶음 모두 같은 보호 브랜치 규칙을 적용한다", async t => {
  const another = { ref: { repository: first.ref.repository, number: 42 }, branch: "main" };
  const firstPull = { ...response(first), reviewDecision: null };
  const { root, calls } = await fixture(t, { single: firstPull, branch: { name: "main", protected: false }, graph: {
    data: { r0: { p0: firstPull, p1: { ...response(another), reviewDecision: null } } },
  } });
  const { control } = captureLimit();
  assert.deepEqual(await mergedPull(root, first.ref, first.branch), confirmed(first));
  assert.deepEqual((await results(root, [first, another], control)).map(item => item.value), [confirmed(first), confirmed(another)]);
  assert.equal((await calls()).filter(args => args.at(-1) === "repos/worldmap/photos/branches/main").length, 2);
});

test("HTTP 성공 응답의 한도 소진을 알려도 현재 성공한 PR을 전달한다", async t => {
  const reset = Math.floor(Date.now() / 1000) + 65;
  const { root } = await fixture(t, {
    headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) },
    graph: { data: { r0: { p0: response(first) } } },
  });
  const { control, pauses } = captureLimit();
  const [valid] = await results(root, [first], control);
  assert.deepEqual(valid.value, confirmed(first));
  assert.deepEqual(pauses, [reset * 1000]);
  await assert.rejects(mergedPullBatch(root, [first], control), error => error instanceof PullQueryError && error.kind === "rate");
});

test("서버 시간 초과와 GitHub 호출 제한을 구분한다", async t => {
  await t.test("HTTP 504", async t => {
    const { root } = await fixture(t, { status: 504, exit: 1, graph: { message: "Gateway timeout" } });
    const { control } = captureLimit();
    await assert.rejects(mergedPullBatch(root, [first], control), error => error.kind === "timeout");
  });
  await t.test("제한과 재시도 헤더", async t => {
    const { root } = await fixture(t, { status: 403, exit: 1, headers: { "retry-after": "30" },
      graph: { message: "You have exceeded a secondary rate limit." } });
    const { control, pauses } = captureLimit();
    const at = Date.now();
    await assert.rejects(mergedPullBatch(root, [first], control), error => error.kind === "rate");
    assert.equal(pauses.length, 1);
    assert.ok(pauses[0] >= at + 30_000 && pauses[0] <= Date.now() + 30_000);
  });
});

test("GraphQL 응답의 한도 정보만 대기열 예산으로 전달한다", async t => {
  const reset = Math.floor(Date.now() / 1000) + 65;
  const { root } = await fixture(t, {
    headers: { "x-ratelimit-remaining": "21", "x-ratelimit-reset": String(reset) },
    branchHeaders: { "x-ratelimit-remaining": "5", "x-ratelimit-reset": String(reset - 1) },
    branch: { name: "main", protected: false },
    graph: { data: { r0: { p0: { ...response(first), reviewDecision: null } } } },
  });
  const { control, quotas } = captureLimit();
  const [valid] = await results(root, [first], control);
  assert.deepEqual(valid.value, confirmed(first));
  assert.deepEqual(quotas, [{ remaining: 21, resetAt: reset * 1000 }]);
});

test("이전 구간의 늦은 한도 소진 응답이 다음 구간의 조회를 막지 않는다", async t => {
  const reset = Math.floor(Date.now() / 1000) - 1;
  const { root } = await fixture(t, {
    headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) },
    graph: { data: { r0: { p0: { ...response(first), state: "OPEN", mergedAt: null } } } },
  });
  const { control, pauses } = captureLimit();
  const [valid] = await results(root, [first], control);
  assert.equal(valid.status, "fulfilled");
  assert.equal(valid.value, undefined);
  assert.deepEqual(pauses, []);
});
