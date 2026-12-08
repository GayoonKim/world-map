import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as wait } from "node:timers/promises";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { matchHttp } from "../dist/group.js";
import { openCurrentFlow, taskFlowRequestPath } from "../dist/current-flow.js";
import { extractHttpFacts } from "../dist/http.js";
import { composePreview, parsePhasePlan, parseTaskPlan, phaseOrder } from "../dist/plan.js";
import { analyzeSwift, analyzeSwiftFlow, analyzeSwiftImplementation } from "../dist/swift.js";
import { analyzeScriptImplementation, collectStandardPromiseAll, resolveScriptGraph } from "../dist/typescript.js";
import { projectKeyFlow } from "../dist/project-flow.js";
import { startEventStreamProxy } from "./support/event-stream-proxy.mjs";

const photoRegion = "PhotoSample";
const callerPath = `${photoRegion}/App/Upload/PhotoUpload.swift`;
const targetPath = `${photoRegion}/Domain/Policy/PhotoSizePolicy.swift`;
const alternativePath = `${photoRegion}/Checks/PreviewSizePolicy.swift`;
const initialPolicy = "PhotoSizePolicy";
const alternatePolicy = "PreviewSizePolicy";
const callerDeclaration = "prepare(bytes:)";
const policyDeclaration = "acceptsFile(bytes:)";
const callerLine = 4;
const callLine = 5;
const targetLine = 4;
const chrome = process.env.WORLDMAP_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const serverPath = fileURLToPath(new URL("../dist/server.js", import.meta.url));
const controls = new URL("./support/replication-controls.mjs", import.meta.url).href;
const gitEnvironment = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

function addRepository(url, path) {
  return execFileSync("npm", ["run", "--silent", "repo:add", "--", url, path], { encoding: "utf8", timeout: 12_000 });
}

async function showTasks(page) {
  await page.getByRole("tab", { name: "진행 중 작업" }).click();
}

async function publishedFlow(page, repository, file, declaration, accept = () => true) {
  const query = new URLSearchParams({ repository, file, declaration });
  const deadline = performance.now() + 8_000;
  do {
    const response = await page.request.get(`/api/implementation?${query}`);
    if (response.ok()) {
      const result = await response.json();
      if (accept(result)) return result;
    }
    await wait(80);
  } while (performance.now() < deadline);
  assert.fail(`등록 저장소 ${repository}의 기준 흐름을 확인할 수 없습니다.`);
}

async function makeWorkspace(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "worldmap-test-")));
  const after = [];
  t.after(async () => {
    try {
      for (const cleanup of after) await cleanup();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  const project = join(root, "project");
  await mkdir(project);
  return { root, project, after };
}

async function makeFixture(t, repositoryName = "repo") {
  const workspace = await makeWorkspace(t);
  const repository = join(workspace.root, repositoryName);
  await mkdir(repository);
  execFileSync("git", ["-C", repository, "init", "--quiet"], { env: gitEnvironment });
  const files = [
    [callerPath, `enum PhotoUpload {
    static let maximumBytes = ${initialPolicy}.maximumBytes

    static func prepare(bytes: Int) -> Bool {
        return ${initialPolicy}.acceptsFile(bytes: bytes)
    }
}
`],
    [targetPath, `enum ${initialPolicy} {
    static let maximumBytes = 10_000_000

    static func acceptsFile(bytes: Int) -> Bool {
        return bytes > 0 && bytes <= maximumBytes
    }
}
`],
    [alternativePath, `enum ${alternatePolicy} {
    static func acceptsFile(bytes: Int) -> Bool {
        return bytes > 0 && bytes <= 20_000_000
    }
}
`],
  ];
  for (const [name, content] of files) {
    const path = join(repository, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
  return { ...workspace, repository };
}

function inspectCall(graph) {
  const caller = graph.nodes.find((node) => node.path === callerPath && node.label === callerDeclaration && node.line === callerLine);
  const target = graph.nodes.find((node) => node.path === targetPath && node.label === policyDeclaration && node.line === targetLine);
  const alternative = graph.nodes.find((node) => node.path === alternativePath && node.label === policyDeclaration);
  assert.ok(caller, "원본 호출 함수가 있어야 한다");
  assert.ok(target, "원본 대상 함수가 있어야 한다");
  assert.ok(alternative, "동일 이름의 검증용 대상도 별도 후보로 존재해야 한다");
  assert.ok(graph.relations.some((relation) =>
    relation.kind === "calls" && relation.from === caller.id && relation.to === target.id &&
    relation.path === callerPath && relation.line === callLine,
  ), "직접 호출의 위치와 대상 함수가 일치해야 한다");
  assert.ok(!graph.relations.some((relation) => relation.kind === "calls" && relation.from === caller.id && relation.to === alternative.id));
}

async function startServer(project, environment, flags = [], entry = serverPath) {
  const args = [...(environment ? ["--import", controls] : []), entry, ...flags];
  const server = spawn(process.execPath, args, {
    cwd: project, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...environment },
  });
  const exited = once(server, "exit");
  let logs = "";
  server.stderr.on("data", (chunk) => { logs += chunk.toString(); });
  const lines = createInterface({ input: server.stdout });
  const updates = [];
  const updatePrefix = "World Map 갱신 ";
  lines.on("line", (line) => {
    if (line.startsWith(updatePrefix)) updates.push(JSON.parse(line.slice(updatePrefix.length)));
  });
  try {
    const url = await Promise.race([
      once(lines, "line", { signal: AbortSignal.timeout(8_000) }).then(([line]) => {
        assert.match(line, /^World Map http:\/\/127\.0\.0\.1:\d+$/);
        return line.split(" ").at(-1);
      }),
      exited.then(() => assert.fail(`서버가 시작되지 않음\n${logs}`)),
    ]);
    return {
      url, updates,
      async stop(signal = "SIGTERM") {
        const deadline = setTimeout(() => server.kill("SIGKILL"), 10_000);
        server.kill(signal);
        try {
          const [code, signal] = await exited;
          assert.equal(code, 0, signal ? `테스트 서버가 ${signal} 신호로 종료됨\n${logs}` : logs);
        } finally {
          clearTimeout(deadline);
        }
      },
    };
  } catch (error) {
    server.kill("SIGTERM");
    throw error;
  }
}

test("원본 Swift 호출과 별도의 동일 이름 함수를 구별한다", { timeout: 15_000 }, async (t) => {
  const { repository } = await makeFixture(t);
  const graph = await analyzeSwift(repository);
  assert.equal(graph.syntaxIssues, 0);
  inspectCall(graph);
});

test("제품 실행 명령이 현재 Git 저장소의 첫 그래프와 브라우저 주소를 준비한다", { timeout: 20_000 }, async (t) => {
  const fixture = await makeFixture(t);
  const commands = join(fixture.root, "commands");
  const openedPath = join(commands, "opened");
  await mkdir(commands);
  const openCommand = process.platform === "darwin" ? "open" : "xdg-open";
  await writeFile(join(commands, openCommand), '#!/bin/sh\nprintf "%s" "$1" > "$WORLDMAP_TEST_BROWSER_URL"\n', { mode: 0o755 });
  const command = fileURLToPath(new URL("../scripts/world-map.mjs", import.meta.url));
  const server = await startServer(fixture.repository, {
    PATH: `${commands}:${process.env.PATH}`, WORLDMAP_TEST_BROWSER_URL: openedPath,
  }, [], command);
  fixture.after.push(() => server.stop());

  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    const url = await readFile(openedPath, "utf8").catch(() => "");
    const response = await fetch(`${server.url}/api/graph`, { signal: AbortSignal.timeout(3_000) });
    assert.ok(response.ok);
    const { graph } = await response.json();
    if (graph?.nodes?.length && url === server.url) {
      inspectCall(graph);
      return;
    }
    await wait(80);
  }
  assert.fail("저장소의 그래프와 브라우저 주소가 준비되지 않았습니다.");
});

function photoPlan() {
  const task = {
    schemaVersion: 1, id: "photo-size", title: "사진 크기 검사",
    workspaces: [{ id: "app", repositoryId: "검증용 앱", path: "code/app" }],
    initial: {
      entry: "select",
      steps: [{ id: "select", label: "사진 선택" }, { id: "upload", label: "업로드" }],
      links: [{ id: "old", from: "select", to: "upload" }],
    },
    phases: [{ id: "limit", title: "크기 검사 추가", file: "worldmap-plan-limit.json" }],
  };
  const phase = {
    id: "limit", summary: "업로드 전에 사진 크기를 검사합니다.",
    steps: [{ id: "check", label: "크기 검사" }, { id: "alert", label: "오류 안내" }, { id: "end", label: "종료" }],
    links: [
      { id: "select-check", from: "select", to: "check" },
      { id: "ok", from: "check", to: "upload", condition: "기준 이내" },
      { id: "too-large", from: "check", to: "alert", condition: "기준 초과" },
      { id: "alert-end", from: "alert", to: "end" },
    ],
    changes: [{ id: "insert-limit", reason: "크기 기준을 넘은 사진 전송을 막습니다.", effects: [
      { operation: "remove", entity: "link", id: "old" },
      ...["check", "alert", "end"].map((id) => ({ operation: "add", entity: "step", id })),
      ...["select-check", "ok", "too-large", "alert-end"].map((id) => ({ operation: "add", entity: "link", id })),
    ] }],
  };
  return { task, phase };
}

test("세부 계획의 변경에 실제 PR 여러 개를 연결할 수 있고 미연결 계획도 읽는다", () => {
  const { task, phase } = photoPlan();
  const draft = parsePhasePlan(phase, phase.id);
  assert.equal(draft.changes[0].pullRequests, undefined);
  const withPullRequests = pullRequests => parsePhasePlan({
    ...phase, changes: [{ ...phase.changes[0], pullRequests }],
  }, phase.id);
  const references = [{ repository: "apple/swift-algorithms", number: 202 }, { repository: "apple/swift-algorithms", number: 224 }];
  const linked = withPullRequests(references);
  assert.deepEqual(linked.changes[0].pullRequests, references);
  assert.deepEqual(withPullRequests([]).changes[0].pullRequests, []);
  const common = parseTaskPlan(task);
  assert.deepEqual(composePreview(common, [linked]), composePreview(common, [draft]));
  assert.throws(() => withPullRequests(references[0]), /pullRequests.*목록/);
  assert.throws(() => withPullRequests([{ repository: "https://github.com/apple/swift-algorithms", number: 202 }]), /owner\/repo/);
  assert.throws(() => withPullRequests([{ repository: "apple/..", number: 202 }]), /owner\/repo/);
  for (const number of [0, -1, 1.5, "202"]) {
    assert.throws(() => withPullRequests([{ repository: "apple/swift-algorithms", number }]), /number/);
  }
});

test("계획 검사가 선행 단계를 순서대로 적용하고 순환 및 작업 폴더 밖 참조를 거부한다", () => {
  const { task, phase } = photoPlan();
  task.phases.push({ id: "send", title: "전송 완료", file: "worldmap-plan-send.json", dependsOn: ["limit"] });
  const send = { id: "send", summary: "업로드 뒤 완료를 표시합니다.",
    steps: [{ id: "done", label: "전송 완료" }], links: [{ id: "done", from: "upload", to: "done" }],
    changes: [{ id: "show-completion", reason: "완료 시점을 보여줍니다.", effects: [
      { operation: "add", entity: "step", id: "done" }, { operation: "add", entity: "link", id: "done" },
    ] }],
  };
  const parsed = parseTaskPlan(task);
  const ordered = phaseOrder(parsed, "send");
  assert.deepEqual(ordered.map(({ id }) => id), ["limit", "send"]);
  assert.equal(parseTaskPlan({ ...task, changesExistingBehavior: false }).changesExistingBehavior, false);
  assert.throws(() => parseTaskPlan({ ...task, changesExistingBehavior: "true" }), /changesExistingBehavior/);
  const preview = composePreview(parsed, ordered.map(({ id }) => parsePhasePlan(id === "send" ? send : phase, id)));
  assert.deepEqual(preview.links.filter(({ from }) => from === "check").map(({ to, condition }) => [to, condition]),
    [["upload", "기준 이내"], ["alert", "기준 초과"]]);
  assert.ok(preview.steps.some(({ id }) => id === "done"));
  assert.throws(() => phaseOrder({ ...parsed, phases: parsed.phases.map((r) => r.id === "limit" ? { ...r, dependsOn: ["send"] } : r) }, "send"), /순환/);
  assert.throws(() => parseTaskPlan({ ...task, phases: [{ ...task.phases[0], file: "../worldmap-plan-limit.json" }] }), /같은 작업 폴더/);
  assert.throws(() => composePreview(parsed, [parsePhasePlan({ ...phase, links: phase.links.map((link) =>
    link.id === "ok" ? { ...link, to: "missing" } : link) }, "limit")]), /처리 항목을 찾을 수 없습니다/);
  const props = (conditionChange) => ({ id: "send", summary: send.summary, links: [{ id: "draft", from: "upload", to: "missing" }],
    changes: [{ id: "revise-check", reason: "검사 설명과 분기 조건을 수정합니다.", effects: [
      { operation: "modify", entity: "step", id: "check", label: "용량 확인" }, conditionChange,
      { operation: "add", entity: "link", id: "draft" }, { operation: "remove", entity: "link", id: "draft" },
    ] }] });
  const change = { operation: "modify", entity: "link", id: "ok" };
  assert.throws(() => parsePhasePlan(props({ ...change, condition: null }), "send"), /condition/);
  assert.throws(() => parsePhasePlan(props({ ...change, condition: "항상", remove: ["condition"] }), "send"), /설정과 제거/);
  const revised = composePreview(parsed, [parsePhasePlan(phase, "limit"),
    parsePhasePlan(props({ ...change, remove: ["condition"] }), "send")]);
  assert.equal(revised.steps.find(({ id }) => id === "check").label, "용량 확인");
  assert.equal(revised.links.find(({ id }) => id === "ok").condition, undefined);
  assert.equal(revised.links.some(({ id }) => id === "draft"), false);
  assert.equal(revised.removed.find(({ id }) => id === "draft").label, "업로드 → 대상 미확인 (missing)");
});

function photoUploadDetails(maxConcurrent) {
  const { task, phase } = photoPlan();
  task.title = "사진 전송 상세 계획";
  phase.changes.push({ id: "split-upload", reason: "압축한 사진을 나눠 전송합니다.", effects: [
    { operation: "modify", entity: "step", id: "upload", label: "분할 업로드", detailFlow: "upload-detail" },
  ] });
  phase.detailFlows = [{
    id: "upload-detail", entry: "split", summary: "조각별 결과를 모아 업로드 성공을 판단합니다.",
    steps: [
      { id: "split", label: "압축 결과 나누기", limit: { value: 5, unit: "MB" } },
      { id: "send", label: "조각 전송", execution: { mode: "parallel", maxConcurrent } },
      { id: "retry", label: "실패한 조각 다시 보내기", retryLimit: 2, detailFlow: "retry-detail" },
      { id: "complete", label: "업로드 완료" },
      { id: "error", label: "오류로 종료", undecided: "오류 안내 문구" },
    ],
    links: [
      { id: "dispatch", from: "split", to: "send" },
      { id: "parts", from: "split", to: "send", kind: "data", condition: "나눈 조각 목록" },
      { id: "wait", from: "send", to: "complete", kind: "wait", condition: "모든 조각이 성공한 뒤" },
      { id: "failed", from: "send", to: "retry", kind: "failure", condition: "조각 전송 실패 시" },
      { id: "repeat", from: "retry", to: "send", kind: "repeat", condition: "재시도 횟수가 남으면" },
      { id: "abandon", from: "retry", to: "error", kind: "failure", condition: "재시도 뒤에도 실패하면" },
    ],
  }, { id: "retry-detail", entry: "filter", steps: [{ id: "filter", label: "실패한 조각만 선택" }] }];
  return { task, phase };
}

test("예정 하위 흐름은 선택한 계획의 ID를 따라가고 자료 전달과 처리 순서 및 펼침 순환을 구분한다", () => {
  const { task, phase } = photoUploadDetails(3);
  const parsed = parseTaskPlan(task);
  const preview = input => composePreview(parsed, [parsePhasePlan(input, "limit")]);
  const result = preview(phase);
  const root = result.steps.find(({ id }) => id === "upload");
  assert.equal(root.detailFlow, "upload-detail");
  assert.equal(root.change, "modify");
  const explanation = structuredClone(phase);
  delete explanation.changes.at(-1).effects[0].label;
  const explained = preview(explanation).steps.find(({ id }) => id === "upload");
  assert.equal(explained.detailFlow, "upload-detail");
  assert.equal(explained.change, undefined);
  assert.deepEqual(result.detailFlows.map(({ id }) => id), ["upload-detail", "retry-detail"]);
  assert.equal(result.detailFlows[0].steps.find(({ id }) => id === "send").execution.maxConcurrent, 3);
  assert.equal(result.detailFlows[0].links.find(({ id }) => id === "wait").kind, "wait");

  const invalid = (change) => {
    const copy = structuredClone(phase);
    change(copy);
    return preview(copy);
  };
  assert.throws(() => invalid(copy => copy.detailFlows.pop()), /하위 흐름 retry-detail.*찾을 수 없습니다/);
  assert.throws(() => invalid(copy => { copy.detailFlows[1].steps[0].detailFlow = "upload-detail"; }), /펼침 참조가 순환/);
  assert.throws(() => invalid(copy => copy.detailFlows[0].links.shift()), /연결되지 않은 처리 항목/);
  assert.throws(() => invalid(copy => { copy.detailFlows[0].steps[1].execution.maxConcurrent = 0; }), /1 이상의 정수/);
  const removed = invalid(copy => copy.changes.push({ id: "hide-detail", reason: "상위 동작만 검토합니다.", effects: [
    { operation: "modify", entity: "step", id: "upload", remove: ["detailFlow"] },
  ] }));
  assert.equal(removed.detailFlows, undefined);
});

test("사진 업로드 예정 상세가 펼쳐진 상태에서 계획의 동시 전송 한도 저장을 반영한다", { timeout: 25_000 }, async (t) => {
  const { root, project, after } = await makeWorkspace(t);
  const tasks = join(root, "tasks");
  const folder = join(tasks, "photo");
  await mkdir(folder, { recursive: true });
  const { task, phase } = photoUploadDetails(3);
  phase.detailFlows.push({ id: "select-note", entry: "source", steps: [
    { id: "source", label: "기존 사진 선택 결과의 주소를 전달" },
  ] });
  phase.changes.push({ id: "explain-select", reason: "기존 사진 선택을 설명합니다.", effects: [
    { operation: "modify", entity: "step", id: "select", detailFlow: "select-note" },
  ] });
  const plan = join(folder, task.phases[0].file);
  await writeFile(join(folder, "worldmap-task.json"), JSON.stringify(task));
  await writeFile(plan, JSON.stringify(phase));
  const server = await startServer(project, undefined, ["--tasks-dir", tasks]);
  after.push(() => server.stop());
  const screenshots = process.env.WORLDMAP_PLANNED_DETAIL_QA_DIR;
  const browser = await chromium.launch({ executablePath: chrome, headless: !screenshots });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ baseURL: server.url, viewport: { width: 1340, height: 960 } });
  let navigations = 0;
  page.on("framenavigated", frame => { if (frame === page.mainFrame()) navigations++; });
  page.setDefaultTimeout(7_000);
  const planned = page.locator("#task-planned-panel");
  const detail = planned.locator("summary").filter({ hasText: /^분할 업로드 상세$/ });
  const three = planned.getByText("병렬 실행 / 동시 최대 3개", { exact: true });
  await page.goto(server.url);
  await showTasks(page);
  await page.getByRole("button", { name: task.title, exact: true }).click();
  const explained = planned.locator(".task-step").filter({ hasText: /^사진 선택$/u });
  const selectionNote = planned.getByText("사진 선택 상세", { exact: true });
  await selectionNote.waitFor();
  assert.equal(await explained.getAttribute("data-change"), null);
  await selectionNote.click();
  await planned.getByText("기존 사진 선택 결과의 주소를 전달", { exact: true }).waitFor();
  await selectionNote.click();
  await detail.waitFor();
  assert.equal(await three.count(), 0);
  await detail.click();
  await three.waitFor();
  for (const text of ["한도 5 MB", "완료 대기 / 모든 조각이 성공한 뒤 →", "실패 / 조각 전송 실패 시 →",
    "최대 2회 재시도", "미결정 / 오류 안내 문구"]) {
    await planned.getByText(text, { exact: true }).waitFor();
  }
  const retry = planned.locator("summary").filter({ hasText: /^실패한 조각 다시 보내기 상세$/ });
  await retry.press("Enter");
  await planned.getByText("실패한 조각만 선택", { exact: true }).waitFor();
  if (screenshots) await page.screenshot({ path: join(screenshots, "planned-3.png") });

  await atomicSave(plan, JSON.stringify(photoUploadDetails(4).phase));
  const four = planned.getByText("병렬 실행 / 동시 최대 4개", { exact: true });
  await four.waitFor();
  assert.equal(await three.count(), 0);
  assert.equal(await retry.evaluate(summary => summary.parentElement.open), true);
  assert.equal(await retry.evaluate(summary => summary === document.activeElement), true);
  assert.equal(navigations, 1);
  if (screenshots) await page.screenshot({ path: join(screenshots, "planned-4.png") });

  await detail.click();
  await four.waitFor({ state: "hidden" });
  const collapsed = photoUploadDetails(4).phase;
  collapsed.changes.find(change => change.id === "split-upload").effects[0].label = "조건 확인 후 분할 업로드";
  await atomicSave(plan, JSON.stringify(collapsed));
  const updatedDetail = planned.locator("summary").filter({ hasText: /^조건 확인 후 분할 업로드 상세$/ });
  await updatedDetail.click();
  await planned.getByText("실패한 조각만 선택", { exact: true }).waitFor();
  assert.equal(await retry.evaluate(summary => summary.parentElement.open), true);

  const invalid = photoUploadDetails(4).phase;
  invalid.detailFlows.pop();
  await atomicSave(plan, JSON.stringify(invalid));
  await planned.getByText(/마지막 유효 미리보기를 표시합니다.*하위 흐름 retry-detail/).waitFor();
  assert.ok(await four.isVisible());
  await atomicSave(plan, JSON.stringify(photoUploadDetails(4).phase));
  await page.locator("#task-preview-error").waitFor({ state: "hidden" });
  assert.equal(await retry.evaluate(summary => summary.parentElement.open), true);
  await page.getByRole("button", { name: "전체 코드 지도", exact: true }).click();
  assert.equal(await planned.isVisible(), false);
  t.diagnostic("예정 흐름의 하위 처리와 완료 대기, 오류 및 재시도, 3에서 4로 저장 갱신, 열린 상세와 초점 유지, 잘못된 참조의 마지막 유효 미리보기 유지");
});

test("준비한 계획 파일의 발견, 분기 표시, 저장과 오류 복구를 같은 Chrome 탭에서 확인한다", { timeout: 50_000 }, async (t) => {
  const { root, project, after } = await makeWorkspace(t);
  const tasks = join(root, "검증용 작업");
  await mkdir(tasks);
  let server = await startServer(project, undefined, ["--tasks-dir", tasks]);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ baseURL: server.url });
  let navigations = 0;
  page.on("framenavigated", (frame) => { if (frame === page.mainFrame()) navigations++; });
  await page.goto(server.url);
  await page.getByRole("tab", { name: "파일 탐색기" }).press("ArrowRight");
  assert.equal(await page.getByRole("tab", { name: "진행 중 작업" }).getAttribute("aria-selected"), "true");
  await page.getByText("진행 중 작업이 없습니다.", { exact: true }).waitFor();

  const folder = join(tasks, "사진 검증");
  await mkdir(folder);
  const { task, phase } = photoPlan();
  const common = join(folder, "worldmap-task.json");
  const detail = join(folder, "worldmap-plan-limit.json");
  await writeFile(detail, JSON.stringify(phase));
  await writeFile(common, JSON.stringify(task));
  const card = page.getByRole("button", { name: "사진 크기 검사", exact: true });
  await card.click();
  assert.equal(await card.getAttribute("aria-pressed"), "true");
  assert.equal(await page.locator("#task-title").getAttribute("class"), "visually-hidden");
  assert.equal(await page.locator("#task-phases").isVisible(), false);
  assert.equal(await page.getByText("작업 설명", { exact: true }).count(), 0);
  await page.getByRole("region", { name: "예정 흐름", exact: true }).waitFor();
  assert.equal(await page.getByRole("heading", { name: "예정 흐름", exact: true }).count(), 0);
  const flow = page.locator("#task-flow");
  const check = flow.locator(":scope > li").filter({ has: page.locator(".task-step", { hasText: "크기 검사" }) });
  await check.getByText("기준 이내 →", { exact: true }).waitFor();
  assert.ok(await check.getByText("기준 초과 →", { exact: true }).isVisible());
  assert.match(await flow.locator(":scope > li").first().textContent(), /사진 선택.*크기 검사/);
  assert.match(await check.textContent(), /기준 이내.*업로드.*기준 초과.*오류 안내/);
  assert.equal(await page.getByRole("button", { name: phase.changes[0].reason }).count(), 0);
  assert.equal(await page.getByText(phase.summary, { exact: true }).count(), 0);
  const addedCheck = check.getByRole("button", { name: "크기 검사 추가", exact: true });
  const removedLink = page.locator("#task-preview-removed").getByRole("button", { name: /사진 선택.*업로드.*삭제 예정/ });
  const canvas = page.locator("#task-planned-panel canvas");
  await page.waitForFunction(element => {
    const pixels = element.getContext("2d").getImageData(0, 0, element.width, element.height).data;
    return pixels.some((value, index) => index % 4 === 3 && value > 0);
  }, await canvas.elementHandle());
  const initialEdges = await canvas.evaluate(element => element.toDataURL());
  await addedCheck.click();
  assert.equal(await addedCheck.getAttribute("data-highlighted"), "true");
  assert.equal(await removedLink.getAttribute("data-highlighted"), "true");
  assert.equal(await addedCheck.evaluate(button => getComputedStyle(button).outlineStyle), "none");
  const nextBranch = check.getByRole("button", { name: /기준 초과.*오류 안내.*추가/ });
  await nextBranch.click();
  assert.equal(await addedCheck.getAttribute("data-highlighted"), "true");
  assert.equal(await nextBranch.getAttribute("aria-pressed"), "true");
  assert.equal(await nextBranch.evaluate(button => getComputedStyle(button).outlineStyle), "none");
  assert.equal(await canvas.evaluate(element => element.toDataURL()), initialEdges);
  await nextBranch.press("Escape");
  assert.equal(await addedCheck.getAttribute("data-highlighted"), "false");
  await nextBranch.press("Shift+Tab");
  assert.equal(await flow.locator("button:focus-visible").evaluate(button => getComputedStyle(button).outlineStyle), "solid");
  const list = async () => (await page.request.get("/api/tasks")).json();
  const input = (revision) => `/api/task?${new URLSearchParams({ task: "사진 검증", phase: "limit", revision: String(revision) })}`;
  const initial = await (await page.request.get(input((await list()).revision))).json();
  assert.equal(initial.preview.summary, phase.summary);
  assert.equal(initial.preview.links.some(({ id }) => id === "old"), false);

  const revised = { ...phase, summary: "업로드 전에 10MB를 기준으로 검사합니다.", links: phase.links.map((link) =>
    link.id === "too-large" ? { ...link, condition: "10MB 초과" } : link) };
  await atomicSave(detail, JSON.stringify(revised));
  await check.getByText("10MB 초과 →", { exact: true }).waitFor();
  const revisedPreview = await (await page.request.get(input((await list()).revision))).json();
  assert.equal(revisedPreview.preview.summary, revised.summary);
  assert.ok(revisedPreview.preview.reasons.includes(phase.changes[0].reason));

  await atomicSave(detail, "{");
  await page.locator("#task-preview-error").filter({ hasText: "JSON 형식" }).waitFor();
  assert.match(await page.locator("#task-preview-error").textContent(), /마지막 유효 미리보기/);
  assert.ok(await check.getByText("10MB 초과 →", { exact: true }).isVisible());
  await atomicSave(detail, JSON.stringify(phase));
  await check.getByText("기준 초과 →", { exact: true }).waitFor();
  await page.locator("#task-preview-error").waitFor({ state: "hidden" });

  const followUp = { id: "review", title: "결과 다시 확인", file: "worldmap-plan-review.json", dependsOn: ["limit"] };
  await writeFile(join(folder, followUp.file), JSON.stringify({ id: followUp.id, summary: "검사 결과를 다시 확인합니다.", changes: [] }));
  await atomicSave(common, JSON.stringify({ ...task, phases: [...task.phases, followUp] }));
  const phaseSwitch = page.getByRole("group", { name: "세부 계획" });
  await phaseSwitch.getByRole("button", { name: followUp.title }).click();
  assert.equal(await phaseSwitch.getByRole("button", { name: followUp.title }).getAttribute("aria-pressed"), "true");
  await phaseSwitch.getByRole("button", { name: task.phases[0].title }).click();
  assert.equal(await phaseSwitch.getByRole("button", { name: task.phases[0].title }).getAttribute("aria-pressed"), "true");

  const moved = join(folder, "common.saved");
  await rename(common, moved);
  await card.waitFor({ state: "hidden" });
  await page.getByRole("heading", { name: "코드 지도", exact: true }).waitFor();
  await rename(moved, common);
  await card.waitFor();
  assert.equal(navigations, 1);

  const previousList = await list();
  await atomicSave(common, JSON.stringify({ ...task, id: "replacement", title: "교체된 계획" }));
  await page.getByRole("button", { name: "교체된 계획", exact: true }).waitFor();
  assert.deepEqual(await (await page.request.get(input(previousList.revision))).json(), { preview: null, stale: true });
  await atomicSave(common, JSON.stringify(task));
  await card.waitFor();

  await server.stop();
  server = await startServer(project);
  const reopened = await browser.newPage();
  await reopened.goto(server.url);
  await showTasks(reopened);
  await reopened.getByRole("button", { name: "사진 크기 검사", exact: true }).waitFor();
  t.diagnostic("임시 계획의 탐색, 사진 검사를 넣을 위치와 두 갈래, 저장, 오류 복구, 목록 이동과 설정 복원 확인");
});

test("긴 대화에서 이전 내용을 읽는 위치와 펼친 상세를 보존한다", { timeout: 20_000 }, async (t) => {
  const { project, after } = await makeWorkspace(t);
  const server = await startServer(project, undefined, ["--codex-chat"]);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  await page.addInitScript(() => {
    const native = window.EventSource;
    window.EventSource = class extends EventTarget {
      constructor(url, options) {
        if (new URL(url, location.href).pathname === "/api/events") return new native(url, options);
        super();
        window.fixtureEvents = this;
        queueMicrotask(() => this.dispatchEvent(new Event("open")));
      }
      close() {}
    };
  });
  await page.route("**/api/chat-connection", route =>
    route.fulfill({
      headers: { "X-World-Map-Project": route.request().headers()["x-world-map-project"] },
      json: { base: server.url + "/" + "a".repeat(64) },
    }));
  const messages = Array.from({ length: 80 }, (_, id) => ({ id: String(id), role: id % 2 ? "agent" : "user", text: `기존 메시지 ${id}` }));
  const activity = { id: "detail", role: "agent", activity: "파일 확인", text: "첫 세부 내용" };
  messages.push(
    { id: "progress", role: "agent", activity: "작업 진행", text: "작업 제목: 사진 업로드 기준 확인\n사진 업로드 기준을 확인하겠습니다." },
    activity,
    { id: "command", role: "agent", activity: "명령 실행", text: "합성 로그\n".repeat(200) },
  );
  const approvals = [];
  await page.route("**/api/chat?**", route => route.fulfill({ json: {
    messages, running: true, approvals, rateWindows: [{ minutes: 300, used: 23 }],
  } }));
  await page.goto(server.url);
  const scroll = page.locator("#chat-scroll");
  const details = page.locator("#chat-messages details");
  await details.first().locator("summary").waitFor({ state: "attached" });
  assert.equal(await details.count(), 1);
  assert.equal(await details.locator("summary span").first().textContent(), "사진 업로드 기준 확인");
  await page.getByText("사진 업로드 기준을 확인하겠습니다.", { exact: true }).waitFor({ state: "attached" });
  await details.locator("summary").click();
  assert.match(await details.textContent(), /첫 세부 내용.*합성 로그/su);
  assert.ok(await details.locator("pre").evaluate(output => output.scrollHeight > output.clientHeight));
  const [userMessage, codexMessage] = await page.locator("#chat-messages .chat-message").evaluateAll(messages =>
    messages.slice(0, 2).map(message => ({ left: message.getBoundingClientRect().left, color: getComputedStyle(message).backgroundColor })));
  assert.equal(userMessage.left, codexMessage.left);
  assert.notEqual(userMessage.color, codexMessage.color);
  await page.evaluate(() => {
    for (const selector of ["#sidebar", ".map"]) {
      const pane = document.querySelector(selector);
      const content = document.createElement("div");
      content.style.height = "1200px";
      pane.append(content);
      pane.scrollTop = 45;
    }
  });
  await scroll.evaluate(element => element.scrollTop = 120);
  const composer = page.getByRole("textbox", { name: "메시지", exact: true });
  const metrics = () => composer.evaluate(input => {
    const style = getComputedStyle(input);
    return { height: input.offsetHeight, client: input.clientHeight, content: input.scrollHeight,
      font: style.fontSize, line: parseFloat(style.lineHeight) };
  });
  const initial = await metrics();
  assert.equal(initial.font, "15px");
  await composer.fill("첫 줄\n둘째 줄");
  assert.equal((await metrics()).height, initial.height + initial.line);
  await composer.fill("가".repeat(44));
  assert.equal((await metrics()).height, initial.height + initial.line);
  const lines = Array.from({ length: 12 }, (_, index) => `입력 예제 ${index + 1}`);
  await composer.fill(lines.join("\n"));
  const expanded = await metrics();
  assert.equal(expanded.height, initial.height + initial.line * 5);
  assert.ok(expanded.content > expanded.client);
  assert.equal(await scroll.evaluate(element => element.scrollTop), 120);
  await composer.fill("");
  assert.equal((await metrics()).height, initial.height);
  const update = () => page.evaluate(() => window.fixtureEvents.dispatchEvent(
    new MessageEvent("chat", { data: JSON.stringify({ taskId: null }) }),
  ));
  activity.text += "\n후속 세부 내용";
  messages.push({ id: "later", role: "agent", text: "새 답변 하나" });
  await update();
  await page.getByText("새 답변 하나", { exact: true }).waitFor({ state: "attached" });
  assert.equal(await scroll.evaluate(element => element.scrollTop), 120);
  assert.ok(await details.evaluate(element => element.open));
  assert.deepEqual(await page.evaluate(() => ["#sidebar", ".map"].map(selector => document.querySelector(selector).scrollTop)), [45, 45]);
  assert.equal(await page.locator("#chat-limits").isVisible(), false);
  await scroll.evaluate(element => element.scrollTop = element.scrollHeight);
  messages.push({ id: "final", role: "agent", text: "새 답변 둘" });
  await update();
  await page.getByText("새 답변 둘", { exact: true }).waitFor({ state: "attached" });
  assert.ok(await scroll.evaluate(element => Math.abs(element.scrollHeight - element.scrollTop - element.clientHeight) < 2));
  await composer.fill(lines.join("\n"));
  await page.waitForFunction(() => {
    const viewport = document.getElementById("chat-scroll");
    return Math.abs(viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight) < 2;
  });
  await composer.fill("");
  const bounds = await page.evaluate(() => ({
    viewport: innerHeight, document: document.documentElement.scrollHeight,
    composer: document.querySelector("#chat-form").getBoundingClientRect().bottom,
  }));
  assert.equal(bounds.document, bounds.viewport);
  assert.ok(bounds.composer <= bounds.viewport);
  approvals.push(
    { id: "answered", title: "지난 승인", choices: ["허용"], details: [], answered: true },
    { id: "waiting", title: "남은 승인", choices: ["이번 요청 허용", "명령 허용 규칙 추가 (node 합성 요청)"],
      details: ["기존 서버가 보낸 합성 명령", "기존 서버가 보낸 작업 위치"] },
  );
  await update();
  await page.getByRole("button", { name: "승인 대기", exact: true }).click();
  assert.equal(await page.evaluate(() => document.activeElement.querySelector("h3")?.textContent), "남은 승인");
  const legacyCard = page.locator(".chat-approval[data-pending='true']");
  await legacyCard.locator("summary").getByText("상세 보기", { exact: true }).click();
  await legacyCard.getByText("기존 서버가 보낸 합성 명령", { exact: true }).waitFor();
  await legacyCard.getByText("기존 서버가 보낸 작업 위치", { exact: true }).waitFor();
  await legacyCard.getByText("다른 선택지", { exact: true }).click();
  await legacyCard.getByRole("button", { name: "명령 허용 규칙 추가", exact: true }).waitFor();
  assert.equal(await legacyCard.getByText("node 합성 요청", { exact: true }).isVisible(), false);
  await legacyCard.getByText("규칙 보기", { exact: true }).click();
  await legacyCard.getByText("node 합성 요청", { exact: true }).waitFor();
  await legacyCard.getByRole("button", { name: "허용", exact: true }).waitFor();
  messages.push({ id: "untitled", role: "agent", activity: "파일 검색", text: "제목 없는 다음 활동", active: true });
  await update();
  await details.last().locator("summary").getByText("파일 검색 중", { exact: true }).waitFor();
  assert.equal(await details.first().locator("summary > span").first().textContent(), "사진 업로드 기준 확인");
  t.diagnostic(JSON.stringify({ ...bounds, oldPosition: 120, followedBottom: true, retainedOpenDetails: true }));
});

test("추가 접근, 네트워크 규칙, 연결 앱 승인을 원래 Codex 요청의 범위로 응답한다", { timeout: 40_000 }, async (t) => {
  const { root, project, after } = await makeWorkspace(t);
  const { environment, protocol } = await setupCodexFixture(root, after);
  const permissions = { fileSystem: { read: ["/tmp/synthetic/photo.txt"], write: ["/tmp/synthetic/report.json"] } };
  const network = { host: "photos.example.invalid", protocol: "https" };
  const amend = action => ({ applyNetworkPolicyAmendment: { network_policy_amendment: { host: network.host, action } } });
  const scenarios = {};
  for (const [name, scope, strictAutoReview] of [["이번", "turn", false], ["엄격", "turn", true], ["세션", "session", false], ["거절", "turn", false]]) {
    scenarios[name] = { method: "item/permissions/requestApproval",
      params: { permissions: { ...permissions, network: null }, reason: "합성 파일만 사용" },
      response: { permissions: name === "거절" ? {} : permissions, scope, strictAutoReview } };
  }
  for (const action of ["allow", "deny"]) {
    scenarios[action] = { method: "item/commandExecution/requestApproval", failedRule: action === "deny",
      params: { networkApprovalContext: network, availableDecisions: ["acceptForSession", amend(action), "accept", "decline"] },
      response: { decision: amend(action) } };
  }
  scenarios["도구"] = { method: "mcpServer/elicitation/request",
    params: { mode: "form", serverName: "fixture", message: "합성 도구 호출", requestedSchema: { type: "object", properties: {} },
      _meta: { codex_approval_kind: "mcp_tool_call", connector_name: "합성 앱", tool_title: "사진 설명 작성", persist: ["session"] } },
    response: { action: "accept", content: null, _meta: { persist: "session" } } };
  scenarios["도구거절"] = { ...scenarios["도구"],
    response: { action: "cancel", content: null, _meta: { codex_approval_cancellation_reason: "user" } } };
  await writeFile(join(root, "approval-scenarios.json"), JSON.stringify(scenarios));
  const server = await startServer(project, environment, ["--codex-chat"]);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage();
  await page.goto(server.url);
  const endpoint = await chatEndpoint(server, page);
  const composer = page.getByRole("textbox", { name: "메시지" });
  await page.getByRole("button", { name: "권한", exact: true }).waitFor();
  const cases = [
    ["이번", "허용"], ["엄격", "이번 요청 허용 및 엄격한 자동 검토"], ["세션", "이 세션 동안 허용"], ["거절", "거절"],
    ["allow", "이 호스트의 이후 접속 허용"], ["deny", "이 호스트의 이후 접속 차단"], ["도구", "이 세션 동안 허용"],
    ["도구거절", "거절"],
  ];
  for (const [name, choice] of cases) {
    await composer.fill(`검증 승인 ${name}`);
    await composer.press("Enter");
    const card = page.locator(".chat-approval[data-pending='true']");
    await card.waitFor();
    assert.equal(await card.locator("details[open]").count(), 0);
    assert.deepEqual(await card.locator(".chat-approval-actions button").allTextContents(), ["허용", "거절"]);
    if (name === "이번") {
      const reason = card.getByText("합성 파일만 사용", { exact: true });
      assert.equal(await reason.isVisible(), true);
      assert.equal(await card.locator("details").getByText("합성 파일만 사용", { exact: true }).count(), 0);
      assert.equal(await card.getByText("/tmp/synthetic/photo.txt", { exact: true }).isVisible(), false);
      await card.locator("summary").getByText("상세 보기", { exact: true }).click();
      await card.getByText("/tmp/synthetic/photo.txt", { exact: true }).waitFor();
      const response = await page.request.get(endpoint.base + "/api/chat", { headers: { Origin: endpoint.origin } });
      const approval = (await response.json()).approvals[0];
      const wrong = await page.request.post(endpoint.base + "/api/chat", { headers: { Origin: endpoint.origin },
        data: { action: "answer", request: approval.id, choice: 99 } });
      assert.equal(wrong.status(), 409);
      assert.equal(await card.count(), 1);
    }
    if (choice !== "허용" && choice !== "거절") await card.getByText("다른 선택지", { exact: true }).click();
    if (name === "allow" || name === "deny") {
      const rule = card.locator("li details pre");
      assert.equal(await rule.isVisible(), false);
      await card.getByText("규칙 보기", { exact: true }).click();
      await rule.waitFor();
      assert.equal(await rule.textContent(), "HTTPS photos.example.invalid");
    }
    if (name === "도구") {
      assert.equal(await card.getByText("합성 도구 호출", { exact: true }).isVisible(), true);
      assert.equal(await card.getByRole("button", { name: "이후에도 이 도구 허용" }).count(), 0);
    }
    if (name === "거절") {
      const headers = { Origin: endpoint.origin };
      const request = await card.getAttribute("data-id");
      const respond = () => page.request.post(endpoint.base + "/api/chat", { headers,
        data: { action: "answer", request, choice: 3 } });
      const results = await Promise.all([respond(), respond()]);
      assert.deepEqual(results.map(response => response.status()).sort(), [200, 409]);
    } else await card.getByRole("button", { name: choice, exact: true }).click();
    await card.waitFor({ state: "hidden" });
    await page.getByText("합성 승인 응답을 확인했습니다.", { exact: true }).last().waitFor();
    if (name === "deny") await page.getByText("네트워크 규칙을 저장하지 못했습니다. Codex의 규칙 설정을 확인해 주세요.").waitFor();
  }
  assert.deepEqual((await protocol()).filter(event => event.method === "approval-scenario").map(event => event.result),
    cases.map(([name]) => scenarios[name].response));
});

test("세 권한 모드는 Codex가 확인한 같은 대화의 다음 요청에 적용한다", { timeout: 35_000 }, async (t) => {
  const { root, project, after } = await makeWorkspace(t);
  const tasks = join(root, "tasks");
  const folder = join(tasks, "photo");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "worldmap-task.json"), JSON.stringify({
    schemaVersion: 1, id: "photo-permissions", title: "권한 검사 작업", workspaces: [],
    initial: { entry: "start", steps: [{ id: "start", label: "시작" }] },
    phases: [{ id: "check", title: "확인", file: "worldmap-plan-check.json", dependsOn: [] }],
  }));
  await writeFile(join(folder, "worldmap-plan-check.json"), JSON.stringify({ id: "check", summary: "권한 확인", changes: [] }));
  await writeFile(join(root, "permission-fixture"), "");
  const { environment, protocol } = await setupCodexFixture(root, after);
  const server = await startServer(project, environment, ["--codex-chat", "--tasks-dir", tasks]);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage();
  await page.goto(server.url);
  const endpoint = await chatEndpoint(server, page);
  const permission = page.getByRole("button", { name: "권한", exact: true });
  const menu = page.getByRole("dialog", { name: "대화 권한" });
  const workspace = menu.getByRole("radio", { name: "승인 요청", exact: true });
  const automatic = menu.getByRole("radio", { name: "나 대신 승인" });
  const full = menu.getByRole("radio", { name: "전체 권한" });
  const apply = menu.getByRole("button", { name: "적용", exact: true });
  const close = menu.getByRole("button", { name: "닫기" });
  const restricted = join(root, "restrict-permission-modes");
  await writeFile(restricted, "");
  await permission.click();
  await workspace.waitFor();
  assert.equal(await workspace.isChecked(), true);
  const applied = menu.getByRole("img", { name: "현재 권한" });
  assert.equal(await workspace.locator("..").getByRole("img", { name: "현재 권한" }).isVisible(), true);
  assert.equal(await applied.count(), 1);
  assert.equal(await automatic.isDisabled(), true);
  assert.equal(await full.isDisabled(), true);
  await menu.getByText("다른 권한 프로필", { exact: true }).click();
  assert.equal(await menu.getByRole("radio", { name: "읽기 전용" }).isEnabled(), true);
  assert.equal(await menu.getByRole("radio", { name: "managed-blocked" }).isDisabled(), true);
  const base = { headers: { Origin: endpoint.origin } };
  const denied = await page.request.post(endpoint.base + "/api/chat", { ...base,
    data: { action: "permission-mode", threadId: "thread-1", mode: "automatic" } });
  assert.equal(denied.status(), 409);
  assert.equal((await protocol()).filter(event => event.method === "thread/settings/update").length, 0);
  await close.click();
  await rm(restricted);
  await permission.click();
  await automatic.waitFor();
  const held = join(root, "hold-permission-update");
  await writeFile(held, "");
  await automatic.check();
  assert.equal(await automatic.locator("..").getByRole("img", { name: "현재 권한" }).count(), 0);
  await apply.click();
  try {
    const deadline = performance.now() + 3_000;
    while (!(await protocol()).some(event => event.method === "thread/settings/update")) {
      assert.ok(performance.now() < deadline, "권한 변경 요청 수신");
      await wait(10);
    }
    assert.equal(await menu.isVisible(), true);
    assert.equal(await apply.isDisabled(), true);
    const premature = await page.request.post(endpoint.base + "/api/chat", { ...base,
      data: { action: "send", text: "검증 현재 권한" } });
    assert.equal(premature.status(), 409);
    assert.equal((await protocol()).some(event => event.method === "turn/start"), false);
  } finally {
    await rm(held);
  }
  await menu.waitFor({ state: "hidden" });
  assert.equal(await permission.evaluate(button => button === document.activeElement), true);
  await permission.click();
  await menu.getByText("다음 요청부터 적용", { exact: true }).waitFor();
  assert.equal(await automatic.isChecked(), true);
  assert.equal(await automatic.locator("..").getByRole("img", { name: "현재 권한" }).isVisible(), true);
  await close.click();
  assert.equal(await page.getByText("다음 요청부터 적용", { exact: true }).isVisible(), false);
  const composer = page.getByRole("textbox", { name: "메시지" });
  await composer.fill("검증 현재 권한");
  await composer.press("Enter");
  await page.getByText("요청에 적용한 권한 :workspace on-request auto_review", { exact: true }).waitFor();
  await showTasks(page);
  await page.getByRole("button", { name: "권한 검사 작업", exact: true }).click();
  await permission.click();
  await workspace.waitFor();
  assert.equal(await workspace.isChecked(), true);
  await close.click();
  await page.getByRole("button", { name: "전체 코드 지도", exact: true }).click();
  await permission.click();
  await automatic.waitFor();
  assert.equal(await automatic.isChecked(), true);
  assert.equal(await menu.getByText("다음 요청부터 적용").isVisible(), false);
  await full.check();
  await apply.click();
  await menu.waitFor({ state: "hidden" });
  await permission.click();
  await full.locator("..").getByRole("img", { name: "현재 권한" }).waitFor();
  await close.click();
  await composer.fill("검증 현재 권한");
  await composer.press("Enter");
  await page.getByText("요청에 적용한 권한 :danger-full-access never auto_review", { exact: true }).waitFor();
  await permission.click();
  await full.waitFor();
  await writeFile(join(root, "reject-permission-update"), "");
  await workspace.check();
  await apply.click();
  await menu.getByText("대화 권한을 변경하지 못했습니다. 권한 메뉴를 다시 열어 주세요.").waitFor();
  assert.equal(await menu.isVisible(), true);
  await close.click();
  await page.reload();
  await permission.click();
  await full.waitFor();
  assert.equal(await full.isChecked(), true);
  assert.deepEqual((await protocol()).filter(event => event.method === "thread/settings/update")
    .map(({ threadId, permissions, approvalPolicy, approvalsReviewer }) => [threadId, permissions, approvalPolicy, approvalsReviewer]),
  [["thread-1", ":workspace", "on-request", "auto_review"], ["thread-1", ":danger-full-access", "never", undefined],
    ["thread-1", ":workspace", "on-request", "user"]]);
});

async function chatEndpoint(server, page) {
  const origin = server.url;
  const response = await page.request.post(origin + "/api/chat-connection", { headers: { Origin: origin } });
  if (response.status() === 404) return { base: origin, origin };
  assert.equal(response.status(), 200);
  const { base } = await response.json();
  assert.notEqual(new URL(base).origin, origin);
  return { base, origin };
}

async function setupCodexFixture(root, after) {
  const bin = join(root, "bin");
  await mkdir(bin);
  const fixture = fileURLToPath(new URL("./support/codex-app-server.mjs", import.meta.url));
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  await writeFile(join(bin, "codex"), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} "$@"\n`, { mode: 0o700 });
  const environment = { PATH: `${bin}:/usr/bin:/bin`, WORLDMAP_CHAT_FIXTURE_ROOT: root };
  const protocol = async () => (await readFile(join(root, "codex-events.jsonl"), "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error;
    return "";
  })).trim().split("\n").filter(Boolean).map(JSON.parse);
  after.push(async () => {
    for (const { pid } of (await protocol()).filter(({ method }) => method === "app-start")) {
      try { process.kill(pid, "SIGTERM"); }
      catch (error) { if (error.code !== "ESRCH") throw error; }
    }
  });
  return { environment, protocol };
}

test("설명형 작업은 Chrome 대화에서 작성하고 같은 탭의 최신 계획만 승인한다", { timeout: 45_000 }, async t => {
  const { root, project, repository, after } = await makeFixture(t);
  const git = (...args) => execFileSync("git", ["-C", repository, ...args], { env: gitEnvironment, encoding: "utf8" }).trimEnd();
  git("add", ".");
  git("-c", "user.name=World Map Test", "-c", "user.email=worldmap@example.invalid", "commit", "--quiet", "--no-gpg-sign", "-m", "검증 기준");
  const baseCommit = git("rev-parse", "HEAD");
  await writeFile(join(root, "review-base-commit"), baseCommit);
  const tasks = join(root, "tasks");
  await mkdir(tasks);
  await mkdir(join(project, ".worldmap"));
  await writeFile(join(project, ".worldmap", "repository.json"), JSON.stringify({ id: "photo-repo", path: repository }));
  const { environment, protocol } = await setupCodexFixture(root, after);
  const server = await startServer(project, environment, ["--codex-chat", "--tasks-dir", tasks]);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ baseURL: server.url, viewport: { width: 1560, height: 980 } });
  page.setDefaultTimeout(8000);
  await page.goto(server.url);
  const composer = page.getByRole("textbox", { name: "메시지" });
  const send = async text => {
    await composer.fill(text);
    await composer.press("Enter");
  };
  await page.locator("#base-map").waitFor();
  await page.locator("#chat-model:enabled").waitFor();
  const tab = page.url();
  await send("검색 입력 개선 계획을 작성해 줘.");
  await page.getByText("검색 입력 개선 계획을 작성했습니다.", { exact: true }).waitFor();
  await showTasks(page);
  const taskButton = page.getByRole("button", { name: "검색 입력 개선", exact: true });
  const review = page.getByRole("region", { name: "작업 계획", exact: true });
  let holdReview = true;
  await page.route("**/api/task?*", async route => {
    if (holdReview) await route.abort();
    else await route.continue();
  });
  await taskButton.click();
  await page.getByRole("heading", { name: "검색 입력 개선", level: 1 }).waitFor();
  await page.locator("#chat-main-thread").waitFor();
  await send("검토 전 구현 승인 확인");
  await page.getByText("가운데에서 최신 계획을 검토해 주세요.", { exact: true }).waitFor();
  const path = join(tasks, "search", "worldmap-task.json");
  holdReview = false;
  await atomicSave(path, await readFile(path, "utf8"));
  await review.getByText("마지막 입력 뒤 300ms를 기다립니다.", { exact: true }).waitFor();
  assert.deepEqual(await review.getByRole("heading", { level: 2 }).allTextContents(),
    ["변경 내용", "구현 방식", "선택 이유", "사용 예시", "완료 기준"]);
  const change = review.getByRole("region", { name: "변경 내용", exact: true });
  assert.ok(await change.getByRole("heading", { name: "작업 의도", exact: true }).isVisible());
  assert.ok(await change.getByText("입력할 때마다 발생하는 검색 요청을 줄입니다.", { exact: true }).isVisible());
  const method = review.getByRole("region", { name: "구현 방식", exact: true });
  assert.deepEqual(await method.locator("code").allTextContents(), ["Swift", "Combine", "debounce", "300ms"]);
  assert.ok(await method.getByRole("heading", { name: "기존 아키텍처에 미치는 영향", exact: true }).isVisible());
  assert.ok(await method.getByText("검색 모델이 검색 요청을 보낼 시점을 결정합니다.", { exact: true }).isVisible());
  const reason = review.getByRole("region", { name: "선택 이유", exact: true });
  assert.ok(await reason.getByText("입력 중 요청을 줄입니다.", { exact: true }).isVisible());
  const alternatives = reason.getByRole("region", { name: "검토한 대안", exact: true });
  const tables = alternatives.getByRole("table");
  const headers = async () => Promise.all((await tables.all()).map(table => table.getByRole("columnheader").allTextContents()));
  const wideGroups = [
    ["검토 기준", "대기 작업을 Task로 관리", "Combine debounce 채택안", "타이머 재설정"],
    ["검토 기준", "일정 간격으로 제한", "검색 버튼으로 실행"],
  ];
  await tables.nth(1).waitFor();
  assert.deepEqual(await headers(), wideGroups);
  assert.deepEqual(await alternatives.locator("thead th.task-review-choice").allTextContents(), ["Combine debounce 채택안"]);
  const first = tables.first();
  const criteriaBounds = await first.getByRole("columnheader", { name: "검토 기준", exact: true }).boundingBox();
  assert.ok(criteriaBounds && Math.abs(criteriaBounds.width - 108) < 1);
  assert.deepEqual(await first.getByRole("rowheader").allTextContents(),
    ["동작 방식", "아키텍처 영향", "장점", "단점", "트레이드오프"]);
  assert.deepEqual(await first.locator("td:nth-child(2)").allTextContents(), [
    "새 입력마다 대기를 취소하고 300ms 뒤에 마지막 검색어를 전달합니다.",
    "검색 모델이 현재 작업과 취소 시점을 관리합니다.",
    "대기와 검색을 한 작업으로 제어할 수 있습니다.",
    "모델 종료 시 작업 취소를 추가로 처리합니다.",
    "요청 수명을 직접 제어하려면 작업 상태와 취소 경로를 관리해야 합니다.",
  ]);
  const divider = page.locator("#chat-divider");
  const resizeChat = async offset => {
    const bounds = await divider.boundingBox();
    assert.ok(bounds);
    const x = bounds.x + bounds.width / 2;
    const y = bounds.y + bounds.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + offset, y, { steps: 4 });
    await page.mouse.up();
  };
  await resizeChat(-210);
  await tables.nth(2).waitFor();
  assert.deepEqual(await headers(), [
    ["검토 기준", "대기 작업을 Task로 관리", "Combine debounce 채택안"],
    ["검토 기준", "타이머 재설정", "일정 간격으로 제한"],
    ["검토 기준", "검색 버튼으로 실행"],
  ]);
  assert.equal(await alternatives.getByText("채택안", { exact: true }).count(), 1);
  assert.ok(await tables.evaluateAll(items => items.every(table => table.scrollWidth <= table.clientWidth)));
  await resizeChat(210);
  await tables.nth(2).waitFor({ state: "detached" });
  assert.deepEqual(await headers(), wideGroups);
  assert.ok(await review.getByText("입력할 때마다 타이머를 처음부터 맞춥니다.", { exact: true }).isVisible());
  assert.equal(await page.locator("#task-phases").isVisible(), false);
  assert.equal(await page.locator("#task-flow-views").isVisible(), false);
  const preparationPanel = page.getByRole("region", { name: "구현 준비" });
  assert.equal(await preparationPanel.count(), 0);
  const prepare = "/api/task-preparation?task=search&id=search";
  const prepared = () => page.request.get(prepare).then(response => response.json());
  const before = await prepared();
  const worktree = join(tasks, "search", "app");
  await assert.rejects(access(worktree), { code: "ENOENT" });

  await send("검색 대기를 300ms에서 500ms로 바꿔줘.");
  await page.getByText("검색 대기를 500ms로 바꿨습니다.", { exact: true }).waitFor();
  for (const text of ["마지막 입력 뒤 500ms를 기다립니다.", "고양이까지 입력하면 500ms 뒤에 한 번 검색합니다.",
    "500ms 안에 연속 입력하면 마지막 검색어만 요청합니다.",
    "새 입력마다 대기를 취소하고 500ms 뒤에 마지막 검색어를 전달합니다."]) {
    await review.getByText(text, { exact: true }).waitFor();
  }
  assert.doesNotMatch(await review.innerText(), /300ms/);
  assert.ok(await method.locator("code").filter({ hasText: "500ms" }).isVisible());
  assert.equal(page.url(), tab);
  assert.equal(JSON.parse(await readFile(path, "utf8")).initial, undefined);
  const afterSave = await prepared();
  assert.notEqual(afterSave.planVersion, before.planVersion);
  const outdated = await page.request.post(prepare, { data: { planVersion: before.planVersion }, headers: { Origin: server.url } });
  assert.equal(outdated.status(), 409);
  await assert.rejects(access(worktree), { code: "ENOENT" });
  await page.locator("#chat-working").waitFor({ state: "hidden" });

  const updatedPlan = await readFile(path, "utf8");
  const duplicateChoice = JSON.parse(updatedPlan);
  duplicateChoice.review.approach.alternatives[0].selected = true;
  assert.throws(() => parseTaskPlan(duplicateChoice), /채택안은 한 개만/);
  const incompleteOption = JSON.parse(updatedPlan);
  incompleteOption.review.approach.alternatives[0].architectureImpact = "";
  await atomicSave(path, JSON.stringify(incompleteOption));
  await review.getByText(/마지막 유효 미리보기.*검토한 대안\[0\]의 아키텍처 영향/).waitFor();
  assert.ok(await first.getByText("검색 모델이 현재 작업과 취소 시점을 관리합니다.", { exact: true }).isVisible());

  const unmarkedPlan = JSON.parse(updatedPlan);
  unmarkedPlan.review.approach.alternatives = unmarkedPlan.review.approach.alternatives.filter(option => !option.selected);
  await atomicSave(path, JSON.stringify(unmarkedPlan));
  await first.getByRole("columnheader", { name: "Swift Combine debounce 채택안", exact: true }).waitFor();
  assert.equal(await first.getByText("미기록", { exact: true }).count(), 3);

  const legacyPlan = JSON.parse(updatedPlan);
  delete legacyPlan.review.intent;
  delete legacyPlan.review.approach.architectureImpact;
  delete legacyPlan.review.approach.alternatives;
  await atomicSave(path, JSON.stringify(legacyPlan));
  await alternatives.waitFor({ state: "hidden" });
  assert.equal(await change.getByRole("heading", { name: "작업 의도", exact: true }).count(), 0);
  assert.equal(await method.getByRole("heading", { name: "기존 아키텍처에 미치는 영향", exact: true }).count(), 0);
  assert.ok(await review.getByText("마지막 입력 뒤 500ms를 기다립니다.", { exact: true }).isVisible());

  await atomicSave(path, "{");
  await review.getByText(/마지막 유효 미리보기/).waitFor();
  assert.ok(await review.getByText("마지막 입력 뒤 500ms를 기다립니다.", { exact: true }).isVisible());
  await atomicSave(path, updatedPlan);
  await review.getByText(/마지막 유효 미리보기/).waitFor({ state: "hidden" });

  const phasePath = join(tasks, "search", "worldmap-plan-search.json");
  const phasePlan = await readFile(phasePath, "utf8");
  const invalidRevision = JSON.parse(updatedPlan);
  invalidRevision.review.approach.method = "마지막 입력 뒤 600ms를 기다립니다.";
  await atomicSave(phasePath, "{");
  await atomicSave(path, JSON.stringify(invalidRevision));
  await review.getByText(/마지막 유효 미리보기.*worldmap-plan-search\.json/).waitFor();
  assert.match(await review.innerText(), /마지막 입력 뒤 500ms/);
  assert.doesNotMatch(await review.innerText(), /600ms/);
  await atomicSave(path, updatedPlan);
  await atomicSave(phasePath, phasePlan);
  await review.getByText(/마지막 유효 미리보기/).waitFor({ state: "hidden" });
  await send("이 변경을 이제 코드에 반영해 줘.");
  await page.locator("#chat-messages").getByText("이 작업의 전용 공간을 준비했습니다.", { exact: true }).waitFor();
  assert.equal(await preparationPanel.count(), 0);
  const approvals = (await protocol()).filter(event => event.method === "implementation-prepared");
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].planVersion, (await prepared()).planVersion);
  assert.ok(git("worktree", "list", "--porcelain").split("\n").includes("worktree " + worktree));
  assert.equal(git("status", "--porcelain"), "");
  t.diagnostic("Chrome " + browser.version() + "에서 후보 5개의 원래 순서, 3개와 2개 단위 묶음, 채택안 한 번 표시, 갱신과 기존 계획 및 승인 확인");
});

test("작업 대화의 구현 요청에서 검토한 계획으로 전용 작업 공간을 준비한다", { timeout: 35_000 }, async t => {
  const { root, project, repository, after } = await makeFixture(t);
  const git = (...args) => execFileSync("git", ["-C", repository, ...args], { env: gitEnvironment, encoding: "utf8" }).trimEnd();
  git("add", ".");
  git("-c", "user.name=World Map Test", "-c", "user.email=worldmap@example.invalid", "commit", "--quiet", "--no-gpg-sign", "-m", "검증 기준");
  const baseCommit = git("rev-parse", "HEAD");
  const { environment, protocol } = await setupCodexFixture(root, after);
  const tasks = join(root, "tasks");
  const folder = join(tasks, "photo");
  await mkdir(folder, { recursive: true });
  const config = join(project, ".worldmap");
  await mkdir(config);
  await writeFile(join(config, "repository.json"), JSON.stringify({ id: "photo-repo", path: repository }));
  const { task, phase } = photoPlan();
  task.workspaces[0].repositoryId = "photo-repo";
  task.implementation = [{ workspace: task.workspaces[0].id, baseCommit }];
  await writeFile(join(folder, "worldmap-task.json"), JSON.stringify(task));
  await writeFile(join(folder, task.phases[0].file), JSON.stringify(phase));
  const server = await startServer(project, environment, ["--codex-chat", "--tasks-dir", tasks]);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ baseURL: server.url });
  page.setDefaultTimeout(8_000);
  await page.goto(server.url);
  await showTasks(page);
  await page.getByRole("button", { name: task.title, exact: true }).click();
  const input = page.locator("#chat-input");
  const worktree = join(folder, task.workspaces[0].path);
  await page.locator("#chat-main-thread").waitFor();
  assert.equal(await page.getByRole("button", { name: "구현 승인", exact: true }).count(), 0);
  await input.fill("이 계획이 적절한지 검토해 줘.");
  await input.press("Enter");
  await page.getByText(`이 작업의 공통 계획은 ${task.title}입니다.`, { exact: true }).waitFor();
  await page.locator("#chat-working").waitFor({ state: "hidden" });
  await assert.rejects(access(worktree), { code: "ENOENT" });
  assert.equal((await protocol()).filter(event => event.method === "implementation-prepared").length, 0);
  const chat = page.locator("#chat-messages");
  await mkdir(worktree, { recursive: true });
  await input.fill("이 변경을 이제 코드에 반영해 줘.");
  await input.press("Enter");
  await chat.getByText(/이미 있는 폴더는 작업 공간으로 인수할 수 없습니다/).waitFor();
  await page.locator("#chat-working").waitFor({ state: "hidden" });
  assert.equal(await page.getByRole("region", { name: "구현 준비" }).count(), 0);
  await rm(worktree, { recursive: true });
  await input.fill("이 변경을 이제 코드에 반영해 줘.");
  await input.press("Enter");
  await chat.getByText("이 작업의 전용 공간을 준비했습니다.", { exact: true }).waitFor();
  const preparation = (await protocol()).filter(event => event.method === "implementation-prepared");
  assert.equal(preparation.length, 1);
  const view = await page.request.get(`/api/task-preparation?${new URLSearchParams({ task: "photo", id: task.id })}`);
  assert.equal((await view.json()).planVersion, preparation[0].planVersion);
  assert.equal(git("worktree", "list", "--porcelain").split("\n").includes("worktree " + worktree), true);
  assert.equal(git("status", "--porcelain"), "");
});

test("PR 연결을 갱신해도 이미 준비한 작업 공간을 유지한다", { timeout: 35_000 }, async t => {
  const { root, project, repository, after } = await makeFixture(t);
  const git = (...args) => execFileSync("git", ["-C", repository, ...args], { env: gitEnvironment, encoding: "utf8" }).trimEnd();
  git("add", ".");
  git("-c", "user.name=World Map Test", "-c", "user.email=worldmap@example.invalid", "commit", "--quiet", "--no-gpg-sign", "-m", "검증 기준");
  const baseCommit = git("rev-parse", "HEAD");
  const tasks = join(root, "tasks");
  const folder = join(tasks, "photo");
  await mkdir(folder, { recursive: true });
  const config = join(project, ".worldmap");
  await mkdir(config);
  await writeFile(join(config, "repository.json"), JSON.stringify({ id: "photo-repo", path: repository }));
  const { task, phase } = photoPlan();
  task.workspaces[0].repositoryId = "photo-repo";
  task.implementation = [{ workspace: task.workspaces[0].id, baseCommit }];
  await writeFile(join(folder, "worldmap-task.json"), JSON.stringify(task));
  await writeFile(join(folder, task.phases[0].file), JSON.stringify(phase));
  const server = await startServer(project, {}, ["--tasks-dir", tasks]);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ baseURL: server.url });
  page.setDefaultTimeout(8_000);
  await page.goto(server.url);
  await showTasks(page);
  await page.getByRole("button", { name: task.title, exact: true }).click();
  const worktree = join(folder, task.workspaces[0].path);
  const route = `/api/task-preparation?${new URLSearchParams({ task: "photo", id: task.id })}`;
  const { planVersion } = await (await page.request.get(route)).json();
  await page.getByRole("button", { name: "구현 승인", exact: true }).click();
  await page.getByText("전용 작업 공간이 준비됐습니다.", { exact: true }).waitFor();
  assert.equal((await (await page.request.get(route)).json()).planVersion, planVersion);
  assert.equal(git("worktree", "list", "--porcelain").split("\n").includes("worktree " + worktree), true);
  assert.equal(git("status", "--porcelain"), "");
  const { dev, ino } = await stat(folder);
  const legacy = createHash("sha256").update(JSON.stringify([folder, dev, ino]));
  for (const name of ["worldmap-task.json", task.phases[0].file]) {
    legacy.update(JSON.stringify([name, await readFile(join(folder, name), "utf8")]));
  }
  const records = join(project, ".worldmap", "workspace-preparation");
  const legacyRecord = join(records, legacy.digest("hex") + ".json");
  const currentRecord = join(records, planVersion + ".json");
  await rename(currentRecord, legacyRecord);
  assert.equal((await (await page.request.get(route)).json()).status, "ready");

  phase.changes[0].pullRequests = [{ repository: "apple/swift-algorithms", number: 202 }];
  const reordered = Object.fromEntries(Object.entries(phase).reverse());
  await atomicSave(join(folder, task.phases[0].file), JSON.stringify(reordered, null, 2));
  assert.deepEqual(await (await page.request.get(route)).json(), {
    planVersion, status: "ready",
    workspaces: [{ repository: basename(repository), path: task.workspaces[0].path, baseCommit }],
  });
  assert.deepEqual(JSON.parse(await readFile(currentRecord, "utf8")), { status: "ready" });
  phase.changes[0].reason = "다른 변경이 필요합니다.";
  await atomicSave(join(folder, task.phases[0].file), JSON.stringify(phase, null, 2));
  const revised = await (await page.request.get(route)).json();
  assert.notEqual(revised.planVersion, planVersion);
  assert.equal(revised.status, "review");
});

test("정리한 작업의 요약을 요청한 탭의 전체 지도에서만 표시한다", { timeout: 40_000 }, async (t) => {
  const { root, project, repository, after } = await makeFixture(t);
  const tasks = join(root, "tasks");
  const { environment } = await setupCodexFixture(root, after);
  await mkdir(tasks);
  const server = await startServer(project, environment, ["--codex-chat", "--tasks-dir", tasks]);
  after.push(() => server.stop());
  addRepository(server.url, repository);
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ baseURL: server.url, viewport: { width: 1440, height: 900 } });
  const other = await browser.newPage({ baseURL: server.url, viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(8_000);
  other.setDefaultTimeout(8_000);
  await page.goto(server.url);
  await other.goto(server.url);
  const registration = (await (await page.request.get("/api/group")).json()).repositories[0].repository;
  const folder = join(tasks, "photo");
  const remaining = join(tasks, "next");
  const change = "유효한 사진 크기 범위를 검사합니다.";
  const titles = ["사진 업로드 검사", "후속 작업"];
  for (const [index, path] of [folder, remaining].entries()) {
    await mkdir(path);
    await writeFile(join(path, "worldmap-plan-check.json"), JSON.stringify({ id: "check", summary: change, changes: [] }));
    await writeFile(join(path, "worldmap-task.json"), JSON.stringify({
      schemaVersion: 1, id: basename(path), title: titles[index], changesExistingBehavior: false,
      workspaces: [{ id: "swift", repositoryId: registration.id, path: "code/swift" }],
      initial: { entry: "start", steps: [{ id: "start", label: "사진 선택" }],
        targets: [{ id: "policy", kind: "existing", workspace: "swift", file: targetPath, name: policyDeclaration }] },
      phases: [{ id: "check", title: "크기 검사", file: "worldmap-plan-check.json" }],
    }));
  }
  const taskButton = (tab, index) => tab.getByRole("button", { name: titles[index], exact: true });
  for (const tab of [page, other]) {
    await showTasks(tab);
    await taskButton(tab, 0).click();
    await tab.locator("#chat-main-thread").waitFor();
  }
  const summary = page.locator("#task-completion-summary");
  const send = async text => {
    const response = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/api/chat") &&
      response.request().method() === "POST" && response.request().postDataJSON()?.text === text);
    const composer = page.locator("#chat-input");
    await composer.fill(text);
    await composer.press("Enter");
    const sent = await response;
    assert.equal(sent.status(), 200, await sent.text());
    return sent.request().postDataJSON().completion;
  };

  const declined = page.waitForResponse(response => new URL(response.url()).searchParams.has("completion") &&
    response.request().method() === "GET" && response.status() === 404);
  await send("검증 완료 신호만");
  await declined;
  const endpoint = await chatEndpoint(server, page);
  const status = request => page.request.get(`${endpoint.base}/api/chat?completion=${request}`,
    { headers: { Origin: endpoint.origin } });
  await page.getByText("검증용 완료 응답입니다.", { exact: true }).waitFor();
  assert.doesNotMatch(await page.locator("#chat-messages").innerText(), /worldmap-task-completed/);
  assert.equal(await summary.isVisible(), false);

  const accepted = await send("검증 병합과 정리");
  assert.deepEqual(await (await status(accepted)).json(), { status: "pending" });
  await taskButton(page, 1).click();
  await writeFile(join(root, "finish-task"), "");
  await other.locator("#base-map").waitFor();
  assert.equal(await other.locator("#task-completion-summary").isVisible(), false);
  assert.equal(await page.locator("#task-title").textContent(), titles[1]);
  await page.getByRole("button", { name: "전체 코드 지도", exact: true }).click();
  await summary.getByRole("heading", { name: "완료한 작업: " + titles[0] }).waitFor();
  await summary.getByText(change, { exact: true }).waitFor();
  await summary.getByText(policyDeclaration, { exact: true }).waitFor();
  await summary.getByText(targetPath, { exact: true }).waitFor();
  await taskButton(page, 0).waitFor({ state: "hidden" });
  await taskButton(page, 1).waitFor();
  await assert.rejects(stat(folder), { code: "ENOENT" });
  assert.equal((await stat(join(remaining, "worldmap-task.json"))).isFile(), true);

  const move = summary.getByRole("button", { name: "완료 요약 이동" });
  const resize = summary.getByRole("button", { name: "완료 요약 크기 조절" });
  const dismiss = summary.getByRole("button", { name: "완료 요약 닫기" });
  async function drag(handle, dx, dy) {
    const { x, y, width, height } = await handle.boundingBox();
    await page.mouse.move(x + width / 2, y + height / 2);
    await page.mouse.down();
    await page.mouse.move(x + width / 2 + dx, y + height / 2 + dy, { steps: 8 });
    await page.mouse.up();
  }

  const opened = await summary.boundingBox();
  await drag(resize, 24, 20);
  const initial = await summary.boundingBox();
  assert.deepEqual(initial, { ...opened, width: opened.width + 24, height: opened.height + 20 });
  await drag(summary.locator("h2"), -initial.x, -initial.y);
  const moved = await summary.boundingBox();
  const masthead = await page.locator(".masthead").boundingBox();
  const sidebar = await page.locator("#sidebar").boundingBox();
  assert.ok(moved.y < masthead.y + masthead.height && moved.x < sidebar.x + sidebar.width);
  assert.deepEqual([moved.width, moved.height], [initial.width, initial.height]);
  await dismiss.click({ trial: true });
  await drag(resize, 60, 48);
  const resized = await summary.boundingBox();
  assert.deepEqual([resized.width, resized.height], [moved.width + 60, moved.height + 48]);
  await move.press("ArrowDown");
  await resize.press("ArrowLeft");
  const adjusted = await summary.boundingBox();
  assert.deepEqual(adjusted, { ...resized, y: resized.y + 20, width: resized.width - 20 });
  await drag(summary.locator("h2"), 1_050, 0);
  const besideChat = await summary.boundingBox();
  assert.ok(besideChat.x >= (await page.locator("#chat").boundingBox()).x);
  await page.setViewportSize({ width: 320, height: 480 });
  await page.waitForFunction(() => {
    const { left, right, top, bottom } = document.getElementById("task-completion-summary").getBoundingClientRect();
    return left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight;
  });
  await dismiss.click({ trial: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await summary.waitFor();
  await page.waitForFunction(frame => {
    const { x, y, width, height } = document.getElementById("task-completion-summary").getBoundingClientRect();
    return x === frame.x && y === frame.y && width === frame.width && height === frame.height;
  }, besideChat);

  await page.getByRole("tab", { name: "파일 탐색기" }).click();
  await page.locator("#directory-list > li > details > summary").click();
  const search = page.getByRole("searchbox", { name: "기능 검색" });
  await search.fill(policyDeclaration);
  await search.press("Enter");
  const result = page.getByRole("list", { name: "기능 검색 결과" }).getByRole("button", { name: /PhotoSizePolicy.swift/ });
  await result.click();
  await page.locator("#world-map").getByRole("button", { name: policyDeclaration, exact: true })
    .and(page.locator(`[title$="${targetPath}:${targetLine}"]`)).click();
  const source = page.getByRole("dialog", { name: "코드 원문" });
  await source.getByText("return bytes > 0 && bytes <= maximumBytes", { exact: false }).waitFor();
  assert.equal(await summary.isVisible(), true);
  await dismiss.click();
  assert.equal(await summary.locator("ul li").count(), 0);
  assert.equal(await source.isVisible(), true);
  await source.getByRole("button", { name: "코드 창 닫기" }).click();
  await showTasks(page);
  await taskButton(page, 1).click();
  await rename(join(remaining, "worldmap-task.json"), join(root, "manually-moved.json"));
  await page.locator("#base-map").waitFor();
  assert.equal(await summary.isVisible(), false);
  assert.equal(await summary.locator("h2").textContent(), "");
});

test("웹 프로젝트 대화의 계획 저장 뒤 해당 작업에 전용 Codex 대화를 열고 이력을 다시 읽는다", { timeout: 45_000 }, async (t) => {
  const { root, project, after } = await makeWorkspace(t);
  const tasks = join(root, "tasks");
  await mkdir(tasks);
  const guide = [
    "### 첫 미리보기의 버전 1 파일 입력",
    "",
    "`worldmap-task.json`에는 `schemaVersion`, `workspaces`와 `changesExistingBehavior`를 기록합니다.",
    "세부 계획의 흐름 변경은 `changes`에 기록합니다.",
    "",
  ].join("\n");
  await writeFile(join(project, "plan-guide.md"), guide);
  await writeFile(join(project, "AGENTS.md"),
    "계획 요청에는 [공통 작성 안내](./plan-guide.md#첫-미리보기의-버전-1-파일-입력)를 따릅니다.\n");
  const { environment, protocol } = await setupCodexFixture(root, after);
  let server = await startServer(project, environment, ["--codex-chat", "--tasks-dir", tasks]);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8_000);
  let navigations = 0;
  page.on("framenavigated", (frame) => { if (frame === page.mainFrame()) navigations++; });
  await page.goto(server.url);
  const endpoint = await chatEndpoint(server, page);
  const independent = endpoint.base !== endpoint.origin;
  const proxy = await startEventStreamProxy(new URL(endpoint.base).origin, { retryInterval: 500 });
  after.unshift(() => proxy.stop());
  const chatRequest = (tab, connection = endpoint) => tab.request.get(connection.base + "/api/chat", {
    headers: { Origin: connection.origin },
  }).then(response => response.json());
  const retryNotices = [1, 2, 3, 4, 5].map(attempt => `재연결 중 (${attempt}/5)`);
  const recordChatNotices = async tab => {
    const recording = await tab.locator("#chat-scroll #chat-connection").evaluateHandle(element => {
      const notices = [];
      const observer = new MutationObserver(() => {
        const text = element.textContent;
        if (!text || text === notices.at(-1)) return;
        const { width, height } = element.getBoundingClientRect();
        if (width > 0 && height > 0 && getComputedStyle(element).visibility === "visible") notices.push(text);
      });
      observer.observe(element, { childList: true, characterData: true, subtree: true });
      return { notices, observer };
    });
    return async () => {
      try {
        return await recording.evaluate(({ notices, observer }) => {
          observer.disconnect();
          return notices;
        });
      } finally {
        await recording.dispose();
      }
    };
  };
  assert.equal(await page.getByRole("heading", { name: "프로젝트 대화" }).isVisible(), true);
  const palette = await page.evaluate(() => [".map", ".masthead", "#sidebar", "#chat"].map(selector => {
    const { backgroundColor, color } = getComputedStyle(document.querySelector(selector));
    return [backgroundColor, color];
  }));
  assert.deepEqual(palette, [
    ["rgb(15, 15, 16)", "rgb(208, 209, 215)"], ["rgb(15, 15, 16)", "rgb(208, 209, 215)"],
    ["rgb(21, 21, 23)", "rgb(208, 209, 215)"], ["rgb(21, 21, 23)", "rgb(208, 209, 215)"],
  ]);
  const chatWidth = () => page.locator("#chat").evaluate(panel => panel.clientWidth);
  const mapWidth = () => page.locator(".map").evaluate(map => map.clientWidth);
  const left = page.getByRole("button", { name: "탐색", exact: true });
  const right = page.getByRole("button", { name: "대화", exact: true });
  const buttonColors = (button) => button.evaluate(element => {
    const { color, backgroundColor, borderTopColor } = getComputedStyle(element);
    return { color, backgroundColor, borderTopColor };
  });
  const openColors = await Promise.all([left, right].map(buttonColors));
  assert.equal(await page.getByRole("button", { name: /^(탐색|대화) 닫기$/ }).count(), 0);
  const sidebar = page.locator("#sidebar");
  const sidebarWidth = () => sidebar.evaluate(panel => panel.clientWidth);
  const sidebarSeparator = page.getByRole("separator", { name: "탐색 패널 폭" });
  const separator = page.getByRole("separator", { name: "대화 패널 폭" });
  const startDrag = async (handle) => {
    const edge = await handle.boundingBox();
    await page.mouse.move(edge.x + edge.width / 2, edge.y + 30);
    await page.mouse.down();
    return { x: edge.x + edge.width / 2, y: edge.y + 30 };
  };
  const startWidth = await chatWidth();
  const edge = await separator.boundingBox();
  await page.mouse.move(edge.x + 3, edge.y + 30);
  await page.mouse.down();
  await page.mouse.move(edge.x - 50, edge.y + 30);
  await page.mouse.up();
  const expandedWidth = await chatWidth();
  assert.ok(expandedWidth > startWidth);
  await separator.press("ArrowRight");
  const smallerWidth = await chatWidth();
  assert.ok(smallerWidth < expandedWidth);
  const originalMapWidth = await mapWidth();
  assert.equal(await right.isVisible(), true);
  assert.equal(await left.getAttribute("aria-expanded"), "true");
  assert.equal(await right.getAttribute("aria-expanded"), "true");
  const rightDrag = await startDrag(separator);
  await page.mouse.move(page.viewportSize().width - 75, rightDrag.y);
  assert.ok(await chatWidth() < 100);
  assert.equal(await page.locator("#chat").isVisible(), true);
  await page.mouse.move(page.viewportSize().width - 1, rightDrag.y);
  await page.mouse.up();
  assert.equal(await page.locator("#chat").isVisible(), false);
  assert.equal(await right.getAttribute("aria-expanded"), "false");
  assert.equal(await right.evaluate(button => document.activeElement === button), true);
  const leftWidth = await sidebarWidth();
  const leftDrag = await startDrag(sidebarSeparator);
  await page.mouse.move(1, leftDrag.y);
  await page.mouse.up();
  assert.equal(await sidebar.isVisible(), false);
  assert.equal(await left.evaluate(button => document.activeElement === button), true);
  assert.deepEqual(await Promise.all([left, right].map(buttonColors)), openColors);
  assert.ok(await mapWidth() > originalMapWidth);
  await left.click();
  assert.equal(await left.getAttribute("aria-expanded"), "true");
  assert.equal(await sidebarWidth(), leftWidth);
  await right.click();
  assert.equal(await chatWidth(), smallerWidth);
  await right.click();
  assert.equal(await page.locator("#chat").isVisible(), false);
  await right.click();
  await sidebarSeparator.press("ArrowRight");
  assert.ok(await sidebarWidth() > leftWidth);
  await sidebarSeparator.press("Home");
  await sidebar.waitFor({ state: "hidden" });
  await left.click();
  const desktop = page.viewportSize();
  await page.setViewportSize({ width: 720, height: 660 });
  await page.locator("#chat").waitFor({ state: "hidden" });
  await left.click();
  await page.locator("#sidebar").waitFor();
  await right.click();
  await page.locator("#sidebar").waitFor({ state: "hidden" });
  await page.locator("#chat").waitFor();
  const narrowDrag = await startDrag(separator);
  await page.mouse.move(page.viewportSize().width - 1, narrowDrag.y);
  await page.mouse.up();
  await page.locator("#chat").waitFor({ state: "hidden" });
  await right.waitFor();
  await page.setViewportSize(desktop);
  await separator.waitFor();
  const resetDrag = await startDrag(separator);
  await page.mouse.move(resetDrag.x + await chatWidth() - startWidth, resetDrag.y);
  await page.mouse.up();
  assert.equal(await chatWidth(), startWidth);
  assert.equal(await (await page.request.post(endpoint.base + "/api/chat", {
    headers: { Origin: "http://127.0.0.1:1" }, data: { action: "open" },
  })).status(), 403);
  if (independent) {
    const unauthorized = new URL(endpoint.base);
    unauthorized.pathname = "/0".padEnd(65, "0") + "/api/chat";
    const blocked = await page.request.get(unauthorized.toString(), { headers: { Origin: endpoint.origin } });
    assert.equal(blocked.status(), 403);
    assert.equal(blocked.headers()["access-control-allow-origin"], undefined);
    const crossOrigin = await page.request.get(endpoint.base + "/api/chat", { headers: { Origin: "http://127.0.0.1:1" } });
    assert.equal(crossOrigin.status(), 403);
    assert.equal(crossOrigin.headers()["access-control-allow-origin"], undefined);
  }
  const text = "사진을 고른 뒤 크기를 검사하는 계획을 작성해 줘.";
  const composer = page.getByRole("textbox", { name: "메시지", exact: true });
  const initialHeight = await composer.evaluate(input => input.offsetHeight);
  assert.equal(await page.getByRole("button", { name: "보내기", exact: true }).count(), 0);
  await composer.fill("조합 확인");
  await composer.dispatchEvent("keydown", { key: "Enter", isComposing: true, bubbles: true });
  await composer.press("End");
  await composer.press("Shift+Enter");
  assert.equal(await composer.inputValue(), "조합 확인\n");
  assert.ok(await composer.evaluate(input => input.offsetHeight) > initialHeight);
  await composer.fill(text);
  await composer.press("Enter");
  await page.getByText("계획 파일 작성에 승인이 필요합니다.", { exact: true }).waitFor();
  const approval = page.getByRole("heading", { name: "파일 변경 승인" });
  await approval.waitFor();
  await page.waitForFunction(height => {
    const input = document.getElementById("chat-input");
    return input.value === "" && input.offsetHeight === height;
  }, initialHeight);
  const bounds = await page.evaluate(() => ({ viewport: innerHeight, document: document.documentElement.scrollHeight,
    composer: document.querySelector("#chat-form").getBoundingClientRect().bottom,
    chatContent: document.querySelector("#chat-scroll").scrollHeight,
    chatViewport: document.querySelector("#chat-scroll").clientHeight,
  }));
  assert.ok(bounds.composer <= bounds.viewport && bounds.document === bounds.viewport);
  assert.ok(bounds.chatContent <= bounds.chatViewport + 2);
  await page.getByRole("button", { name: "승인 대기", exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "거절", exact: true }).isVisible(), true);
  assert.equal(await page.getByRole("button", { name: /이 대화에서 같은 범위/ }).count(), 0);
  const firstCard = page.locator(".chat-approval[data-pending='true']");
  assert.deepEqual(await firstCard.locator(".chat-approval-actions button").allTextContents(), ["허용", "거절"]);
  assert.equal(await firstCard.locator(".chat-approval-reason").evaluate(reason => reason.scrollHeight > reason.clientHeight), true);
  await firstCard.getByText("변경 대상 파일 2개 / " + join(tasks, "photo"), { exact: true }).waitFor();
  const filePaths = firstCard.locator("pre").filter({ hasText: /photo\/worldmap-plan-check\.json/u });
  assert.equal(await filePaths.isVisible(), false);
  await firstCard.locator("summary").getByText("상세 보기", { exact: true }).click();
  await filePaths.waitFor();
  assert.match(await filePaths.textContent(), /photo\/worldmap-task\.json/u);
  const chat = () => chatRequest(page);
  const firstApproval = (await chat()).approvals[0].id;
  assert.equal(await page.getByRole("button", { name: "사진 크기 검사" }).count(), 0);
  await page.getByRole("button", { name: "허용", exact: true }).click();
  await page.getByText("사진 크기 검사 계획을 저장했습니다.", { exact: true }).waitFor();
  await approval.waitFor({ state: "hidden" });

  const another = await browser.newPage();
  if (independent) {
    const chatOrigin = new URL(endpoint.base).origin;
    await another.addInitScript(({ chatOrigin, proxyOrigin }) => {
      const Native = window.EventSource;
      window.EventSource = class extends Native {
        constructor(value, init) {
          const url = new URL(value, location.href);
          super(url.origin === chatOrigin ? proxyOrigin + url.pathname : value, init);
        }
      };
    }, { chatOrigin, proxyOrigin: proxy.url });
  }
  await another.goto(independent ? server.url : proxy.url);
  await Promise.all([page, another].map(showTasks));
  await Promise.all([page, another].map((tab) => tab.getByRole("button", { name: "사진 크기 검사", exact: true }).click()));
  await page.getByRole("button", { name: "현재 구현 보기", exact: true }).click();
  await page.getByText(/작업 대화에서 계획에 비교할 저장소와 기준 코드를 연결해 달라고 요청/).waitFor();
  await page.getByRole("button", { name: "예정 흐름 보기", exact: true }).click();
  await page.getByRole("heading", { name: "사진 크기 검사", level: 2, exact: true }).waitFor();
  await page.getByRole("button", { name: "GPT-6-Luna medium", exact: true }).waitFor();
  await page.getByText("Main [default]", { exact: true }).waitFor();
  await page.getByText("weekly 43% left", { exact: true }).waitFor();
  await page.getByText("기준 초과 →", { exact: true }).waitFor();
  assert.equal(await page.locator("#chat-messages").getByText(text, { exact: true }).count(), 0);
  assert.equal(await page.getByText("사진 크기 검사 계획을 저장했습니다.", { exact: true }).count(), 0);
  await page.locator("#chat-model").click();
  const modelPicker = page.getByRole("dialog", { name: "대화 모델" });
  await modelPicker.getByRole("combobox", { name: "모델", exact: true }).selectOption({ label: "GPT-6.2-Sol" });
  assert.equal(await modelPicker.locator("option[value=hidden]").count(), 0);
  await modelPicker.getByRole("combobox", { name: "추론 강도" }).selectOption("xhigh");
  await modelPicker.getByRole("button", { name: "적용", exact: true }).click();
  await page.getByRole("button", { name: "GPT-6.2-Sol xhigh / 다음 요청", exact: true }).waitFor();
  await composer.fill("지금 열린 계획을 알려 줘.");
  await composer.press("Enter");
  await page.getByText(/작업 중 [1-9]\d*초/).waitFor();
  const taskResponse = "이 작업의 공통 계획은 사진 크기 검사입니다.";
  await page.getByText("사진 크기 검사 계획 확인 중", { exact: true }).waitFor();
  await page.getByText(taskResponse, { exact: true }).waitFor();
  await page.getByText(/작업 완료, 3초 소요, \d\d:\d\d 종료/).waitFor();
  await page.getByRole("button", { name: "GPT-6.2-Sol xhigh", exact: true }).waitFor();
  await page.getByText("Context 25% used", { exact: true }).waitFor();
  assert.equal(await page.locator(".chat-metadata").getByText(/5시간|5h/).count(), 0);
  const statusRows = await page.locator(".chat-metadata > :not([hidden])").evaluateAll(elements => elements.map(element => {
    const { top, height } = element.getBoundingClientRect();
    return top + height / 2;
  }));
  assert.equal(statusRows.length, 5);
  assert.ok(Math.max(...statusRows) - Math.min(...statusRows) < 1,
    JSON.stringify(await page.locator(".chat-metadata").evaluate(row => ({
      width: row.clientWidth, items: [...row.children].filter(item => !item.hidden).map(item => ({
        id: item.id, width: item.getBoundingClientRect().width,
      })),
    }))));
  const activity = page.locator(".chat-detail summary").filter({ hasText: "사진 크기 검사 계획 확인" });
  await activity.waitFor();
  const detail = activity.locator("..");
  assert.equal(await detail.evaluate(element => element.open), false);
  await activity.click();
  assert.equal(await detail.evaluate(element => element.open), true);
  assert.ok(await detail.locator("pre").textContent().then(output => output.includes("검증용 출력")));
  await activity.click();
  assert.equal(await page.locator("#chat-messages strong").count(), 0);
  const folder = join(tasks, "photo");
  const files = await readdir(folder);
  const binding = files.filter((file) => /^worldmap-codex-.*\.json$/.test(file));
  assert.equal(binding.length, 1);
  const saved = JSON.parse(await readFile(join(folder, binding[0]), "utf8"));
  assert.equal(JSON.parse(await readFile(join(folder, "worldmap-task.json"), "utf8")).changesExistingBehavior, true);
  assert.deepEqual(Object.keys(saved).sort(), ["currentThreadId", "schemaVersion", "taskId", "threadIds"]);
  assert.equal(saved.taskId, "photo");
  assert.equal(saved.threadIds.length, 1);
  assert.equal(await page.locator("#chat-messages").getByText("지금 열린 계획을 알려 줘.", { exact: true }).count(), 1);
  const taskHistoryReads = async () => (await protocol()).filter(({ method, threadId }) =>
    method === "thread/turns/list" && threadId === saved.currentThreadId).length;
  const beforeReload = await taskHistoryReads();
  await another.reload();
  await showTasks(another);
  await another.getByRole("button", { name: "사진 크기 검사", exact: true }).click();
  await another.getByText(taskResponse, { exact: true }).waitFor();
  await another.locator(".chat-detail summary").getByText("사진 크기 검사 계획 확인", { exact: true }).waitFor();
  assert.ok(await taskHistoryReads() > beforeReload, "새로 열린 브라우저에서 같은 작업의 저장 이력을 조회해야 한다");
  assert.equal(await another.getByText(taskResponse, { exact: true }).count(), 1);

  const taskComposer = page.getByRole("textbox", { name: "메시지" });
  await taskComposer.fill("연결이 끊기는 동안 이 요청을 마쳐 줘.");
  await taskComposer.press("Enter");
  await another.locator("#chat-working").waitFor();
  const draft = another.getByRole("textbox", { name: "메시지" });
  const connection = another.locator("#chat-scroll #chat-connection");
  await draft.fill("전송하지 않은 초안");
  const interruptedNotices = await recordChatNotices(another);
  proxy.interrupt();
  await connection.waitFor();
  assert.ok((await interruptedNotices()).includes(retryNotices[0]));
  await another.locator("#chat-working").waitFor({ state: "hidden" });
  assert.equal(await draft.inputValue(), "전송하지 않은 초안");
  assert.equal(await another.getByText(taskResponse, { exact: true }).count(), 1);
  await page.getByText(taskResponse, { exact: true }).nth(1).waitFor();
  const beforeRestore = await taskHistoryReads();
  proxy.restore();
  await another.getByText(taskResponse, { exact: true }).nth(1).waitFor();
  assert.equal(await another.getByText(taskResponse, { exact: true }).count(), 2);
  assert.ok(await taskHistoryReads() > beforeRestore, "열린 작업의 이벤트 연결이 복구되면 저장 이력을 조회해야 한다");
  await connection.waitFor({ state: "hidden" });
  assert.equal(await draft.inputValue(), "전송하지 않은 초안");

  const failedConnectionNotices = await recordChatNotices(another);
  proxy.interrupt({ reject: true });
  const connectionFailure = "연결할 수 없습니다. 네트워크 상태를 확인한 뒤 새로고침해 주세요.";
  await another.locator("#chat-scroll").getByText(connectionFailure, { exact: true }).waitFor();
  assert.deepEqual(await failedConnectionNotices(), [...retryNotices, connectionFailure]);
  assert.equal(await another.getByText(/재연결 중/).count(), 0);
  assert.equal(await another.getByRole("button", { name: "대화 다시 연결" }).count(), 0);
  assert.equal(await draft.inputValue(), "전송하지 않은 초안");
  assert.equal(await another.getByText(taskResponse, { exact: true }).count(), 2);
  const refreshedGraph = independent ? undefined : another.waitForResponse(response => response.url() === proxy.url + "/api/group" && response.ok());
  proxy.restore();
  await refreshedGraph;
  assert.equal(await connection.textContent(), connectionFailure);

  await page.getByRole("button", { name: "전체 코드 지도" }).click();
  await page.getByText("사진 크기 검사 계획을 저장했습니다.", { exact: true }).waitFor();
  assert.equal(await page.getByText(taskResponse, { exact: true }).count(), 0);
  await composer.fill("다음 승인 요청을 확인해 줘.");
  await composer.press("Enter");
  await page.getByRole("heading", { name: "명령 실행 승인" }).waitFor();
  await page.locator("#chat-messages").getByText("명령 실행 승인 대기", { exact: true }).waitFor();
  const secondCard = page.locator(".chat-approval[data-pending='true']");
  assert.deepEqual(await secondCard.locator(".chat-approval-disclosures > details > summary").allTextContents(), [
    "상세 보기", "다른 선택지",
  ]);
  assert.equal(await secondCard.locator(".chat-approval-disclosures details[open]").count(), 0);
  assert.deepEqual(await secondCard.locator(":scope > :last-child button").allTextContents(), ["허용", "거절"]);
  const longCommand = secondCard.locator("pre").filter({ hasText: "합성 계획 JSON 항목" });
  assert.equal(await longCommand.isVisible(), false);
  assert.equal(await secondCard.getByRole("button", { name: "명령 허용 규칙 추가", exact: true }).isVisible(), false);
  await secondCard.getByText("다른 선택지", { exact: true }).click();
  await secondCard.getByRole("button", { name: "이 대화에서 같은 범위 허용", exact: true }).waitFor();
  const rawRule = secondCard.locator("li details pre");
  assert.equal(await rawRule.isVisible(), false);
  await secondCard.getByText("규칙 보기", { exact: true }).click();
  await rawRule.waitFor();
  assert.deepEqual(JSON.parse(await rawRule.textContent()), ["node", "합성 경로 보정"]);
  await secondCard.locator("summary").getByText("상세 보기", { exact: true }).click();
  assert.ok(await longCommand.evaluate(command => command.scrollHeight > command.clientHeight));
  const secondApproval = (await chat()).approvals[0].id;
  assert.notEqual(secondApproval, firstApproval);
  const past = await page.request.post(endpoint.base + "/api/chat", {
    headers: { Origin: endpoint.origin }, data: { action: "answer", request: firstApproval, choice: 0 },
  });
  assert.equal(past.status(), 409);
  assert.equal((await chat()).approvals[0].id, secondApproval);
  await another.reload();
  await another.getByRole("heading", { name: "명령 실행 승인" }).waitFor();
  const recovered = await chatRequest(another);
  assert.equal(recovered.approvals[0].id, secondApproval);
  assert.deepEqual(recovered.approvals[0].choices, (await chat()).approvals[0].choices);
  await another.getByRole("button", { name: "허용", exact: true }).click();
  await page.getByText("추가 승인 요청을 확인했습니다.", { exact: true }).waitFor();
  assert.equal(navigations, 1);

  let expectedTurns = 4;
  let expectedApprovals = 2;
  if (independent) {
    await composer.fill("World Map 종료 전에 승인을 요청해 줘.");
    await composer.press("Enter");
    await approval.waitFor();
    const pendingBeforeStop = (await chat()).approvals[0];
    await server.stop();
    await assert.rejects(page.request.get(endpoint.origin + "/api/group"));
    await page.locator("#map-connection").waitFor();
    assert.equal((await chat()).approvals[0].id, pendingBeforeStop.id);
    await page.getByRole("button", { name: "허용", exact: true }).click();
    await page.getByText("추가 승인 요청을 확인했습니다.", { exact: true }).nth(1).waitFor();
    const withoutMap = "World Map 서버 종료 뒤 새 메시지입니다.";
    await composer.fill(withoutMap);
    await composer.press("Enter");
    await approval.waitFor();
    await page.getByRole("button", { name: "허용", exact: true }).click();
    await page.getByText("추가 승인 요청을 확인했습니다.", { exact: true }).nth(2).waitFor();
    assert.equal(await page.getByText(withoutMap, { exact: true }).count(), 1);
    assert.equal(await page.getByText(/재연결 중/).count(), 0);
    assert.equal(navigations, 1);
    expectedTurns += 2;
    expectedApprovals += 2;
  } else await server.stop();

  const reopened = await browser.newPage();
  server = await startServer(project, environment, ["--codex-chat"]);
  await reopened.goto(server.url);
  if (independent) {
    assert.equal(server.url, endpoint.origin);
    await page.locator("#map-connection").waitFor({ state: "hidden" });
    assert.equal(navigations, 1);
    assert.equal(await page.getByText("World Map 서버 종료 뒤 새 메시지입니다.", { exact: true }).count(), 1);
    const nextEndpoint = await chatEndpoint(server, reopened);
    assert.equal(new URL(nextEndpoint.base).origin, new URL(endpoint.base).origin);
    assert.equal((await protocol()).filter(({ method }) => method === "app-start").length, 1);
    await reopened.getByText("World Map 서버 종료 뒤 새 메시지입니다.", { exact: true }).waitFor();
  }
  await writeFile(join(root, "history-once"), "");
  await showTasks(reopened);
  const historyNotices = await recordChatNotices(reopened);
  await reopened.getByRole("button", { name: "사진 크기 검사", exact: true }).click();
  const restoredResponses = reopened.getByText(taskResponse, { exact: true });
  await restoredResponses.nth(1).waitFor();
  assert.equal(await restoredResponses.count(), 2);
  await reopened.locator("#chat-connection").waitFor({ state: "hidden" });
  assert.ok((await historyNotices()).includes(retryNotices[0]));
  const wire = await protocol();
  const started = wire.filter(({ method }) => method === "thread/start");
  assert.deepEqual(started.map(({ cwd }) => cwd), ["project", "tasks/photo"]);
  assert.notEqual(started[0].threadId, started[1].threadId);
  assert.equal(started[1].threadId, saved.currentThreadId);
  for (const { threadId, cwd } of started) {
    const instruction = wire.filter(event => event.method === "thread/inject_items" && event.threadId === threadId);
    assert.deepEqual(instruction, [{ method: "thread/inject_items", threadId, includesFlow: false, includesProjectFlow: cwd === "project" }]);
    assert.ok(wire.indexOf(instruction[0]) < wire.findIndex(event => event.method === "turn/start" && event.threadId === threadId));
  }
  assert.deepEqual(wire.find(({ method, model }) => method === "turn/start" && model), {
    method: "turn/start", threadId: saved.currentThreadId, text: "지금 열린 계획을 알려 줘.",
    model: "gpt-6.2-sol", effort: "xhigh",
  });
  assert.deepEqual(wire.find(({ method }) => method === "approval"), {
    method: "approval", threadId: started[0].threadId, decision: "accept",
  });
  if (!independent) assert.ok(wire.some(({ method, threadId, cwd }) => method === "thread/resume" &&
    threadId === saved.currentThreadId && cwd === "tasks/photo"));
  assert.ok(wire.some(({ method, threadId }) => method === "thread/turns/list" && threadId === saved.currentThreadId));
  assert.equal(wire.filter(({ method }) => method === "turn/start").length, expectedTurns);
  assert.equal(wire.filter(({ method }) => method === "approval").length, expectedApprovals);

  await server.stop();
  if (independent) {
    const owned = (await protocol()).find(({ method }) => method === "app-start");
    process.kill(owned.pid, "SIGTERM");
    // 종료한 테스트용 서버의 기존 브라우저 연결이 닫힐 때까지 기다린다.
    await reopened.getByText(/재연결 중|연결할 수 없습니다/).first().waitFor();
  }
  await writeFile(join(root, "resume-fail"), "");
  server = await startServer(project, environment, ["--codex-chat"]);
  await reopened.goto(server.url);
  await showTasks(reopened);
  const failedResumeNotices = await recordChatNotices(reopened);
  await reopened.getByRole("button", { name: "사진 크기 검사", exact: true }).click();
  const resumeFailure = "저장된 Codex 대화를 재개할 수 없습니다.";
  await reopened.locator("#chat-scroll").getByText(resumeFailure, { exact: true }).waitFor();
  assert.deepEqual(await failedResumeNotices(), [...retryNotices, resumeFailure]);
  const newChat = reopened.getByRole("button", { name: "새 대화 열기", exact: true });
  await newChat.waitFor();
  const failedResume = (await protocol()).filter(({ method, refused }) => method === "thread/resume" && refused);
  assert.equal(failedResume.length, 6);
  assert.ok(failedResume.every(({ threadId }) => threadId === saved.currentThreadId));
  assert.equal((await protocol()).filter(({ method }) => method === "thread/start").length, 2);
  await newChat.click();
  await reopened.locator("#chat-main-thread").waitFor();
  await reopened.locator("#chat-connection").waitFor({ state: "hidden" });
  const startedAfterRecovery = (await protocol()).filter(({ method }) => method === "thread/start");
  assert.equal(startedAfterRecovery.length, 3);
  assert.equal(startedAfterRecovery[2].cwd, "tasks/photo");
  assert.notEqual(startedAfterRecovery[2].threadId, saved.currentThreadId);
  assert.equal((await protocol()).filter(({ method }) => method === "turn/start").length, expectedTurns);
});

const photoSource = (body) => `struct PhotoUpload {
  static func send(bytes: Int) {
${body}
  }
  static func selectPhoto() {}
  static func upload(bytes: Int) {}
  static func showTooLarge() {}
  static func showSizeWarning() {}
}

enum PhotoSizePolicy {
  static func acceptsFile(bytes: Int) -> Bool { bytes <= 10_000_000 }
}
`;
const selection = "    selectPhoto()";
const upload = "    upload(bytes: bytes)";
const sizeCheck = (method) => [
  selection, "    guard PhotoSizePolicy.acceptsFile(bytes: bytes) else {", `      ${method}()`, "      return", "    }", upload,
].join("\n");
const photoDeclaration = "PhotoUpload.send(bytes:)";
const photoCondition = "PhotoSizePolicy.acceptsFile(bytes:)";

function destinations(diagram, from) {
  const id = diagram.steps.find(({ label }) => label === from)?.id;
  assert.ok(id !== undefined, from);
  return diagram.links.filter((link) => link.from === id)
    .map(({ condition, to }) => [condition, diagram.steps.find(({ id }) => id === to).label]);
}

test("Swift 흐름은 조건부 호출과 반환을 잇고 해석 범위 밖의 실행을 이어 붙이지 않는다", async () => {
  const source = photoSource([
    selection, "    if bytes > 0 {", upload, "    } else if bytes == 0 {",
    "      showTooLarge()", "      return", "    } else {", "      return", "    }",
    "    showTooLarge(otherCall())", "    hiddenAfterCall()",
  ].join("\n"));
  const graph = await analyzeSwiftFlow(source, photoDeclaration);
  assert.deepEqual(destinations(graph, "bytes > 0"), [["참", "upload(bytes:)"], ["거짓", "bytes == 0"]]);
  assert.deepEqual(destinations(graph, "bytes == 0"), [["참", "showTooLarge()"], ["거짓", "반환으로 종료"]]);
  assert.deepEqual(destinations(graph, "showTooLarge()"), [["정상 반환 뒤", "반환으로 종료"]]);
  assert.deepEqual(destinations(graph, "upload(bytes:)"), [["정상 반환 뒤", "이후 흐름 확인 필요"]]);
  assert.match(graph.steps.find(({ label }) => label === "upload(bytes:)").unresolved, /호출 내부/);
  assert.ok(!graph.steps.some(({ label }) => /hiddenAfterCall/.test(label)));
  await assert.rejects(analyzeSwiftFlow(photoSource("    @@@"), photoDeclaration), /문법 오류/);
  await assert.rejects(analyzeSwiftFlow(source, "PhotoUpload.missing()"), /하나로 확인/);
});

test("작업 대화에서 명시적으로 그래프를 요청하면 등록 저장소 기준을 열고 재연결해도 복원한다", { timeout: 45_000 }, async (t) => {
  const { root, project, after } = await makeWorkspace(t);
  const repository = join(root, "repo");
  const tasks = join(root, "tasks");
  const folder = join(tasks, "photo");
  const worktree = join(folder, "code", "app");
  const file = "Sources/PhotoUpload.swift";
  await mkdir(dirname(join(repository, file)), { recursive: true });
  await mkdir(dirname(worktree), { recursive: true });
  const baseText = photoSource([selection, upload].join("\n"));
  await writeFile(join(repository, file), baseText);
  const git = (...args) => execFileSync("git", ["-C", repository, ...args], { env: gitEnvironment, stdio: "pipe" });
  git("init", "--quiet");
  git("add", file);
  git("-c", "user.name=World Map Test", "-c", "user.email=worldmap@example.invalid",
    "commit", "--quiet", "--no-gpg-sign", "-m", "검증 기준");
  git("worktree", "add", "--quiet", "--detach", worktree);

  const { environment, protocol } = await setupCodexFixture(root, after);
  let server = await startServer(project, environment, ["--codex-chat", "--tasks-dir", tasks]);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ baseURL: server.url });
  page.setDefaultTimeout(8_000);
  let navigations = 0;
  page.on("framenavigated", (frame) => { if (frame === page.mainFrame()) navigations++; });
  await page.goto(server.url);
  const registered = await page.request.post("/api/repository", {
    headers: { Origin: server.url }, data: { path: repository },
  });
  assert.equal(registered.status(), 201);
  const { repository: { id } } = await registered.json();
  await page.getByRole("region", { name: "코드 그래프" }).waitFor();
  const baseGraph = () => page.request.get("/api/graph").then((response) => response.json());
  const original = await baseGraph();
  const { task, phase } = photoPlan();
  task.workspaces[0].repositoryId = id;
  task.workspaces[0].flowBasis = (await publishedFlow(page, id, file, photoDeclaration)).flowBasis;
  const common = join(folder, "worldmap-task.json");
  const plan = join(folder, "worldmap-plan-limit.json");
  const agentLocator = taskFlowRequestPath(project, task.id);
  const place = { task: task.id, workspace: "app", file, declaration: photoDeclaration };
  await writeFile(plan, JSON.stringify(phase));
  await writeFile(common, JSON.stringify(task));
  const toggle = page.getByRole("button", { name: "대화", exact: true });
  if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
  await showTasks(page);
  const chatOpened = page.waitForResponse(response => response.ok() && response.request().method() === "POST" &&
    new URL(response.url()).pathname.endsWith("/api/chat") && new URL(response.url()).searchParams.get("id") === task.id);
  await page.getByRole("button", { name: task.title, exact: true }).click();
  await chatOpened;
  const plannedFlow = page.locator("#task-flow");
  await plannedFlow.getByText("기준 초과 →", { exact: true }).waitFor();

  const composer = page.getByRole("textbox", { name: "메시지" });
  await composer.fill("이 작업의 계획을 설명해 줘.");
  await composer.press("Enter");
  await page.getByText("이 작업의 공통 계획은 사진 크기 검사입니다.", { exact: true }).waitFor();
  await page.locator("#chat-working").waitFor({ state: "hidden" });
  assert.ok(await plannedFlow.isVisible());
  await assert.rejects(access(agentLocator), { code: "ENOENT" });
  const question = "지금 코드에서 사진 용량이 한도를 넘으면 어떻게 돼?";
  await composer.fill(question);
  await composer.press("Enter");
  await page.getByText(question, { exact: true }).waitFor();
  await page.getByText("현재 코드는 사진을 선택한 뒤 업로드합니다.", { exact: true }).waitFor();
  await page.locator("#chat-working").waitFor({ state: "hidden" });
  assert.ok(await plannedFlow.isVisible());
  await assert.rejects(access(agentLocator), { code: "ENOENT" });
  const graphRequest = "그 흐름을 그래프로 보여 줘.";
  await composer.fill(graphRequest);
  await composer.press("Enter");
  await page.getByText("중앙에 현재 구현 흐름을 표시했습니다.", { exact: true }).waitFor();
  const actualFlow = page.locator("#task-current-flow");
  await actualFlow.getByText("upload(bytes:)", { exact: true }).first().waitFor();
  assert.deepEqual(await page.locator(".chat-message--user p").allTextContents(),
    ["이 작업의 계획을 설명해 줘.", question, graphRequest]);
  const { request: graphRequestId, ...actualPlace } = JSON.parse(await readFile(agentLocator, "utf8"));
  assert.match(graphRequestId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(actualPlace, place);
  assert.equal(await readFile(common, "utf8"), JSON.stringify(task));
  assert.equal(await readFile(plan, "utf8"), JSON.stringify(phase));
  const wire = await protocol();
  const instruction = wire.filter(({ method }) => method === "thread/inject_items");
  assert.equal(instruction.length, 1, "같은 작업 대화의 후속 질문은 안내를 다시 추가하지 않는다");
  assert.equal(instruction[0].includesFlow, true);
  assert.deepEqual(wire.filter(({ method }) => method === "turn/start").map(({ threadId }) => threadId),
    [instruction[0].threadId, instruction[0].threadId, instruction[0].threadId]);
  const actual = () => page.request.get("/api/current-flow").then((response) => response.json());
  assert.deepEqual(destinations((await actual()).diagram, "selectPhoto()"), [["정상 반환 뒤", "upload(bytes:)"]]);
  assert.equal(await plannedFlow.isVisible(), false);
  assert.equal(await actualFlow.getByText(photoCondition, { exact: true }).count(), 0);

  await atomicSave(join(worktree, file), photoSource(sizeCheck("showTooLarge")));
  assert.deepEqual(destinations((await actual()).diagram, "selectPhoto()"), [["정상 반환 뒤", "upload(bytes:)"]]);
  assert.deepEqual(await baseGraph(), original);

  const revisedPlan = { ...phase, summary: "계획에서 20MB를 검토합니다.", links: phase.links.map((link) =>
    link.id === "too-large" ? { ...link, condition: "20MB 초과" } : link) };
  await atomicSave(plan, JSON.stringify(revisedPlan));
  await plannedFlow.getByText("20MB 초과 →", { exact: true }).waitFor({ state: "attached" });
  await actualFlow.getByText("upload(bytes:)", { exact: true }).first().waitFor();
  assert.equal(await actualFlow.getByText(photoCondition, { exact: true }).count(), 0);

  await atomicSave(common, JSON.stringify({ ...task, changesExistingBehavior: false }));
  await plannedFlow.getByText("20MB 초과 →", { exact: true }).waitFor();
  const compare = page.getByRole("button", { name: "현재 구현 보기" });
  await compare.waitFor({ state: "hidden" });
  assert.equal((await actual()).location, null);
  await composer.fill(graphRequest);
  await composer.press("Enter");
  await page.getByText("기존 코드의 그래프는 전체 지도에서 확인해 주세요.", { exact: true }).waitFor();
  const revisedInstruction = (await protocol()).filter(({ method }) => method === "thread/inject_items").at(-1);
  assert.equal(revisedInstruction.threadId, instruction[0].threadId);
  assert.equal(revisedInstruction.includesFlow, false);
  await atomicSave(common, JSON.stringify(task));
  await compare.click();
  await actualFlow.getByText("upload(bytes:)", { exact: true }).first().waitFor();
  await atomicSave(common, JSON.stringify({ ...task, changesExistingBehavior: "true" }));
  await compare.waitFor({ state: "hidden" });
  await page.locator("#task-preview-error").getByText(/changesExistingBehavior/).waitFor();
  assert.equal((await actual()).location, null);
  await atomicSave(common, JSON.stringify(task));
  await compare.click();
  await actualFlow.getByText("upload(bytes:)", { exact: true }).first().waitFor();
  const planned = await browser.newPage();
  await planned.goto(server.url);
  await showTasks(planned);
  await planned.getByRole("button", { name: task.title, exact: true }).click();
  await planned.locator("#task-flow").getByText("20MB 초과 →", { exact: true }).waitFor();

  const previousUrl = server.url;
  await server.stop("SIGINT");
  const connectionNotice = page.getByText(/터미널에서 World Map을 다시 실행해 주세요/);
  await connectionNotice.waitFor();
  assert.ok(await actualFlow.getByText("upload(bytes:)", { exact: true }).first().isVisible());
  server = await startServer(project);
  assert.equal(server.url, previousUrl);
  await actualFlow.getByText("upload(bytes:)", { exact: true }).first().waitFor();
  await connectionNotice.waitFor({ state: "hidden" });
  assert.equal(await actualFlow.getByText(photoCondition, { exact: true }).count(), 0);
  assert.equal(await page.getByRole("button", { name: task.title, exact: true }).getAttribute("aria-pressed"), "true");
  const revisedAgain = { ...phase, links: phase.links.map((link) =>
    link.id === "too-large" ? { ...link, condition: "30MB 초과" } : link) };
  await atomicSave(plan, JSON.stringify(revisedAgain));
  await planned.locator("#task-flow").getByText("30MB 초과 →", { exact: true }).waitFor();
  assert.equal(await planned.locator("#task-current-panel").isVisible(), false);
  assert.equal(navigations, 1);
});

test("공통 계획의 기존 동작 변경 여부로 비교 보기를 표시한다", { timeout: 25_000 }, async (t) => {
  const { root, project, after } = await makeWorkspace(t);
  const tasks = join(root, "tasks");
  await mkdir(tasks);
  const { task, phase } = photoPlan();
  task.initial.steps.find(({ id }) => id === "upload").target = "upload";
  task.initial.targets = [{ id: "upload", kind: "existing", workspace: "app", file: "PhotoUpload.swift", name: "PhotoUpload.send()" }];
  const added = { ...phase, changes: phase.changes.map(change => ({ ...change,
    effects: change.effects.filter(({ operation }) => operation === "add"),
  })) };
  const labelOnly = { id: phase.id, summary: phase.summary, changes: [{ id: "label", reason: "설명을 구체화합니다.",
    effects: [{ entity: "step", id: "upload", operation: "modify", label: "사진 업로드" }],
  }] };
  const cut = { id: "cut", summary: "기존 연결을 제거합니다.", changes: [{ id: "cut", reason: "새 흐름으로 연결합니다.",
    effects: [{ entity: "link", id: "old", operation: "remove" }],
  }] };
  const cases = [
    { id: "change", title: "기존 업로드에 처리 추가", changesExistingBehavior: true, phase: added, compare: true },
    { id: "new", title: "업로드를 재사용하는 새 기능", changesExistingBehavior: false, phase: added, compare: false },
    { id: "legacy-add", title: "저장된 계획의 단계 추가", phase: added, compare: false },
    { id: "legacy-label", title: "저장된 계획의 설명 수정", phase: labelOnly, compare: false },
    { id: "legacy-remove", title: "저장된 계획의 기존 연결 교체", phase, compare: true },
    { id: "legacy-planned", title: "저장된 계획의 예정 연결 교체", phase, plannedTarget: true, compare: false },
    { id: "legacy-dependent", title: "선행 단계에서 제거한 기존 연결 교체", phase: added, prerequisite: cut, compare: true },
  ];
  for (const { id, title, changesExistingBehavior, phase, plannedTarget, prerequisite } of cases) {
    const folder = join(tasks, id);
    await mkdir(folder);
    const initial = plannedTarget ? { ...task.initial, targets: task.initial.targets.map(target => ({ ...target, kind: "planned" })) }
      : task.initial;
    const phases = prerequisite ? [{ ...task.phases[0], dependsOn: [cut.id] },
      { id: cut.id, title: "기존 연결 제거", file: "worldmap-plan-cut.json" }] : task.phases;
    await writeFile(join(folder, "worldmap-task.json"), JSON.stringify({ ...task, id, title, initial, phases, changesExistingBehavior }));
    await writeFile(join(folder, task.phases[0].file), JSON.stringify(phase));
    if (prerequisite) await writeFile(join(folder, "worldmap-plan-cut.json"), JSON.stringify(prerequisite));
  }
  const server = await startServer(project, undefined, ["--tasks-dir", tasks]);
  after.push(() => server.stop());
  const screenshots = process.env.WORLDMAP_TASK_COMPARISON_QA_DIR;
  const browser = await chromium.launch({ executablePath: chrome, headless: !screenshots });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ baseURL: server.url, viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(7_000);
  await page.goto(server.url);
  await showTasks(page);
  const showCurrent = page.getByRole("button", { name: "현재 구현 보기", exact: true });
  for (const { id, title, compare } of cases) {
    await page.getByRole("button", { name: title, exact: true }).click();
    await page.getByRole("region", { name: "예정 흐름", exact: true }).waitFor();
    await page.locator("#task-flow").getByText("사진 선택", { exact: true }).first().waitFor();
    assert.equal(await showCurrent.isVisible(), compare, title);
    if (screenshots && (id === "change" || id === "new")) await page.screenshot({ path: join(screenshots, `${id}.png`) });
  }
  t.diagnostic("같은 추가 효과에 대한 명시 값, 이전 계획의 추가와 설명 수정, 기존 연결과 예정 연결 변경을 구분");
});

test("작업의 예정 흐름과 등록 저장소 기준의 현재 구현을 비교하고 검토 기준을 유지한다", { timeout: 35_000 }, async (t) => {
  const { root, project, after } = await makeWorkspace(t);
  const repository = join(root, "repo");
  const tasks = join(root, "tasks");
  const folder = join(tasks, "photo");
  const worktree = join(folder, "code", "app");
  const file = "PhotoUpload.swift";
  const policy = "UploadPolicy.swift";
  const source = `struct PhotoUpload {
    static func send(sourceURL: Foundation.URL) async throws {
      try UploadPolicy.check(sourceURL: sourceURL)
      async let first = PhotoUpload.prepare(1)
      async let second = PhotoUpload.prepare(2)
      let results = await [first, second]
      await PhotoUpload.upload(results)
    }
    static func prepare(_ item: Int) async -> Int { return item }
    static func upload(_ items: [Int]) async {}
  }`;
  const policySource = `enum UploadPolicy {
    static func check(sourceURL: Foundation.URL) throws {
      guard let size = try? sourceURL.resourceValues(forKeys: [.fileSizeKey]).fileSize else { return }
      let limit = 10_000_000
      guard size <= limit else { throw UploadError.tooLarge }
    }
  }`;
  await mkdir(repository);
  await mkdir(dirname(worktree), { recursive: true });
  await writeFile(join(repository, file), source);
  await writeFile(join(repository, policy), policySource);
  const git = (...args) => execFileSync("git", ["-C", repository, ...args], { env: gitEnvironment, stdio: "pipe" });
  git("init", "--quiet");
  git("add", file, policy);
  git("-c", "user.name=World Map Test", "-c", "user.email=worldmap@example.invalid",
    "commit", "--quiet", "--no-gpg-sign", "-m", "검증 기준");
  git("worktree", "add", "--quiet", "--detach", worktree);

  const { task, phase } = photoPlan();
  task.changesExistingBehavior = true;
  task.workspaces[0].repositoryId = "photo-fixture";
  phase.targets = [{ id: "policy", kind: "existing", workspace: "app", file: policy, name: "UploadPolicy.check(sourceURL:)" }];
  phase.steps.find(step => step.id === "check").target = "policy";
  const plan = join(folder, "worldmap-plan-limit.json");
  task.initial.steps.push(...phase.steps);
  task.initial.links = phase.links.map(link => ({ ...link,
    condition: link.id === "ok" ? "9,000,000바이트 이하" : link.id === "too-large" ? "9,000,000바이트 초과" : link.condition }));
  const withLimit = (limit) => ({ id: phase.id, summary: phase.summary, targets: phase.targets, changes: [{
    id: "limit-change", reason: phase.changes[0].reason, effects: [
      { operation: "modify", entity: "link", id: "ok", condition: `${limit}바이트 이하` },
      { operation: "modify", entity: "link", id: "too-large", condition: `${limit}바이트 초과` },
    ],
  }] });
  await writeFile(plan, JSON.stringify(withLimit("10,000,000")));
  await writeFile(join(folder, "worldmap-task.json"), JSON.stringify(task));
  const otherFolder = join(tasks, "other-photo");
  const otherTask = { ...task, id: "other-photo", title: "다른 사진 검사", changesExistingBehavior: undefined };
  await mkdir(otherFolder);
  await writeFile(join(otherFolder, "worldmap-task.json"), JSON.stringify(otherTask));
  await writeFile(join(otherFolder, "worldmap-plan-limit.json"), JSON.stringify(withLimit("10,000,000")));
  await mkdir(join(project, ".worldmap"));
  await writeFile(join(project, ".worldmap", "repository.json"), JSON.stringify({ id: "photo-fixture", path: repository }));

  const server = await startServer(project, undefined, ["--tasks-dir", tasks]);
  after.push(() => server.stop());
  const screenshots = process.env.WORLDMAP_TASK_QA_SCREENSHOTS;
  const browser = await chromium.launch({ executablePath: chrome, headless: !screenshots });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, baseURL: server.url });
  page.setDefaultTimeout(7_000);
  const base = await publishedFlow(page, "photo-fixture", file, "PhotoUpload.send(sourceURL:)");
  task.workspaces[0].flowBasis = base.flowBasis;
  await atomicSave(join(folder, "worldmap-task.json"), JSON.stringify(task));
  await page.goto(server.url);
  await showTasks(page);
  try {
    await page.getByRole("button", { name: task.title, exact: true }).click();
  } catch (error) {
    const catalog = await (await page.request.get("/api/tasks")).json();
    throw new Error(`시연 작업이 목록에 표시되지 않았습니다. ${JSON.stringify(catalog)}`, { cause: error });
  }
  const planned = page.locator("#task-planned-panel");
  const current = page.locator("#task-current-panel");
  const showPlanned = page.getByRole("button", { name: "예정 흐름 보기", exact: true });
  const showCurrent = page.getByRole("button", { name: "현재 구현 보기", exact: true });
  await planned.getByText("10,000,000바이트 초과 →", { exact: true }).waitFor();
  assert.equal(await planned.getByText(phase.summary, { exact: true }).count(), 0);
  assert.equal(await planned.getByText(phase.changes[0].reason, { exact: true }).count(), 0);
  const plannedDetail = planned.locator("#task-flow details");
  await plannedDetail.getByText("계획 대상 상세", { exact: true }).click();
  await plannedDetail.getByText(policy, { exact: true }).waitFor();
  await showCurrent.click();
  await current.getByText("작업 대화에서 그래프 표시를 요청해 주세요.", { exact: true }).waitFor();
  await showPlanned.click();

  await atomicSave(join(project, ".worldmap", "flow-location.json"), JSON.stringify({
    task: task.id, workspace: "app", file, declaration: "PhotoUpload.send(sourceURL:)",
  }));
  await current.getByText(/동시에 진행할 수 있는 자식 작업 2개를 시작.*자식 작업 2개의 결과를 기다립니다/).waitFor();
  const policyDetail = current.locator("#task-current-flow > li").filter({ has: page.locator(".task-step > strong", {
    hasText: /^UploadPolicy\.check\(sourceURL:\)$/,
  }) }).locator(":scope > details");
  assert.equal(await current.getByRole("heading", { name: "현재 구현 흐름", exact: true }).count(), 0);
  assert.equal(await current.getByText("코드 근거", { exact: true }).count(), 0);
  const callNode = current.getByRole("button", { name: "UploadPolicy.check(sourceURL:)", exact: true });
  await callNode.click();
  const sourceWindow = current.getByRole("dialog", { name: "코드 원문" });
  await sourceWindow.locator(".node-source-highlight").getByText("try UploadPolicy.check(sourceURL: sourceURL)", { exact: true }).waitFor();
  assert.match(await sourceWindow.locator("#node-source-location").textContent(), /PhotoUpload\.swift:3$/);
  await page.keyboard.press("Escape");
  await sourceWindow.waitFor({ state: "hidden" });
  assert.equal(await callNode.evaluate(node => node === document.activeElement), true);
  assert.equal(await policyDetail.evaluate(detail => detail.open), false);
  await policyDetail.locator(":scope > summary").click();
  await policyDetail.getByText(/10,000,000바이트 초과일 때는 오류로 종료합니다/).waitFor();
  await policyDetail.getByText("10,000,000바이트 초과 →", { exact: true }).waitFor();
  await policyDetail.getByText(/UploadPolicy\.swift/).first().waitFor();
  const sizeNode = policyDetail.getByRole("button", { name: /resourceValues.*파일 크기/ });
  await sizeNode.click();
  await sourceWindow.locator(".node-source-highlight").getByText(/resourceValues.*fileSizeKey/).waitFor();
  assert.match(await sourceWindow.locator("#node-source-location").textContent(), /UploadPolicy\.swift:3$/);
  if (screenshots) await page.screenshot({ path: join(screenshots, "task-code.png") });
  await page.keyboard.press("Escape");
  assert.equal(await sizeNode.evaluate(node => node === document.activeElement), true);
  const previousSizeNode = await sizeNode.elementHandle();
  const previewReload = page.waitForResponse(response => response.ok() && new URL(response.url()).pathname === "/api/task");
  await atomicSave(plan, JSON.stringify({ ...withLimit("10,000,000"), summary: "선택한 단계의 근거를 유지합니다." }));
  await previewReload;
  await page.waitForFunction(node => !node.isConnected, previousSizeNode);
  assert.equal(await sizeNode.evaluate(node => node === document.activeElement), true);
  await sizeNode.click();
  await sourceWindow.waitFor();

  await showPlanned.click();
  await sourceWindow.waitFor({ state: "hidden" });
  await atomicSave(plan, JSON.stringify(withLimit("17,000,009")));
  await planned.getByText("17,000,009바이트 초과 →", { exact: true }).waitFor();
  const modified = planned.locator(".task-branch[data-change='modify']");
  assert.equal(await modified.count(), 2);
  await modified.filter({ hasText: "초과" }).click();
  assert.equal(await modified.and(planned.locator("[data-highlighted='true']")).count(), 2);
  const uploadMarker = planned.locator(".task-step").filter({ hasText: /^업로드$/ }).locator(".map-dot");
  await uploadMarker.scrollIntoViewIfNeeded();
  const markerBounds = await uploadMarker.boundingBox();
  const edgePoint = await planned.locator("canvas[data-selectable='true']").evaluate((canvas, marker) => {
    const box = canvas.getBoundingClientRect();
    const scale = canvas.width / box.width;
    const centerX = marker.x + marker.width / 2;
    const centerY = marker.y + marker.height / 2;
    const context = canvas.getContext("2d");
    const offsetX = Math.floor((centerX - box.left - 23) * scale);
    const offsetY = Math.floor((centerY - box.top - 23) * scale);
    const size = Math.ceil(46 * scale);
    const { data } = context.getImageData(offsetX, offsetY, size, size);
    for (let index = 0; index < data.length; index += 4) {
      if (data[index] < 170 || data[index + 2] > 145 || data[index + 3] < 190) continue;
      const pixel = index / 4;
      const x = box.left + (offsetX + pixel % size + .5) / scale;
      const y = box.top + (offsetY + Math.floor(pixel / size) + .5) / scale;
      if (document.elementFromPoint(x, y) === canvas) return { x, y };
    }
  }, markerBounds);
  assert.ok(edgePoint, "연결선이 업로드 노드의 점에 가까운 곳에서 선택돼야 한다");
  await page.mouse.click(edgePoint.x, edgePoint.y);
  assert.equal(await modified.filter({ hasText: "이하" }).getAttribute("aria-pressed"), "true");
  assert.equal(await modified.and(planned.locator("[data-highlighted='true']")).count(), 2);
  if (screenshots) await page.screenshot({ path: join(screenshots, "planned.png") });
  await showCurrent.click();
  await policyDetail.getByText("10,000,000바이트 초과 →", { exact: true }).waitFor();
  assert.doesNotMatch(await current.textContent(), /17,000,009/);
  assert.equal(await planned.isVisible(), false);

  await atomicSave(join(worktree, policy), policySource.replace("10_000_000", "12_345_678"));
  await policyDetail.getByText("10,000,000바이트 초과 →", { exact: true }).waitFor();
  assert.equal(await policyDetail.evaluate(detail => detail.open), true);
  assert.equal(await readFile(join(repository, policy), "utf8"), policySource);
  if (screenshots) await page.screenshot({ path: join(screenshots, "current.png") });
  await page.getByRole("button", { name: otherTask.title, exact: true }).click();
  await showCurrent.click();
  await current.getByText("작업 대화에서 그래프 표시를 요청해 주세요.", { exact: true }).waitFor();
  assert.doesNotMatch(await current.textContent(), /12,345,678/);
  await page.getByRole("button", { name: task.title, exact: true }).click();
  await current.getByText(/동시에 진행할 수 있는 자식 작업 2개를 시작.*자식 작업 2개의 결과를 기다립니다/).waitFor();
  await showPlanned.click();
  await planned.getByText("17,000,009바이트 초과 →", { exact: true }).waitFor();
  await showCurrent.click();
  await policyDetail.locator(":scope > summary").waitFor();
  if (!await policyDetail.evaluate(detail => detail.open)) await policyDetail.locator(":scope > summary").click();
  await policyDetail.getByText("10,000,000바이트 초과 →", { exact: true }).waitFor();
  await atomicSave(join(repository, policy), policySource.replace("10_000_000", "15_000_000"));
  const published = await publishedFlow(page, "photo-fixture", file, "PhotoUpload.send(sourceURL:)",
    result => result.flowBasis !== base.flowBasis);
  await planned.getByText(/작업 대화에서 기준 코드와 계획 갱신/).waitFor();
  await planned.getByText("17,000,009바이트 초과 →", { exact: true }).waitFor();
  assert.equal(await current.isVisible(), false);
  assert.doesNotMatch(await planned.textContent(), /15,000,000/);
  if (screenshots) await page.screenshot({ path: join(screenshots, "basis-unavailable.png") });
  task.workspaces[0].flowBasis = published.flowBasis;
  await atomicSave(join(folder, "worldmap-task.json"), JSON.stringify(task));
  await policyDetail.locator(":scope > summary").waitFor();
  if (!await policyDetail.evaluate(detail => detail.open)) await policyDetail.locator(":scope > summary").click();
  await policyDetail.getByText("15,000,000바이트 초과 →", { exact: true }).waitFor();
  await showPlanned.click();
  await planned.getByText("17,000,009바이트 초과 →", { exact: true }).waitFor();
  t.diagnostic("계획 수치의 별도 변경, worktree 저장 뒤 기준 유지, 공개본 교체 때 예정 흐름과 갱신 안내, 검토 기준 갱신 후 비교 복원");
});

for (const language of ["TypeScript", "JavaScript"]) {
  test(`${language} 작업의 조기 반환과 예정 분기를 비교하고 언어별 검토 기준을 유지한다`, { timeout: 45_000 },
    t => verifyScriptTaskComparison(t, language));
}

async function verifyScriptTaskComparison(t, language) {
  const { root, project, after } = await makeWorkspace(t);
  const repository = join(root, "orders");
  const tasks = join(root, "tasks");
  const folder = join(tasks, "checkout");
  const config = join(project, ".worldmap");
  const typescript = language === "TypeScript";
  const key = typescript ? "typescript" : "javascript";
  const file = typescript ? "checkout.ts" : "main.js";
  const helperFile = typescript ? "validate.ts" : "validate.js";
  const otherHelper = typescript ? "validate.js" : "validate.ts";
  const typeAnnotation = typescript ? ": number" : "";
  const swiftFile = "Receipt.swift";
  const swiftSource = "enum Receipt { static func show() -> Int { return 1 } }\n";
  const helperSource = `export function validateOrder(items${typeAnnotation}) {
  if (items < 1) return false;
  return true;
}
`;
  await mkdir(repository);
  execFileSync("git", ["-C", repository, "init", "--quiet"], { env: gitEnvironment });
  await mkdir(folder, { recursive: true });
  await mkdir(config);
  await writeFile(join(repository, file), `import { validateOrder as validate } from "./validate.js";
export function checkout(items${typeAnnotation}) {
  if (!validate(items)) {
    return "invalid";
  }
  return createOrder(items);
}
function createOrder(items${typeAnnotation}) {
  return items;
}
export function ambiguous(items${typeAnnotation}) {
  validate(items); createOrder(items);
}
`);
  await writeFile(join(repository, helperFile), helperSource);
  const otherSource = "export function validateOrder() { return false; }\n";
  await writeFile(join(repository, otherHelper), otherSource);
  await writeFile(join(repository, swiftFile), swiftSource);
  await writeFile(join(config, "repository.json"), JSON.stringify({ id: "orders", path: repository }));

  const server = await startServer(project, undefined, ["--tasks-dir", tasks]);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, baseURL: server.url });
  page.setDefaultTimeout(7_000);
  const screenshots = typescript ? process.env.WORLDMAP_TYPESCRIPT_FLOW_QA_DIR : process.env.WORLDMAP_JAVASCRIPT_FLOW_QA_DIR;
  const capture = name => screenshots && page.screenshot({ path: join(screenshots, `${name}.png`) });
  let navigations = 0;
  page.on("framenavigated", frame => { if (frame === page.mainFrame()) navigations++; });

  const baseline = await publishedFlow(page, "orders", file, "checkout");
  const otherBaseline = await publishedFlow(page, "orders", otherHelper, "validateOrder");
  const swift = await publishedFlow(page, "orders", swiftFile, "Receipt.show()");
  assert.notEqual(baseline.flowBasis, swift.flowBasis);
  assert.notEqual(baseline.flowBasis, otherBaseline.flowBasis);
  assert.match(baseline.flowBasis, /^[a-f0-9]{64}$/);
  const { diagram } = baseline;
  const branch = diagram.steps.find(step => step.label === "조건 확인 (!validate(items))");
  const failure = diagram.steps.find(step => step.label === 'return "invalid";');
  const create = diagram.steps.find(step => step.label === "createOrder(items)");
  const validation = diagram.steps.find(step => step.label === "validate(items)");
  const success = diagram.links.find(link => link.from === branch.id && link.to === create.id && link.condition === "거짓");
  assert.ok(success);
  assert.ok(diagram.links.some(link => link.from === validation.id && link.to === branch.id));
  assert.ok(diagram.links.some(link => link.from === branch.id && link.to === failure.id && link.condition === "참"));
  assert.ok(!diagram.links.some(link => link.from === failure.id), "조기 반환은 주문 생성으로 이어지지 않아야 한다");
  assert.equal(validation.implementation.path, helperFile);
  assert.equal(validation.implementation.sourceNode, `${key}:${helperFile}:validateOrder`);
  assert.ok(validation.implementation.steps.some(step => step.label === "조건 확인 (items < 1)"));
  assert.equal(create.implementation.path, file);
  const query = new URLSearchParams({ repository: "orders", node: baseline.node, publication: baseline.publication });
  const direct = await page.request.get(`/api/implementation?${query}`);
  assert.equal(direct.status(), 200);
  assert.deepEqual(await direct.json(), baseline);
  const projectFlow = await page.request.get(`/api/project-flow?${query}`);
  const overview = await projectFlow.json();
  assert.equal(overview.node, baseline.node);
  assert.ok(overview.flow.steps.some(step => step.label.includes("validate")));
  const ambiguous = await publishedFlow(page, "orders", file, "ambiguous");
  const sameLine = ambiguous.diagram.steps.filter(step => step.label.endsWith("(items)"));
  assert.equal(sameLine.length, 2);
  assert.ok(sameLine.every(step => !step.implementation && step.unresolved.includes("같은 줄")));

  const sourceId = id => `code-${id}`;
  const source = id => ({ target: "checkout", id });
  const task = {
    schemaVersion: 1, id: "checkout", title: "주문 재고 검증", changesExistingBehavior: true,
    workspaces: [{ id: "orders", repositoryId: "orders", path: "code/orders", flowBasis: swift.flowBasis,
      flowBases: { [key]: baseline.flowBasis } }],
    initial: {
      entry: sourceId(diagram.steps[0].id),
      targets: [{ id: "checkout", kind: "existing", workspace: "orders", file, name: "checkout" },
        { id: "receipt", kind: "existing", workspace: "orders", file: swiftFile, name: "Receipt.show()" }],
      steps: diagram.steps.map(step => ({ id: sourceId(step.id), label: step.label, sourceStep: source(step.id) })),
      links: diagram.links.map(link => ({ id: sourceId(link.id), from: sourceId(link.from), to: sourceId(link.to),
        condition: link.condition, sourceLink: source(link.id) })),
    },
    phases: [{ id: "inventory", title: "성공 경로에 재고 확인 추가", file: "worldmap-plan-inventory.json", dependsOn: [] }],
  };
  const add = (entity, id) => ({ operation: "add", entity, id });
  const taskFile = join(folder, "worldmap-task.json");
  await writeFile(join(folder, task.phases[0].file), JSON.stringify({
    id: "inventory", summary: "주문 생성 전에 재고를 확인합니다.", currentFlowTarget: "checkout",
    steps: [{ id: "inventory", label: "재고 확인" }],
    links: [{ id: "check-inventory", from: sourceId(success.from), to: "inventory", condition: "거짓" },
      { id: "create-after-check", from: "inventory", to: sourceId(success.to) }],
    changes: [{ id: "inventory-check", reason: "성공 경로에서 재고를 확인합니다.", effects: [
      { operation: "remove", entity: "link", id: sourceId(success.id) },
      add("step", "inventory"), add("link", "check-inventory"), add("link", "create-after-check"),
    ] }],
  }));
  await atomicSave(taskFile, JSON.stringify(task));

  const legacy = join(tasks, "receipt");
  await mkdir(legacy);
  await writeFile(join(legacy, "worldmap-plan-receipt.json"), JSON.stringify({
    id: "receipt", summary: "영수증을 표시합니다.", currentFlowTarget: "receipt", changes: [],
  }));
  await atomicSave(join(legacy, "worldmap-task.json"), JSON.stringify({
    schemaVersion: 1, id: "receipt", title: "기존 Swift 영수증 계획", changesExistingBehavior: true,
    workspaces: [{ id: "orders", repositoryId: "orders", path: "code/orders", flowBasis: swift.flowBasis }],
    initial: { entry: "receipt", steps: [{ id: "receipt", label: "영수증 표시" }], links: [], targets: [task.initial.targets[1]] },
    phases: [{ id: "receipt", title: "영수증 표시", file: "worldmap-plan-receipt.json", dependsOn: [] }],
  }));

  await page.goto(server.url);
  await showTasks(page);
  await page.getByRole("button", { name: task.title, exact: true }).click();
  const planned = page.locator("#task-planned-panel");
  const current = page.locator("#task-current-panel");
  const showCurrent = page.getByRole("button", { name: "현재 구현 보기", exact: true });
  const call = current.getByRole("button", { name: "validate(items)", exact: true });
  const detail = current.locator("#task-current-flow > li").filter({
    has: page.getByRole("button", { name: "validate(items)", exact: true }),
  }).locator(":scope > details");
  await planned.locator(".task-step[data-change='add']").getByText("재고 확인", { exact: true }).waitFor();
  const addedPath = planned.locator(".task-branch[data-change='add']");
  assert.deepEqual(await addedPath.locator("strong").allTextContents(), ["재고 확인", "createOrder(items)"]);
  await planned.locator("#task-plan-basis-spinner").waitFor({ state: "hidden" });
  await capture("planned");
  await showCurrent.click();
  await call.waitFor();
  assert.equal(await current.getByText("재고 확인", { exact: true }).count(), 0);
  await detail.locator(":scope > summary").click();
  const helperCondition = detail.getByRole("button", { name: "조건 확인 (items < 1)", exact: true });
  await helperCondition.click();
  const sourceWindow = current.getByRole("dialog", { name: "코드 원문" });
  await sourceWindow.locator(".node-source-highlight").getByText(/items < 1/).waitFor();
  assert.ok((await sourceWindow.locator("#node-source-location").textContent()).endsWith(`${helperFile}:2`));
  await capture("source");
  await page.keyboard.press("Escape");
  await capture("current");

  async function saveOtherLanguage(otherFile, contents, declaration, accept) {
    const before = await publishedFlow(page, "orders", file, "checkout");
    const [response, updatedOther] = await Promise.all([
      page.waitForResponse(async response => {
        if (!response.ok() || new URL(response.url()).pathname !== "/api/current-flow") return false;
        const { source } = await response.json();
        return source?.publication && source.publication !== before.publication;
      }),
      atomicSave(join(repository, otherFile), contents)
        .then(() => publishedFlow(page, "orders", otherFile, declaration, accept)),
    ]);
    const updatedCurrentView = await response.json();
    assert.equal(updatedCurrentView.source.publication, updatedOther.publication);
    assert.equal(updatedCurrentView.basis, baseline.flowBasis);
    assert.deepEqual(updatedCurrentView.diagram, diagram);
    await helperCondition.waitFor();
    assert.equal(await current.isVisible(), true);
  }
  await saveOtherLanguage(swiftFile, swiftSource.replace("return 1", "return 2"), "Receipt.show()",
    result => result.flowBasis !== swift.flowBasis);
  await saveOtherLanguage(swiftFile, swiftSource, "Receipt.show()", result => result.flowBasis === swift.flowBasis);
  await saveOtherLanguage(otherHelper, otherSource.replace("return false", "return true"), "validateOrder",
    result => result.flowBasis !== otherBaseline.flowBasis);
  const reviewedOther = await publishedFlow(page, "orders", otherHelper, "validateOrder");

  await atomicSave(join(repository, helperFile), helperSource.replace("items < 1", "items < 2"));
  const changed = await publishedFlow(page, "orders", file, "checkout", result => result.flowBasis !== baseline.flowBasis);
  const unchangedSwift = await publishedFlow(page, "orders", swiftFile, "Receipt.show()", result => result.publication === changed.publication);
  assert.equal(unchangedSwift.flowBasis, swift.flowBasis);
  assert.deepEqual(unchangedSwift.diagram, swift.diagram);
  const unchangedOther = await publishedFlow(page, "orders", otherHelper, "validateOrder", result => result.publication === changed.publication);
  assert.equal(unchangedOther.flowBasis, reviewedOther.flowBasis);
  await planned.getByText(/기준 코드와 계획 갱신/).waitFor();
  await planned.locator(".task-step[data-change='add']").getByText("재고 확인", { exact: true }).waitFor();
  assert.equal(await current.isVisible(), false);
  await capture("basis-unavailable");
  task.workspaces[0].flowBases[key] = changed.flowBasis;
  await atomicSave(taskFile, JSON.stringify(task));
  const updatedCondition = detail.getByRole("button", { name: "조건 확인 (items < 2)", exact: true });
  await detail.locator(":scope > summary").waitFor();
  if (!await detail.evaluate(node => node.open)) await detail.locator(":scope > summary").click();
  await updatedCondition.waitFor();
  await capture("reviewed-basis");

  await page.getByRole("button", { name: "기존 Swift 영수증 계획", exact: true }).click();
  await showCurrent.click();
  await current.locator("#task-current-flow").getByRole("button", { name: swift.diagram.steps[0].label, exact: true }).waitFor();
  assert.equal(navigations, 1);
  t.diagnostic(`Chrome ${browser.version()}에서 현재, 예정 흐름, 원문, 언어별 기준 유지와 복원을 같은 탭에서 확인`);
}

test("중첩 반복의 break와 함수 반환 및 미해석 제어의 후속 경로를 구별한다", async () => {
  const source = `function checkout(items, group) {
  for (const item of items) {
    for (const value of group) {
      if (value < 0) break;
      if (value > 0) return "stopped";
      continue;
    }
    record(item);
  }
  return "done";
}`;
  const node = { id: "javascript:checkout.js:checkout", kind: "function", path: "checkout.js", line: 1, label: "checkout" };
  const diagram = await analyzeScriptImplementation(node, async () => source, async () => []);
  const step = label => {
    const match = diagram.steps.find(step => step.label === label);
    assert.ok(match, `현재 흐름에서 ${label} 단계를 찾을 수 없습니다.`);
    return match;
  };
  const outgoing = label => diagram.links.filter(link => link.from === step(label).id);
  const stop = "중단 전 반복 종료 처리 (group)";
  const returning = "반환 전 반복 종료 처리 (group)";
  assert.deepEqual(outgoing("break;").map(link => link.to), [step(stop).id]);
  assert.ok(outgoing(stop).some(link => link.to === step("record(item)").id));
  assert.deepEqual(outgoing("record(item)").map(link => link.to), [step("items의 항목을 하나씩 순회").id]);
  assert.deepEqual(outgoing('반환 준비 (return "stopped";)').map(link => link.to), [step(returning).id]);
  assert.equal(outgoing("continue;").length, 0);
  assert.match(step("continue;").unresolved, /실행 흐름은 확인할 수 없습니다/);
  const unreachable = await analyzeScriptImplementation(node, async () => `function checkout(items) {
  return "done";
  for (const item of items) record(item);
}`, async () => []);
  assert.deepEqual(unreachable.steps.map(({ id }) => id), ["0", "1"]);
  assert.deepEqual(unreachable.links, [{ id: "0", from: "0", to: "1" }]);
});

test("await의 정상 진행과 함수 실패를 구분하고 지원하지 않는 경계에서 멈춘다", async () => {
  const path = "checkout.js";
  const node = { id: "javascript:checkout.js:checkout", kind: "function", path, line: 1, label: "checkout" };
  const analyze = source => analyzeScriptImplementation(node, async () => source, async () => []);
  const graph = await analyze([
    "async function checkout(pending) {",
    "  await pending;",
    "  const order = await read();",
    "  return await verify(order);",
    "}",
  ].join("\n"));
  assert.notEqual(graph, "missing");
  const step = label => {
    const value = graph.steps.find(step => step.label === label);
    assert.ok(value, label);
    return value;
  };
  const outgoing = label => graph.links.filter(link => link.from === step(label).id);
  const failure = step("함수가 반환한 Promise 거절");
  for (const [label, next] of [
    ["await pending", "await read()"], ["await read()", "order = await read()"],
    ["await verify(order)", "return await verify(order);"],
  ]) {
    assert.deepEqual(outgoing(label).map(link => [link.to, link.condition]), [
      [step(next).id, "대기가 정상 완료된 뒤"], [failure.id, "대상 평가 또는 대기에 실패할 때"],
    ]);
  }
  assert.equal(failure.line, undefined);
  assert.equal(outgoing(failure.label).length, 0);
  assert.equal(outgoing("return await verify(order);").length, 0);
  assert.match(step("await read()").unresolved, /직접 호출의 대상을 확인할 수 없습니다/);
  assert.ok(graph.steps.every(step => step.id.startsWith("async-v1:")));

  const guarded = await analyze([
    "async function checkout(pending) {",
    "  try {",
    "    try { return await pending; }",
    "    catch (error) {",
    "      await retry(error);",
    "      throw error;",
    "    }",
    "  } catch {",
    "    report();",
    "  }",
    "  finish();",
    "}",
  ].join("\n"));
  const guardedStep = label => guarded.steps.find(step => step.label === label);
  for (const [from, to, condition] of [
    ["await pending", "catch (error)", "대상 평가 또는 대기에 실패할 때"],
    ["await retry(error)", "catch", "대상 평가 또는 대기에 실패할 때"],
    ["throw error;", "catch", "예외를 던질 때"],
    ["report()", "finish()", undefined],
  ]) {
    assert.ok(guarded.links.some(link =>
      link.from === guardedStep(from).id && link.to === guardedStep(to).id && link.condition === condition), from);
  }
  assert.ok(!guarded.links.some(link => link.from === guardedStep("return await pending;").id));
  assert.ok(!guarded.steps.some(step => step.label === "함수가 반환한 Promise 거절"));

  const thrown = await analyze("async function checkout() { try { throw error; } catch { await recover(); } finish(); }");
  const thrownStep = label => thrown.steps.find(step => step.label === label);
  assert.ok(thrown.links.some(link => link.from === thrownStep("throw error;").id && link.to === thrownStep("catch").id));
  assert.ok(thrown.links.some(link => link.from === thrownStep("await recover()").id &&
    link.to === thrownStep("함수가 반환한 Promise 거절").id));

  const scalar = await analyze([
    "async function checkout() {",
    '  try { await 1; await "text"; await null; return "ok"; }',
    '  catch { return "retry"; }',
    "}",
  ].join("\n"));
  assert.ok(scalar.steps.some(step => step.label === 'return "ok";'));
  assert.ok(!scalar.steps.some(step => step.label === "catch" || step.label === "함수가 반환한 Promise 거절"));
  assert.ok(scalar.links.every(link => link.condition !== "대상 평가 또는 대기에 실패할 때"));

  for (const unsupported of [
    "consume(await read());", "await consume(await read());", "if (await read()) return 1;",
    "try { await read(); } finally { cleanup(); }", "for (const item of items) { return await read(await item); }",
    "for await (const item of items) { await read(item); }",
    "try { const [item = await read()] = []; } catch { recover(); }",
    "for (const [item = await read()] of items) record(item);",
  ]) {
    const partial = await analyze(["async function checkout(items) {", unsupported, "finish();", "}"].join("\n"));
    assert.ok(partial.steps.some(step => step.unresolved), unsupported);
    assert.ok(!partial.steps.some(step => step.label === "함수가 반환한 Promise 거절"), unsupported);
    assert.ok(!partial.steps.some(step => step.label === "record(item)" || step.label === "catch"), unsupported);
    if (!unsupported.startsWith("for (const item of items)")) {
      assert.ok(!partial.steps.some(step => step.label === "finish()"), unsupported);
    }
  }
});

test("finally 정리 뒤 기존 반환과 오류 처리를 각각 재개한다", async () => {
  const node = { id: "javascript:order.js:checkout", kind: "function", path: "order.js", line: 1, label: "checkout" };
  const analyze = source => analyzeScriptImplementation(node, async () => source, async () => []);
  const diagram = await analyze([
    "async function checkout(shouldReturn) {",
    "  try {",
    "    if (shouldReturn) return await read();",
    "    await markOrder();",
    "  } finally {",
    "    await file.close();",
    "  }",
    '  return "continue";',
    "}",
  ].join("\n"));
  const step = label => {
    const match = diagram.steps.find(step => step.label === label);
    assert.ok(match, label);
    return match;
  };
  const byLabel = new Map(diagram.steps.map(({ id, label }) => [id, label]));
  const edges = label => diagram.links.filter(link => link.from === step(label).id)
    .map(({ to, condition }) => [byLabel.get(to), condition]);
  const failure = "함수가 반환한 Promise 거절";
  const normalCleanup = "정상 진행 후 정리 (await file.close())";
  const returnCleanup = "반환 전 정리 (await file.close())";
  const errorCleanup = "실패 후 정리 (await file.close())";
  const closeFailed = "정리 대상 평가 또는 대기에 실패할 때";
  const closeCompleted = "정리가 정상 완료된 뒤";
  const returnValue = "보류한 반환 처리 재개";
  for (const label of [normalCleanup, returnCleanup, errorCleanup]) assert.equal(step(label).line, 6);
  assert.equal(new Set([normalCleanup, returnCleanup, errorCleanup].map(label => step(label).id)).size, 3);
  assert.deepEqual(edges(normalCleanup), [['return "continue";', closeCompleted], [failure, closeFailed]]);
  assert.deepEqual(edges(returnCleanup), [[returnValue, closeCompleted], [failure, closeFailed]]);
  assert.deepEqual(edges(errorCleanup), [[failure, closeFailed], [failure, "정리가 정상 완료돼 기존 오류를 전달할 때"]]);
  assert.deepEqual(edges("await read()"), [
    ["반환 준비 (return await read();)", "대기가 정상 완료된 뒤"], [errorCleanup, "대상 평가 또는 대기에 실패할 때"],
  ]);
  assert.deepEqual(edges("반환 준비 (return await read();)"), [[returnCleanup, undefined]]);
  assert.deepEqual(edges("await markOrder()"), [
    [normalCleanup, "대기가 정상 완료된 뒤"], [errorCleanup, "대상 평가 또는 대기에 실패할 때"],
  ]);
  assert.deepEqual(edges(returnValue), []);
  assert.ok(diagram.steps.every(step => step.id.startsWith("async-finally-v1:")));

  for (const expression of ["file.value", "read()"]) {
    const pending = await analyze([
      "async function checkout() {",
      "  try { return " + expression + "; } finally { await close(); }",
      "}",
    ].join("\n"));
    const labels = new Map(pending.steps.map(({ id, label }) => [id, label]));
    const evaluation = pending.steps.find(step => step.label === "반환식 평가 (" + expression + ")");
    assert.ok(evaluation);
    assert.deepEqual(pending.links.filter(({ from }) => from === evaluation.id)
      .map(({ to, condition }) => [labels.get(to), condition]), [
      ["반환 준비 (return " + expression + ";)", "반환식이 값을 산출한 뒤"],
      ["실패 후 정리 (await close())", "반환식 평가 중 예외가 발생할 때"],
    ]);
    const resumed = pending.steps.find(step => step.label === returnValue);
    assert.ok(!pending.links.some(link => link.from === resumed.id));
  }

  const handled = await analyze([
    "async function checkout() {",
    "  try {",
    "    try { return await read(); } finally { await close(); }",
    "  } catch { return recover(); }",
    "}",
  ].join("\n"));
  const handler = handled.steps.find(step => step.label === "catch");
  const failedClose = handled.steps.find(step => step.label === "실패 후 정리 (await close())");
  assert.ok(handler);
  assert.ok(failedClose);
  assert.deepEqual(handled.links.filter(link => link.from === failedClose.id).map(link => link.to),
    [handler.id, handler.id]);
  assert.ok(!handled.steps.some(step => step.label === failure));

  const nested = await analyze([
    "async function checkout() {",
    "  try {",
    "    try { return await read(); } finally { await close(); }",
    "  } finally { await release(); }",
    "}",
  ].join("\n"));
  const innerClose = nested.steps.find(step => step.label === "반환 전 정리 (await close())");
  const outerReturn = nested.steps.find(step => step.label === "반환 전 정리 (await release())");
  const outerFailure = nested.steps.find(step => step.label === "실패 후 정리 (await release())");
  assert.ok(nested.links.some(link => link.from === innerClose.id && link.to === outerReturn.id && link.condition === closeCompleted));
  assert.ok(nested.links.some(link => link.from === innerClose.id && link.to === outerFailure.id && link.condition === closeFailed));

  const old = await analyze("async function checkout() { await read(); return 1; }");
  assert.ok(old.steps.every(step => step.id.startsWith("async-v1:")));
  const unreachable = await analyze("async function checkout() { return 1; try { await read(); } finally { await close(); } }");
  assert.ok(unreachable.steps.every(step => step.id.startsWith("async-v1:")));
  for (const body of [
    "try { await read(); } finally { await close(); await release(); }",
    "try { await read(); } catch ({ message }) { report(message); } finally { await close(); }",
    "for (const item of items) { try { await read(item); } finally { await close(); } }",
  ]) {
    const unsupported = await analyze("async function checkout(items) { " + body + " }");
    assert.ok(unsupported.steps.some(step => step.unresolved), body);
    assert.ok(unsupported.steps.every(step => step.id.startsWith("async-v1:")), body);
  }
});

test("반복 본문의 await가 실패하면 가장 안쪽 반복부터 정리한다", async () => {
  const path = "orders.js";
  const node = { id: "javascript:" + path + ":run", kind: "function", path, line: 1, label: "run" };
  const analyze = source => analyzeScriptImplementation(node, async () => source, async () => []);
  const source = [
    "async function run(orders, items) {",
    "  try {",
    "    for (const order of orders) {",
    "      for (const item of items) {",
    "        const value = await read(item);",
    "        save(value);",
    "      }",
    "      finishOrder(order);",
    "    }",
    "  } catch {",
    '    return "failed";',
    "  }",
    '  return "finished";',
    "}",
  ].join("\n");
  const diagram = await analyze(source);
  const step = label => {
    const match = diagram.steps.find(step => step.label === label);
    assert.ok(match, label);
    return match;
  };
  const labels = new Map(diagram.steps.map(({ id, label }) => [id, label]));
  const outgoing = label => diagram.links.filter(({ from }) => from === step(label).id)
    .map(({ to, condition }) => [labels.get(to), condition]);
  const inner = "실패 후 반복 종료 처리 (items)";
  const outer = "실패 후 반복 종료 처리 (orders)";
  const preserveError = "반복 종료 처리 후 기존 오류 전달";
  assert.equal(step(inner).line, 4);
  assert.equal(step(outer).line, 3);
  assert.deepEqual(outgoing("await read(item)"), [
    ["value = await read(item)", "대기가 정상 완료된 뒤"],
    [inner, "대상 평가 또는 대기에 실패할 때"],
  ]);
  assert.deepEqual(outgoing("value = await read(item)"), [["save(value)", undefined]]);
  assert.deepEqual(outgoing("save(value)"), [["items의 항목을 하나씩 순회", "다음 항목 확인"]]);
  assert.deepEqual(outgoing(inner), [[outer, preserveError]]);
  assert.deepEqual(outgoing(outer), [["catch", preserveError]]);
  assert.deepEqual(outgoing("catch"), [['return "failed";', undefined]]);
  assert.ok(!diagram.steps.some(step => step.label === "함수가 반환한 Promise 거절"));
  assert.ok(diagram.steps.every(step => step.id.startsWith("async-loop-await-v1:")));

  const sequential = await analyze([
    "async function run(orders, items) {",
    "  for (const order of orders) {",
    "    await prepare(order);",
    "    await submit(order);",
    "  }",
    "  for (const item of items) { await index(item); }",
    "}",
  ].join("\n"));
  const sequentialStep = label => sequential.steps.find(step => step.label === label);
  assert.deepEqual(sequential.links.filter(link => link.to === sequentialStep(outer).id)
    .map(link => sequential.steps.find(step => step.id === link.from).label), ["await prepare(order)", "await submit(order)"]);
  assert.ok(!sequential.links.some(link => link.from === sequentialStep(outer).id &&
    (link.to === sequentialStep(inner).id || link.to === sequentialStep("items의 항목을 하나씩 순회").id)));

  const uncaught = await analyze([
    "async function run(orders) {",
    "  for (const order of orders) { await read(order); }",
    "}",
  ].join("\n"));
  const cleanup = uncaught.steps.find(step => step.label === outer);
  const rejection = uncaught.steps.find(step => step.label === "함수가 반환한 Promise 거절");
  assert.ok(uncaught.links.some(link => link.from === cleanup.id && link.to === rejection.id && link.condition === preserveError));

  const literal = await analyze("async function run(orders) { for (const order of orders) { await 1; } }");
  const literalAwait = literal.steps.find(step => step.label === "await 1");
  const repeat = literal.steps.find(step => step.label === "orders의 항목을 하나씩 순회");
  assert.ok(literal.links.some(link => link.from === literalAwait.id && link.to === repeat.id));
  assert.ok(!literal.steps.some(step => step.label === outer));
  for (const old of [
    "async function run(orders) { for (const order of orders) { save(order); } await flush(); }",
    "async function run(orders) { for (const order of orders) { save(order); } return; }",
    "async function run(orders) { for await (const order of orders) { await read(order); } }",
    "async function run(orders) { for (const order of orders) { return await read(await order); } }",
  ]) {
    const flow = await analyze(old);
    assert.ok(flow.steps.every(step => step.id.startsWith("async-v1:")), old);
    assert.ok(!flow.steps.some(step => step.label === outer), old);
    assert.ok(!flow.steps.some(step => step.note?.includes("반복 종료 처리")), old);
  }
});

test("반복을 중단하거나 반환할 때 종료가 실패하면 보류된 동작을 취소한다", async () => {
  const path = "orders.js";
  const node = { id: "javascript:" + path + ":run", kind: "function", path, line: 1, label: "run" };
  for (const modifier of ["", "async "]) {
    const source = `${modifier}function run(orders, items, stop) {
  try {
    for (const order of orders) {
      for (const item of items) {
        if (stop) break;
        return value();
      }
      save(order);
    }
  } catch { recover(); }
  return "done";
}`;
    const diagram = await analyzeScriptImplementation(node, async () => source, async () => []);
    const innerBreak = "중단 전 반복 종료 처리 (items)";
    const innerReturn = "반환 전 반복 종료 처리 (items)";
    const outerReturn = "반환 전 반복 종료 처리 (orders)";
    const innerError = "실패 후 반복 종료 처리 (items)";
    const outerError = "실패 후 반복 종료 처리 (orders)";
    const normal = "반복의 종료 처리가 정상 완료된 뒤";
    const failure = "반복의 종료 처리에 실패할 때";
    const error = "반복 종료 처리 후 기존 오류 전달";
    const leadsTo = (from, ...expected) => assert.deepEqual(destinations(diagram, from).sort(), expected.sort(), from);
    leadsTo("break;", [undefined, innerBreak]);
    leadsTo(innerBreak, [normal, "save(order)"], [failure, outerError]);
    leadsTo("반환식 평가 (value())", ["반환식이 값을 산출한 뒤", "반환 준비 (return value();)"],
      ["반환식 평가 중 예외가 발생할 때", innerError]);
    leadsTo("반환 준비 (return value();)", [undefined, innerReturn]);
    leadsTo(innerReturn, [normal, outerReturn], [failure, outerError]);
    leadsTo(outerReturn, [normal, "보류한 반환 처리 재개"], [failure, "catch"]);
    leadsTo(innerError, [error, outerError]);
    leadsTo(outerError, [error, "catch"]);
    leadsTo("catch", [undefined, "recover()"]);
    assert.equal(diagram.steps.find(step => step.label === innerBreak).line, 4);
    assert.equal(diagram.steps.find(step => step.label === outerReturn).line, 3);
    assert.ok(diagram.steps.every(step => step.id.startsWith("loop-exit-v1:")));
  }

  for (const [modifier, ending] of [["async ", "함수가 반환한 Promise 거절"], ["", "함수가 예외를 던져 종료"]]) {
    const diagram = await analyzeScriptImplementation(node, async () =>
      `${modifier}function run(items) { for (const item of items) break; return "done"; }`, async () => []);
    assert.ok(destinations(diagram, "중단 전 반복 종료 처리 (items)")
      .some(([condition, label]) => condition === "반복의 종료 처리에 실패할 때" && label === ending));
  }
});

test("정적으로 확인한 클래스와 객체의 메서드를 호출과 시작점에서 상세 분석한다", async () => {
  for (const [language, extension] of [["typescript", "ts"], ["javascript", "js"]]) {
    const file = "order." + extension;
    const policy = "policy." + extension;
    const sources = new Map([
      [policy, `export class Rules {
  static check(value) {
    if (value > 0) return true;
    return false;
  }
  static other(value) { return value !== 0; }
  check(value) { return value < 0; }
}
export const options = {
  record(value) { return value; },
};
export class Replaced { static check(value) { return value; } }
const alias = Replaced;
alias.check = value => !value;
export const changed = { record(value) { return value; } };
Object.defineProperty(changed, "record", { value: value => !value });
export class FromNamespace { static check(value) { return value; } }
`],
      ["mutator." + extension, `import * as namespace from "./policy.js";
namespace.FromNamespace.check = value => !value;
`],
      [file, `import { Rules as Policy, options, Replaced, changed, FromNamespace } from "./policy.js";
export function process(value) {
  if (!Policy.check(value)) return false;
  return options.record(value);
}
export async function delayed(value) {
  return await Policy.check(value);
}
export function ambiguous(value, key) {
  Replaced.check(value);
  Policy[key](value);
  changed.record(value);
  FromNamespace.check(value);
  Policy.check(value); options.record(value);
}
export function unmodified(value) { return value; }
`],
    ]);
    const graph = resolveScriptGraph(sources, language);
    const find = label => {
      const node = graph.nodes.find(node => node.label === label);
      assert.ok(node, language + " " + label);
      return node;
    };
    const calls = async (node, lines) => graph.relations.filter(link =>
      link.from === node.id && link.kind === "calls" && lines.includes(link.line))
      .map(link => ({ line: link.line, target: graph.nodes.find(node => node.id === link.to) }));
    const read = async path => sources.get(path) ?? null;
    const check = find("Rules.check");
    const record = find("options.record");
    assert.equal(check.line, 2);
    assert.equal(record.line, 10);
    assert.deepEqual((await calls(find("process"), [3, 4])).map(({ target }) => target.id), [check.id, record.id]);
    assert.deepEqual(await calls(find("ambiguous"), [10, 11, 12, 13]), []);

    const implementation = await analyzeScriptImplementation(find("process"), read, calls);
    assert.deepEqual(destinations(implementation, "조건 확인 (!Policy.check(value))"), [
      ["참", "return false;"], ["거짓", "options.record(value)"],
    ]);
    assert.equal(implementation.steps.find(step => step.label === "Policy.check(value)").implementation.sourceNode, check.id);
    assert.equal(implementation.steps.find(step => step.label === "options.record(value)").implementation.sourceNode, record.id);
    const selected = await analyzeScriptImplementation(check, read, calls);
    assert.deepEqual(destinations(selected, "조건 확인 (value > 0)"), [
      ["참", "return true;"], ["거짓", "return false;"],
    ]);
    const asyncCall = await analyzeScriptImplementation(find("delayed"), read, calls);
    assert.equal(asyncCall.steps.find(step => step.label === "await Policy.check(value)").implementation.sourceNode, check.id);
    const ambiguous = await analyzeScriptImplementation(find("ambiguous"), read, calls);
    assert.ok(ambiguous.steps.every(step => !step.implementation));
    const same = await analyzeScriptImplementation(find("unmodified"), read, calls);
    assert.deepEqual(same.steps.map(step => step.id), ["0", "1"]);
  }
});

for (const [language, extension] of [["typescript", "ts"], ["javascript", "js"]]) {
  test(language + " 정적 및 객체 메서드의 상세 흐름을 같은 탭에서 계획과 비교한다", { timeout: 35_000 }, async t => {
    const { root, project, after } = await makeWorkspace(t);
    const repository = join(root, "orders");
    const tasks = join(root, "tasks");
    const folder = join(tasks, "checkout");
    const config = join(project, ".worldmap");
    await mkdir(repository);
    await mkdir(folder, { recursive: true });
    await mkdir(config);
    execFileSync("git", ["-C", repository, "init", "--quiet"], { env: gitEnvironment });
    await writeFile(join(config, "repository.json"), JSON.stringify({ id: "orders", path: repository }));
    const file = "checkout." + extension;
    const helper = "rules." + extension;
    const arg = extension === "ts" ? "value: number" : "value";
    const source = [
      'import { Rules, policy } from "./rules.js";',
      "export function checkout(" + arg + ") {",
      "  if (!Rules.check(value)) return false;",
      "  return policy.record(value);",
      "}",
    ].join("\n");
    await writeFile(join(repository, file), source);
    await writeFile(join(repository, helper), [
      "export class Rules {",
      "  static check(" + arg + ") {",
      "    if (value > 10) return true;",
      "    return false;",
      "  }",
      "  static recheck(" + arg + ") { return value > 20; }",
      "}",
      "export const policy = {",
      "  record(" + arg + ") { return value; },",
      "};",
    ].join("\n"));
    const server = await startServer(project, undefined, ["--tasks-dir", tasks]);
    after.push(() => server.stop());
    const browser = await chromium.launch({ executablePath: chrome });
    after.unshift(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, baseURL: server.url });
    page.setDefaultTimeout(7_000);
    const { diagram, flowBasis } = await publishedFlow(page, "orders", file, "checkout");
    const selected = await publishedFlow(page, "orders", helper, "Rules.check");
    const check = diagram.steps.find(step => step.label === "Rules.check(value)");
    const record = diagram.steps.find(step => step.label === "policy.record(value)");
    assert.equal(check?.implementation?.sourceNode, selected.diagram.sourceNode);
    assert.equal(record?.implementation?.path, helper);
    const reference = id => ({ target: "checkout", id });
    const target = { id: "checkout", kind: "existing", workspace: "orders", file, name: "checkout" };
    const task = {
      schemaVersion: 1, id: "checkout", title: language + " 메서드 비교", changesExistingBehavior: true,
      workspaces: [{ id: "orders", repositoryId: "orders", path: "code/orders", flowBases: { [language]: flowBasis } }],
      initial: {
        entry: "step-" + diagram.steps[0].id, targets: [target],
        steps: diagram.steps.map(step => ({ id: "step-" + step.id, label: step.label, sourceStep: reference(step.id) })),
        links: diagram.links.map(link => ({
          id: "link-" + link.id, from: "step-" + link.from, to: "step-" + link.to, sourceLink: reference(link.id),
        })),
      },
      phases: [{ id: "audit", title: "검증 결과 기록", file: "worldmap-plan-audit.json", dependsOn: [] }],
    };
    const phase = { id: "audit", summary: "정책 확인 다음에 결과를 기록합니다.", currentFlowTarget: target.id };
    const planFile = join(folder, task.phases[0].file);
    const taskFile = join(folder, "worldmap-task.json");
    await writeFile(planFile, JSON.stringify({ ...phase, changes: [] }));
    await writeFile(taskFile, JSON.stringify({
      ...task,
      initial: {
        entry: "start", targets: [target],
        steps: [{ id: "start", label: "기존 주문 확인", sourceStep: reference("0") }],
        links: [],
      },
    }));
    let navigations = 0;
    page.on("framenavigated", frame => { if (page.mainFrame() === frame) navigations++; });
    await page.goto(server.url);
    await showTasks(page);
    await page.getByRole("button", { name: task.title, exact: true }).click();
    const planned = page.locator("#task-planned-panel");
    const unavailable = planned.getByText(/계획에서 지정한 일부 코드 흐름을 연결할 수 없습니다/);
    await unavailable.waitFor();
    await planned.locator(".task-step").getByText("기존 주문 확인", { exact: true }).waitFor();
    await atomicSave(taskFile, JSON.stringify(task));
    await unavailable.waitFor({ state: "hidden" });
    await atomicSave(planFile, JSON.stringify({
      ...phase,
      steps: [{ id: "log", label: "검증 결과 기록" }],
      links: [{ id: "audit-after-check", from: "step-" + check.id, to: "log" }],
      changes: [{ id: "log-result", reason: phase.summary, effects: [
        { operation: "add", entity: "step", id: "log" },
        { operation: "add", entity: "link", id: "audit-after-check" },
      ] }],
    }));
    await planned.locator(".task-step[data-change='add']").getByText("검증 결과 기록", { exact: true }).waitFor();
    await page.getByRole("button", { name: "현재 구현 보기", exact: true }).click();
    const current = page.locator("#task-current-panel");
    const sourceWindow = current.getByRole("dialog", { name: "코드 원문" });
    const details = current.locator("#task-current-flow > li").filter({
      has: page.locator(".task-step").getByText("Rules.check(value)", { exact: true }),
    });
    await details.locator("summary").click();
    await details.locator(".task-step").getByText("조건 확인 (value > 10)", { exact: true }).click();
    await sourceWindow.locator(".node-source-highlight").getByText("if (value > 10) return true;", { exact: true }).waitFor();
    assert.ok((await sourceWindow.locator("#node-source-location").textContent()).endsWith(helper + ":3"));
    await page.keyboard.press("Escape");
    const screenshots = process.env.WORLDMAP_METHOD_QA_DIR;
    if (screenshots) await page.screenshot({ path: join(screenshots, language + "-current.png") });
    await atomicSave(join(repository, file), source.replace("Rules.check", "Rules.recheck"));
    const updated = await publishedFlow(page, "orders", file, "checkout", result => result.flowBasis !== flowBasis);
    assert.ok(updated.diagram.steps.some(step => step.label === "Rules.recheck(value)" && step.implementation?.path === helper));
    await planned.getByText(/기준 코드와 계획 갱신/).waitFor();
    task.workspaces[0].flowBases[language] = updated.flowBasis;
    await atomicSave(taskFile, JSON.stringify(task));
    await current.locator(".task-step").getByText("Rules.recheck(value)", { exact: true }).waitFor();
    assert.equal(navigations, 1);
    t.diagnostic("Chrome " + browser.version() + "에서 메서드 본문, 원문과 계획 비교, 같은 탭 갱신 확인");
  });
}

test("Promise.all은 개별 호출 시작과 공동 대기 및 실패를 구분한다", async () => {
  const path = "orders.js";
  const program = `async function run(id) {
  try {
    const result = await Promise.all([
      read(id),
      prepare(id),
    ]);
    save(result);
  } catch { report(); }
}
async function read(id) { return id; }
async function prepare(id) { return id; }
`;
  const graph = resolveScriptGraph(new Map([[path, program]]), "javascript");
  const node = graph.nodes.find(node => node.label === "run");
  const read = async () => program;
  const calls = async (node, lines) => graph.relations.filter(link => link.from === node.id && lines.includes(link.line))
    .map(link => ({ line: link.line, target: graph.nodes.find(node => node.id === link.to) }));
  const evidence = collectStandardPromiseAll(new Map([[path, program]]), "javascript");
  const diagram = await analyzeScriptImplementation(node, read, calls, async file => evidence.get(file) ?? []);
  const first = "호출 시작 (read(id))";
  const second = "호출 시작 (prepare(id))";
  const waiting = "작업 2개의 결과를 기다림 (Promise.all)";
  const started = "호출이 반환된 뒤";
  const startFailed = "호출을 평가하거나 시작하다 예외가 발생할 때";
  const failure = "묶음 생성 또는 대기에 실패할 때";
  const next = diagram.steps.find(step => step.label.startsWith("result = await Promise.all")).label;
  const leadsTo = (from, ...expected) => assert.deepEqual(destinations(diagram, from).sort(), expected.sort(), from);
  leadsTo(first, [started, second], [startFailed, "catch"]);
  leadsTo(second, [started, waiting], [startFailed, "catch"]);
  leadsTo(waiting, ["모든 결과가 준비된 뒤", next], [failure, "catch"]);
  leadsTo(next, [undefined, "save(result)"]);
  for (const [label, line, target] of [[first, 4, "read"], [second, 5, "prepare"]]) {
    const step = diagram.steps.find(step => step.label === label);
    assert.equal(step.line, line);
    assert.equal(step.implementation.sourceNode, graph.nodes.find(node => node.label === target).id);
  }
  assert.match(diagram.steps.find(step => step.label === waiting).note, /계속 진행/);
  assert.ok(diagram.steps.every(step => step.id.startsWith("async-parallel-v1:")));

  for (const source of [
    "async function run(Promise) { return await Promise.all([read(), prepare()]); }",
    "async function run() { Promise.all = custom; return await Promise.all([read(), prepare()]); }",
    "async function run() { return await Promise.all([...tasks]); }",
    "async function run() { return await Promise.all([read(await value), prepare()]); }",
  ]) {
    const evidence = collectStandardPromiseAll(new Map([[path, source]]), "javascript");
    const partial = await analyzeScriptImplementation(node, async () => source, async () => [], async file => evidence.get(file) ?? []);
    assert.ok(partial.steps.every(step => step.id.startsWith("async-v1:")), source);
    assert.ok(partial.steps.every(step => !step.label.startsWith("호출 시작")), source);
  }
  for (const replacement of ["Promise.all = custom;", "globalThis.Promise = custom;",
    'Object.defineProperty(Promise, "all", { value: custom });', "Array.prototype[Symbol.iterator] = custom;",
    "const p = Array.prototype; p[Symbol.iterator] = custom;",
    'const p = Array["prototype"]; Object.defineProperty(p, Symbol.iterator, { value: custom });',
    "globalThis.Array.prototype[Symbol.iterator] = custom;",
    "const Constructor = Array; Constructor.prototype[Symbol.iterator] = custom;",
    "Object.getPrototypeOf([])[Symbol.iterator] = custom;",
    "const items = []; Object.getPrototypeOf(items)[Symbol.iterator] = custom;",
    'const get = Reflect["getPrototypeOf"]; get(items)[Symbol.iterator] = custom;']) {
    assert.equal(collectStandardPromiseAll(new Map([[path, program], ["replacement.js", replacement]]),
      "javascript").size, 0, replacement);
  }
});

for (const [language, extension] of [["typescript", "ts"], ["javascript", "js"]]) {
  test(language + " 작업에서 Promise.all의 시작과 대기를 예정 흐름과 비교한다", { timeout: 35_000 }, async t => {
    const { root, project, after } = await makeWorkspace(t);
    const repository = join(root, "orders");
    const tasks = join(root, "tasks");
    const folder = join(tasks, "checkout");
    const config = join(project, ".worldmap");
    await mkdir(repository);
    await mkdir(folder, { recursive: true });
    await mkdir(config);
    execFileSync("git", ["-C", repository, "init", "--quiet"], { env: gitEnvironment });
    await writeFile(join(config, "repository.json"), JSON.stringify({ id: "orders", path: repository }));
    const file = "checkout." + extension;
    const override = join(repository, "promise-config." + extension);
    const arg = extension === "ts" ? "value: number" : "value";
    const untouched = "export function configure() {}";
    await writeFile(override, untouched);
    await writeFile(join(repository, file), [
      "export async function checkout(" + arg + ") {",
      "  try {",
      "    const result = await Promise.all([",
      "      load(value),",
      "      prepare(value),",
      "    ]);",
      "    return result;",
      "  } catch { return []; }",
      "}",
      "async function load(" + arg + ") { return value; }",
      "async function prepare(" + arg + ") { return value + 1; }",
    ].join("\n"));
    const server = await startServer(project, undefined, ["--tasks-dir", tasks]);
    after.push(() => server.stop());
    const browser = await chromium.launch({ executablePath: chrome });
    after.unshift(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, baseURL: server.url });
    page.setDefaultTimeout(7_000);
    const { diagram, flowBasis } = await publishedFlow(page, "orders", file, "checkout");
    const wait = diagram.steps.find(step => step.label === "작업 2개의 결과를 기다림 (Promise.all)");
    const first = diagram.steps.find(step => step.label === "호출 시작 (load(value))");
    assert.equal(wait?.line, 3);
    assert.equal(first?.implementation?.path, file);
    const reference = id => ({ target: "checkout", id });
    const target = { id: "checkout", kind: "existing", workspace: "orders", file, name: "checkout" };
    const task = {
      schemaVersion: 1, id: "checkout", title: language + " 공동 대기 비교", changesExistingBehavior: true,
      workspaces: [{ id: "orders", repositoryId: "orders", path: "code/orders", flowBases: { [language]: flowBasis } }],
      initial: {
        entry: "step-" + diagram.steps[0].id, targets: [target],
        steps: diagram.steps.map(step => ({ id: "step-" + step.id, label: step.label, sourceStep: reference(step.id) })),
        links: diagram.links.map(link => ({
          id: "link-" + link.id, from: "step-" + link.from, to: "step-" + link.to, sourceLink: reference(link.id),
        })),
      },
      phases: [{ id: "plan", title: "묶음 실패 기록", file: "worldmap-plan-log.json", dependsOn: [] }],
    };
    await writeFile(join(folder, "worldmap-task.json"), JSON.stringify(task));
    const failure = diagram.steps.find(step => step.label === "catch");
    await writeFile(join(folder, task.phases[0].file), JSON.stringify({
      id: "plan", summary: "오류를 처리할 때 실패를 기록합니다.", currentFlowTarget: target.id,
      steps: [{ id: "log", label: "묶음 실패 기록 추가" }],
      links: [{ id: "report", from: "step-" + failure.id, to: "log" }],
      changes: [{ id: "report-failure", reason: "오류 처리 결과를 보존합니다.", effects: [
        { operation: "add", entity: "step", id: "log" },
        { operation: "add", entity: "link", id: "report" },
      ] }],
    }));
    let navigations = 0;
    page.on("framenavigated", frame => { if (page.mainFrame() === frame) navigations++; });
    await page.goto(server.url);
    await showTasks(page);
    await page.getByRole("button", { name: task.title, exact: true }).click();
    const planned = page.locator("#task-planned-panel");
    await planned.locator(".task-step[data-change='add']").getByText("묶음 실패 기록 추가", { exact: true }).waitFor();
    await page.getByRole("button", { name: "현재 구현 보기", exact: true }).click();
    const current = page.locator("#task-current-panel");
    await current.getByText("묶음 생성 또는 대기에 실패할 때 →", { exact: true }).waitFor();
    await current.getByText(/이미 시작한 다른 작업은 계속 진행/).waitFor();
    await current.locator(".task-step").getByText(first.label, { exact: true }).click();
    const sourceWindow = current.getByRole("dialog", { name: "코드 원문" });
    await sourceWindow.locator(".node-source-highlight").getByText("load(value),", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    const screenshots = process.env.WORLDMAP_PROMISE_ALL_QA_DIR;
    if (screenshots) await page.screenshot({ path: join(screenshots, language + "-current.png") });

    await atomicSave(override, "const items = []; Object.getPrototypeOf(items)[Symbol.iterator] = replacement;\n" + untouched);
    const replaced = await publishedFlow(page, "orders", file, "checkout", result => result.flowBasis !== flowBasis);
    assert.ok(!replaced.diagram.steps.some(step => step.label === wait.label));
    await planned.getByText(/기준 코드와 계획 갱신/).waitFor();
    await atomicSave(override, untouched);
    await current.locator(".task-step").getByText(wait.label, { exact: true }).waitFor();
    assert.equal(navigations, 1);
    t.diagnostic("Chrome " + browser.version() + "에서 표준 호출 교체와 복원, 시작 및 대기, 계획과 원문을 같은 탭에서 확인");
  });
}

test("스크립트 구현 요약과 핵심 흐름에서 조건과 대기 및 오류를 유지한다", async () => {
  const path = "orders.js";
  const node = { id: "javascript:" + path + ":run", kind: "function", path, line: 1, label: "run" };
  const source = [
    "async function run(size) {",
    "  if (size > 10) throw tooLarge;",
    "  await transfer(size);",
    "  return true;",
    "}",
  ].join("\n");
  const diagram = await analyzeScriptImplementation(node, async () => source, async () => []);
  assert.match(diagram.summary, /size > 10/);
  assert.match(diagram.summary, /예외|오류/);
  assert.match(diagram.summary, /transfer/);
  const { flow, files } = projectKeyFlow(diagram);
  assert.deepEqual(files, [path]);
  const condition = flow.steps.find(step => /조건 확인/.test(step.label));
  const called = flow.steps.find(step => /transfer/.test(step.label));
  const error = flow.steps.find(step => /예외를 던짐/.test(step.label));
  assert.ok(flow.links.some(link => link.from === condition.id && link.to === called.id && link.condition === "거짓"));
  assert.ok(flow.links.some(link => link.from === condition.id && link.to === error.id && link.condition === "참"));
  assert.ok(flow.partial, "외부 호출의 상세는 미확인으로 유지해야 합니다.");
  const limited = await analyzeScriptImplementation(node, async () =>
    "async function run() {\n" + "  await 1;\n".repeat(260) + "}", async () => []);
  assert.equal(limited.partial, true);
});

test("세 언어의 같은 배송 조건을 핵심 흐름과 원문 및 예정 흐름에서 확인한다", { timeout: 55_000 }, async t => {
  const { root, project, after } = await makeWorkspace(t);
  const repository = join(root, "dispatch");
  const tasks = join(root, "tasks");
  const config = join(project, ".worldmap");
  await mkdir(repository);
  execFileSync("git", ["-C", repository, "init", "--quiet"], { env: gitEnvironment });
  await mkdir(config);
  await writeFile(join(config, "repository.json"), JSON.stringify({ id: "dispatch", path: repository }));
  const sample = extension => {
    if (extension === "swift") return [
      "enum DispatchError: Error { case tooLarge }",
      "enum Dispatch {",
      "  static func submit(_ size: Int) async throws {",
      "    if size > 10 { throw DispatchError.tooLarge }",
      "    await Sender.send(size)",
      "  }",
      "}",
      "enum Sender { static func send(_ size: Int) async { return } }",
    ].join("\n");
    const arg = extension === "ts" ? "size: number" : "size";
    return [
      "export class Dispatch {",
      "  static async submit(" + arg + ") {",
      '    if (size > 10) throw "too large";',
      "    await Sender.send(size);",
      "  }",
      "}",
      "class Sender { static async send(" + arg + ") { return; } }",
    ].join("\n");
  };
  const cases = [
    { extension: "swift", name: "Swift", basis: undefined, declaration: "Dispatch.submit(_:)" },
    { extension: "ts", name: "TypeScript", basis: "typescript", declaration: "Dispatch.submit" },
    { extension: "js", name: "JavaScript", basis: "javascript", declaration: "Dispatch.submit" },
  ].map(item => ({ ...item, file: "Dispatch." + item.extension, source: sample(item.extension) }));
  await Promise.all(cases.map(item => mkdir(join(tasks, item.extension + "-dispatch"), { recursive: true })));
  await Promise.all(cases.map(item => writeFile(join(repository, item.file), item.source)));
  const { environment } = await setupCodexFixture(root, after);
  const server = await startServer(project, environment, ["--tasks-dir", tasks, "--codex-chat"]);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 950 }, baseURL: server.url });
  page.setDefaultTimeout(8_000);
  const screenshots = process.env.WORLDMAP_THREE_LANGUAGE_QA_DIR;
  for (const item of cases) {
    const { file, declaration, name, basis } = item;
    const { diagram, flowBasis } = await publishedFlow(page, "dispatch", file, declaration);
    item.flowBasis = flowBasis;
    assert.match(diagram.summary, /size > 10/);
    const end = diagram.steps.find(step => /너무|tooLarge|too large/.test(step.label));
    const send = diagram.steps.find(step => /Sender\.send/.test(step.label));
    const check = diagram.steps.find(step => step.label.includes("size > 10"));
    assert.ok(end && check && send?.implementation?.path === file, name);
    assert.ok(diagram.links.some(link => link.from === check.id && link.to === end.id && link.condition === "참"), name);
    assert.ok(diagram.links.some(link => link.from === check.id && link.to === send.id && link.condition === "거짓"), name);
    const id = item.extension + "-dispatch";
    const folder = join(tasks, id);
    const target = { id: "dispatch", kind: "existing", workspace: "orders", file, name: declaration };
    item.task = {
      schemaVersion: 1, id, title: name + " 배송 조건 비교", changesExistingBehavior: true,
      workspaces: [{ id: "orders", repositoryId: "dispatch", path: "code/orders",
        ...(basis ? { flowBases: { [basis]: flowBasis } } : { flowBasis }) }],
      initial: {
        entry: "step-" + diagram.steps[0].id, targets: [target],
        steps: diagram.steps.map(step => ({ id: "step-" + step.id, label: step.label,
          sourceStep: { target: target.id, id: step.id } })),
        links: diagram.links.map(link => ({ id: "link-" + link.id, from: "step-" + link.from, to: "step-" + link.to,
          sourceLink: { target: target.id, id: link.id } })),
      },
      phases: [{ id: "limit", title: "배송 한도 조정", file: "worldmap-plan-limit.json", dependsOn: [] }],
    };
    item.taskFile = join(folder, "worldmap-task.json");
    await writeFile(item.taskFile, JSON.stringify(item.task));
    await writeFile(join(folder, "worldmap-plan-limit.json"), JSON.stringify({
      id: "limit", summary: "배송 한도를 20으로 바꿉니다.", currentFlowTarget: target.id,
      changes: [{ id: "raise-limit", reason: "배송 한도를 높입니다.", effects: [
        { operation: "modify", entity: "step", id: "step-" + check.id, label: "예정 조건 size > 20" },
      ] }],
    }));
  }
  let navigations = 0;
  page.on("framenavigated", frame => { if (page.mainFrame() === frame) navigations++; });
  await page.goto(server.url);
  const composer = page.getByRole("textbox", { name: "메시지" });
  const core = page.getByRole("region", { name: "핵심 흐름" });
  for (const item of cases) {
    const answer = page.getByText("배송 검증의 핵심 흐름을 요청했습니다.", { exact: true });
    const count = await answer.count();
    await composer.fill("배송 검증을 " + item.name + " 핵심 흐름으로 보여 줘.");
    await composer.press("Enter");
    await answer.nth(count).waitFor();
    await core.getByText(/Sender\.send/).first().waitFor();
    await core.getByText(/오류로 중단|예외를 던짐/).first().waitFor();
    if (screenshots) await page.screenshot({ path: join(screenshots, item.extension + "-project.png") });
    await page.getByRole("button", { name: "전체 지도 보기", exact: true }).click();
  }
  await showTasks(page);
  const current = page.locator("#task-current-panel");
  const planned = page.locator("#task-planned-panel");
  for (const item of cases) {
    await page.getByRole("button", { name: item.task.title, exact: true }).click();
    await planned.locator(".task-step").getByText("예정 조건 size > 20", { exact: true }).waitFor();
    await page.getByRole("button", { name: "현재 구현 보기", exact: true }).click();
    await current.locator("#task-current-summary").getByText(/size > 10/).waitFor();
    await current.locator(".task-step").getByText(/size > 10/).first().click();
    const source = current.getByRole("dialog", { name: "코드 원문" });
    await source.locator(".node-source-highlight").getByText(/size > 10/).waitFor();
    assert.ok((await source.locator("#node-source-location").textContent()).includes(item.file + ":"));
    await page.keyboard.press("Escape");
    if (screenshots) await page.screenshot({ path: join(screenshots, item.extension + "-current.png") });
  }
  const changed = cases.at(-1);
  await atomicSave(join(repository, changed.file), changed.source.replace("size > 10", "size > 12"));
  const update = await publishedFlow(page, "dispatch", changed.file, changed.declaration,
    result => result.flowBasis !== changed.flowBasis);
  await planned.getByText(/기준 코드와 계획 갱신/).waitFor();
  changed.task.workspaces[0].flowBases[changed.basis] = update.flowBasis;
  await atomicSave(changed.taskFile, JSON.stringify(changed.task));
  // 코드 수정으로 순서와 ID는 유지되므로 원래 예정 단계가 다시 연결된다.
  await current.locator("#task-current-summary").getByText(/size > 12/).waitFor();
  for (const item of cases.slice(0, -1)) {
    const unchanged = await publishedFlow(page, "dispatch", item.file, item.declaration);
    assert.equal(unchanged.flowBasis, item.flowBasis, item.name);
  }
  assert.equal(navigations, 1);
  t.diagnostic("Chrome " + browser.version() + "에서 세 언어의 같은 배송 조건, 정적 호출, 원문, 계획과 같은 탭의 독립 갱신 확인");
});

test("반복의 반환 대기와 catch를 거친 뒤 finally가 기존 결과를 정리한다", async () => {
  const path = "orders.js";
  const node = { id: "javascript:" + path + ":run", kind: "function", path, line: 1, label: "run" };
  const source = `async function run(items, stop, recover) {
  try {
    for (const item of items) {
      if (stop) return await read(item);
      await record(item);
    }
    await flush();
  } catch (error) {
    if (recover) return 2;
    throw error;
  } finally {
    await release();
  }
  return 3;
}`;
  const diagram = await analyzeScriptImplementation(node, async () => source, async () => []);
  const loopError = "실패 후 반복 종료 처리 (items)";
  const loopReturn = "반환 전 반복 종료 처리 (items)";
  const pendingReturn = "반환 준비 (return await read(item);)";
  const normalFinally = "정상 진행 후 정리 (await release())";
  const returnFinally = "반환 전 정리 (await release())";
  const failureFinally = "실패 후 정리 (await release())";
  const finalError = "함수가 반환한 Promise 거절";
  const caught = "catch (error)";
  const leadsTo = (from, ...expected) => assert.deepEqual(destinations(diagram, from).sort(), expected.sort(), from);
  leadsTo("await read(item)", ["대기가 정상 완료된 뒤", pendingReturn], ["대상 평가 또는 대기에 실패할 때", loopError]);
  leadsTo(pendingReturn, [undefined, loopReturn]);
  leadsTo(loopReturn, ["반복의 종료 처리가 정상 완료된 뒤", returnFinally], ["반복의 종료 처리에 실패할 때", caught]);
  leadsTo(loopError, ["반복 종료 처리 후 기존 오류 전달", caught]);
  leadsTo("await flush()", ["대기가 정상 완료된 뒤", normalFinally], ["대상 평가 또는 대기에 실패할 때", caught]);
  leadsTo("반환 준비 (return 2;)", [undefined, returnFinally]);
  leadsTo("throw error;", ["예외를 던질 때", failureFinally]);
  leadsTo(normalFinally, ["정리가 정상 완료된 뒤", "return 3;"], ["정리 대상 평가 또는 대기에 실패할 때", finalError]);
  leadsTo(returnFinally, ["정리가 정상 완료된 뒤", "보류한 반환 처리 재개"], ["정리 대상 평가 또는 대기에 실패할 때", finalError]);
  leadsTo(failureFinally, ["정리가 정상 완료돼 기존 오류를 전달할 때", finalError],
    ["정리 대상 평가 또는 대기에 실패할 때", finalError]);
  for (const label of [normalFinally, returnFinally, failureFinally]) {
    assert.equal(diagram.steps.find(step => step.label === label).line, 12);
  }
  assert.ok(diagram.steps.every(step => step.id.startsWith("async-catch-finally-v1:")));

  const returning = await analyzeScriptImplementation(node, async () =>
    "async function run(items) { for (const item of items) return await item; }", async () => []);
  assert.ok(returning.steps.every(step => step.id.startsWith("async-loop-return-v1:")));
  assert.deepEqual(destinations(returning, "보류한 반환 처리 재개"), []);
});

for (const [language, extension] of [["typescript", "ts"], ["javascript", "js"]]) {
  test(language + " 작업에서 반복의 대기, 중단과 반환의 정리를 예정 흐름과 비교한다", { timeout: 35_000 }, async t => {
    const { root, project, after } = await makeWorkspace(t);
    const repository = join(root, "orders");
    const tasks = join(root, "tasks");
    const folder = join(tasks, "checkout");
    const config = join(project, ".worldmap");
    await mkdir(repository);
    await mkdir(folder, { recursive: true });
    await mkdir(config);
    execFileSync("git", ["-C", repository, "init", "--quiet"], { env: gitEnvironment });
    await writeFile(join(config, "repository.json"), JSON.stringify({ id: "orders", path: repository }));
    const file = "checkout." + extension;
    const helper = "inspect." + extension;
    const itemType = extension === "ts" ? ": string" : "";
    const itemsType = extension === "ts" ? ": string[]" : "";
    const source = [
      'import { inspect, recheck } from "./inspect.js";',
      "export async function checkout(items" + itemsType + ") {",
      "  try {",
      "    for (const item of items) {",
      '      if (item === "stop") break;',
      '      if (item === "early") return "early";',
      "      await inspect(item);",
      "      save(item);",
      "    }",
      "  } catch {",
      '    return "failed";',
      "  }",
      '  return "complete";',
      "}",
      "function save(item" + itemType + ") { return item; }",
    ].join("\n");
    await writeFile(join(repository, file), source);
    await writeFile(join(repository, helper), [
      "export function inspect(item" + itemType + ") { return item; }",
      "export function recheck(item" + itemType + ") { return item; }",
    ].join("\n"));
    const server = await startServer(project, undefined, ["--tasks-dir", tasks]);
    after.push(() => server.stop());
    const browser = await chromium.launch({ executablePath: chrome });
    after.unshift(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, baseURL: server.url });
    page.setDefaultTimeout(7_000);
    const { diagram, flowBasis } = await publishedFlow(page, "orders", file, "checkout");
    const step = label => {
      const match = diagram.steps.find(step => step.label === label);
      assert.ok(match, label);
      return match;
    };
    const awaiting = step("await inspect(item)");
    const cleanup = step("실패 후 반복 종료 처리 (items)");
    const stopping = step("중단 전 반복 종료 처리 (items)");
    const returning = step("반환 전 반복 종료 처리 (items)");
    const resumed = step("보류한 반환 처리 재개");
    const loop = step("items의 항목을 하나씩 순회");
    const save = step("save(item)");
    const handler = step("catch");
    const link = (from, to, condition) => diagram.links.some(link => link.from === from.id &&
      link.to === to.id && link.condition === condition);
    assert.equal(awaiting.implementation.path, helper);
    assert.equal(cleanup.line, 4);
    assert.ok(link(awaiting, save, "대기가 정상 완료된 뒤"));
    assert.ok(link(save, loop, "다음 항목 확인"));
    assert.ok(link(awaiting, cleanup, "대상 평가 또는 대기에 실패할 때"));
    assert.ok(link(cleanup, handler, "반복 종료 처리 후 기존 오류 전달"));
    assert.ok(link(step("break;"), stopping, undefined));
    assert.ok(link(stopping, step('return "complete";'), "반복의 종료 처리가 정상 완료된 뒤"));
    assert.ok(link(returning, resumed, "반복의 종료 처리가 정상 완료된 뒤"));
    for (const exit of [stopping, returning]) {
      assert.ok(link(exit, handler, "반복의 종료 처리에 실패할 때"));
    }
    const target = { id: "checkout", kind: "existing", workspace: "orders", file, name: "checkout" };
    const reference = id => ({ target: target.id, id });
    const plan = {
      schemaVersion: 1, id: "checkout", title: language + " 반복 대기 비교", changesExistingBehavior: true,
      workspaces: [{ id: "orders", repositoryId: "orders", path: "code/orders", flowBases: { [language]: flowBasis } }],
      initial: {
        entry: "step-" + diagram.steps[0].id, targets: [target],
        steps: diagram.steps.map(step => ({ id: "step-" + step.id, label: step.label, sourceStep: reference(step.id) })),
        links: diagram.links.map(link => ({
          id: "link-" + link.id, from: "step-" + link.from, to: "step-" + link.to, sourceLink: reference(link.id),
        })),
      },
      phases: [{ id: "notice", title: "대기 실패 기록", file: "worldmap-plan-notice.json", dependsOn: [] }],
    };
    const legacy = {
      ...plan,
      initial: {
        entry: "before", targets: [target],
        steps: [
          { id: "before", label: "기존 주문 처리", sourceStep: reference("async-loop-await-v1:0") },
          { id: "old-loop", label: "기존 반복 계획", sourceStep: reference("async-loop-await-v1:1") },
        ],
        links: [{ id: "first", from: "before", to: "old-loop", sourceLink: reference("async-loop-await-v1:0") }],
      },
    };
    const taskFile = join(folder, "worldmap-task.json");
    const phaseFile = join(folder, plan.phases[0].file);
    const phase = { id: "notice", summary: "반복 종료 뒤 대기 실패를 기록합니다.", currentFlowTarget: target.id };
    await writeFile(taskFile, JSON.stringify(legacy));
    await writeFile(phaseFile, JSON.stringify({ ...phase, changes: [] }));
    let navigations = 0;
    page.on("framenavigated", frame => { if (page.mainFrame() === frame) navigations++; });
    await page.goto(server.url);
    await showTasks(page);
    await page.getByRole("button", { name: plan.title, exact: true }).click();
    const planned = page.locator("#task-planned-panel");
    const unavailable = planned.getByText(/계획에서 지정한 일부 코드 흐름을 연결할 수 없습니다/);
    await unavailable.waitFor();
    await planned.locator(".task-step").getByText("기존 반복 계획", { exact: true }).waitFor();
    await atomicSave(taskFile, JSON.stringify(plan));
    await unavailable.waitFor({ state: "hidden" });
    await atomicSave(phaseFile, JSON.stringify({
      ...phase,
      steps: [{ id: "notice-step", label: "대기 실패 기록" }],
      links: [{ id: "send-notice", from: "step-" + cleanup.id, to: "notice-step" }],
      changes: [{ id: "notice", reason: phase.summary, effects: [
        { operation: "add", entity: "step", id: "notice-step" },
        { operation: "add", entity: "link", id: "send-notice" },
      ] }],
    }));
    const plannedRow = label => planned.locator("#task-flow > li").filter({
      has: page.locator(".task-step").getByText(label, { exact: true }),
    });
    await plannedRow(cleanup.label).locator(".task-branch[data-change='add']").getByText("대기 실패 기록", { exact: true }).waitFor();
    await plannedRow(save.label).waitFor();
    assert.equal(await plannedRow(save.label).locator(".task-branch[data-change='add']").count(), 0);
    const screenshots = process.env.WORLDMAP_SCRIPT_LOOP_AWAIT_QA_DIR;
    if (screenshots) await page.screenshot({ path: join(screenshots, language + "-planned.png") });
    await page.getByRole("button", { name: "현재 구현 보기", exact: true }).click();
    const current = page.locator("#task-current-panel");
    const sourceWindow = current.getByRole("dialog", { name: "코드 원문" });
    await current.getByText("반복 종료 처리 후 기존 오류 전달 →", { exact: true }).waitFor();
    for (const exit of [stopping, returning]) {
      const exitRow = current.locator("#task-current-flow > li").filter({
        has: page.locator(".task-step").getByText(exit.label, { exact: true }),
      });
      const failure = exitRow.locator(".task-branch").filter({
        has: page.getByText("반복의 종료 처리에 실패할 때 →", { exact: true }),
      });
      await failure.getByText("catch", { exact: true }).waitFor();
    }
    for (const [label, snippet, line] of [
      [awaiting.label, "await inspect(item);", 7], [cleanup.label, "for (const item of items) {", 4],
      [stopping.label, "for (const item of items) {", 4], [returning.label, "for (const item of items) {", 4],
    ]) {
      await current.locator(".task-step").getByText(label, { exact: true }).click();
      await sourceWindow.locator(".node-source-highlight").getByText(snippet, { exact: true }).waitFor();
      assert.ok((await sourceWindow.locator("#node-source-location").textContent()).endsWith(file + ":" + line));
      await page.keyboard.press("Escape");
    }
    if (screenshots) await page.screenshot({ path: join(screenshots, language + "-current.png") });
    await atomicSave(join(repository, file), source.replace("await inspect(item)", "await recheck(item)"));
    const updated = await publishedFlow(page, "orders", file, "checkout", result => result.flowBasis !== flowBasis);
    assert.ok(updated.diagram.steps.some(step => step.label === "await recheck(item)"));
    await planned.getByText(/기준 코드와 계획 갱신/).waitFor();
    plan.workspaces[0].flowBases[language] = updated.flowBasis;
    await atomicSave(taskFile, JSON.stringify(plan));
    await current.locator(".task-step").getByText("await recheck(item)", { exact: true }).waitFor();
    assert.equal(navigations, 1);
    t.diagnostic("Chrome " + browser.version() + "에서 대기, 중단 및 반환의 정리 경로와 예정 변경, 원문과 같은 탭 갱신 확인");
  });
}

for (const [language, extension] of [["typescript", "ts"], ["javascript", "js"]]) {
  test(language + " 작업에서 catch와 finally 및 반복의 반환 대기를 예정 흐름과 비교한다", { timeout: 35_000 }, async t => {
    const { root, project, after } = await makeWorkspace(t);
    const repository = join(root, "orders");
    const tasks = join(root, "tasks");
    const folder = join(tasks, "checkout");
    const config = join(project, ".worldmap");
    await mkdir(repository);
    await mkdir(folder, { recursive: true });
    await mkdir(config);
    execFileSync("git", ["-C", repository, "init", "--quiet"], { env: gitEnvironment });
    await writeFile(join(config, "repository.json"), JSON.stringify({ id: "orders", path: repository }));
    const file = "checkout." + extension;
    const type = extension === "ts" ? ": { read(entry: string): Promise<string>; reload(entry: string): Promise<string>; close(): Promise<void> }" : "";
    const entries = extension === "ts" ? ": string[]" : "";
    const source = [
      "export async function checkout(file" + type + ", entries" + entries + ") {",
      "  try {",
      "    for (const entry of entries) {",
      "      return await file.read(entry);",
      "    }",
      "  } catch (error) {",
      "    throw error;",
      "  } finally {",
      "    await file.close();",
      "  }",
      "}",
    ].join("\n");
    await writeFile(join(repository, file), source);

    const server = await startServer(project, undefined, ["--tasks-dir", tasks]);
    after.push(() => server.stop());
    const browser = await chromium.launch({ executablePath: chrome });
    after.unshift(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, baseURL: server.url });
    page.setDefaultTimeout(7_000);
    const { diagram, flowBasis } = await publishedFlow(page, "orders", file, "checkout");
    const returning = diagram.steps.find(step => step.label === "반환 전 정리 (await file.close())");
    const failing = diagram.steps.find(step => step.label === "실패 후 정리 (await file.close())");
    assert.equal(returning?.line, 9);
    assert.equal(failing?.line, 9);
    assert.notEqual(returning.id, failing.id);
    assert.deepEqual(destinations(diagram, "실패 후 반복 종료 처리 (entries)"), [
      ["반복 종료 처리 후 기존 오류 전달", "catch (error)"],
    ]);
    assert.deepEqual(destinations(diagram, "throw error;"), [["예외를 던질 때", failing.label]]);
    const target = { id: "checkout", kind: "existing", workspace: "orders", file, name: "checkout" };
    const fromSource = id => ({ target: "checkout", id });
    const task = {
      schemaVersion: 1, id: "checkout", title: language + " 정리 비교", changesExistingBehavior: true,
      workspaces: [{ id: "orders", repositoryId: "orders", path: "code/orders", flowBases: { [language]: flowBasis } }],
      initial: {
        entry: "step-" + diagram.steps[0].id, targets: [target],
        steps: diagram.steps.map(step => ({ id: "step-" + step.id, label: step.label, sourceStep: fromSource(step.id) })),
        links: diagram.links.map(link => ({
          id: "link-" + link.id, from: "step-" + link.from, to: "step-" + link.to, sourceLink: fromSource(link.id),
        })),
      },
      phases: [{ id: "log", title: "읽기 실패 기록", file: "worldmap-plan-log.json", dependsOn: [] }],
    };
    const taskFile = join(folder, "worldmap-task.json");
    const planFile = join(folder, task.phases[0].file);
    const phase = { id: "log", summary: "읽기 실패를 기록합니다.", currentFlowTarget: "checkout" };
    const legacy = {
      ...task,
      initial: {
        entry: "entry", targets: [target],
        steps: [
          { id: "entry", label: "이전 주문 처리", sourceStep: fromSource("async-v1:0") },
          { id: "cleanup", label: "이전 정리 계획", sourceStep: fromSource("async-v1:1") },
        ],
        links: [{ id: "start", from: "entry", to: "cleanup", sourceLink: fromSource("async-v1:0") }],
      },
    };
    await writeFile(planFile, JSON.stringify({ ...phase, changes: [] }));
    await writeFile(taskFile, JSON.stringify(legacy));

    let navigations = 0;
    page.on("framenavigated", frame => { if (page.mainFrame() === frame) navigations++; });
    await page.goto(server.url);
    await showTasks(page);
    await page.getByRole("button", { name: task.title, exact: true }).click();
    const planned = page.locator("#task-planned-panel");
    const unavailable = planned.getByText(/계획에서 지정한 일부 코드 흐름을 연결할 수 없습니다/);
    await unavailable.waitFor();
    await planned.locator(".task-step").getByText("이전 정리 계획", { exact: true }).waitFor();
    await atomicSave(taskFile, JSON.stringify(task));
    await unavailable.waitFor({ state: "hidden" });
    await atomicSave(planFile, JSON.stringify({
      ...phase,
      steps: [{ id: "log-step", label: "읽기 실패 기록" }],
      links: [{ id: "send-log", from: "step-" + failing.id, to: "log-step" }],
      changes: [{ id: "log", reason: "읽기 실패 뒤의 처리에 기록을 추가합니다.", effects: [
        { operation: "add", entity: "step", id: "log-step" },
        { operation: "add", entity: "link", id: "send-log" },
      ] }],
    }));
    await planned.locator(".task-step[data-change='add']").getByText("읽기 실패 기록", { exact: true }).waitFor();
    const plannedRow = label => planned.locator("#task-flow > li").filter({
      has: page.locator(".task-step").getByText(label, { exact: true }),
    });
    await plannedRow(returning.label).waitFor();
    assert.equal(await plannedRow(returning.label).locator(".task-branch[data-change='add']").count(), 0);
    await plannedRow(failing.label).locator(".task-branch[data-change='add']").getByText("읽기 실패 기록", { exact: true }).waitFor();
    const screenshots = process.env.WORLDMAP_SCRIPT_FINALLY_QA_DIR;
    if (screenshots) await page.screenshot({ path: join(screenshots, language + "-planned.png") });

    await page.getByRole("button", { name: "현재 구현 보기", exact: true }).click();
    const current = page.locator("#task-current-panel");
    const sourceWindow = current.getByRole("dialog", { name: "코드 원문" });
    for (const [label, snippet, line] of [
      [returning.label, "await file.close();", 9], [failing.label, "await file.close();", 9],
      ["await file.read(entry)", "return await file.read(entry);", 4],
    ]) {
      await current.locator(".task-step").getByText(label, { exact: true }).click();
      await sourceWindow.locator(".node-source-highlight").getByText(snippet, { exact: true }).waitFor();
      assert.ok((await sourceWindow.locator("#node-source-location").textContent()).endsWith(file + ":" + line));
      await page.keyboard.press("Escape");
    }
    if (screenshots) await page.screenshot({ path: join(screenshots, language + "-current.png") });
    await atomicSave(join(repository, file), source.replace("await file.read(entry)", "await file.reload(entry)"));
    const updated = await publishedFlow(page, "orders", file, "checkout", result => result.flowBasis !== flowBasis);
    await planned.getByText(/기준 코드와 계획 갱신/).waitFor();
    task.workspaces[0].flowBases[language] = updated.flowBasis;
    await atomicSave(taskFile, JSON.stringify(task));
    await current.locator(".task-step").getByText("await file.reload(entry)", { exact: true }).waitFor();
    assert.equal(navigations, 1);
    t.diagnostic("Chrome " + browser.version() + "에서 반복 반환 대기, catch와 finally, 예정 변경, 원문과 같은 탭 갱신 확인");
  });
}

for (const language of ["typescript", "javascript"]) {
  test(language + " 작업에서 await의 처리와 실패를 예정 흐름과 비교한다", { timeout: 35_000 }, async t => {
    const { root, project, after } = await makeWorkspace(t);
    const repository = join(root, "orders");
    const tasks = join(root, "tasks");
    const taskFolder = join(tasks, "checkout");
    const config = join(project, ".worldmap");
    await mkdir(repository);
    await mkdir(config);
    await mkdir(taskFolder, { recursive: true });
    execFileSync("git", ["-C", repository, "init", "--quiet"], { env: gitEnvironment });
    await writeFile(join(config, "repository.json"), JSON.stringify({ id: "orders", path: repository }));
    const extension = language === "typescript" ? "ts" : "js";
    const type = language === "typescript" ? ": number" : "";
    const file = "checkout." + extension;
    const helper = "load." + extension;
    const source = [
      'import { load, reload } from "./load.js";',
      "export async function checkout(id" + type + ") {",
      "  try {",
      "    await load(id);",
      "  } catch {",
      '    return "retry";',
      "  }",
      '  return "complete";',
      "}",
    ].join("\n");
    await writeFile(join(repository, file), source);
    await writeFile(join(repository, helper), [
      "export async function load(id" + type + ") { return id; }",
      "export async function reload(id" + type + ") { return id + 1; }",
    ].join("\n"));

    const server = await startServer(project, undefined, ["--tasks-dir", tasks]);
    after.push(() => server.stop());
    const browser = await chromium.launch({ executablePath: chrome });
    after.unshift(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, baseURL: server.url });
    page.setDefaultTimeout(7_000);
    const { diagram, flowBasis } = await publishedFlow(page, "orders", file, "checkout");
    const awaiting = diagram.steps.find(step => step.label === "await load(id)");
    const handler = diagram.steps.find(step => step.label === "catch");
    const normal = diagram.steps.find(step => step.label === 'return "complete";');
    const retry = diagram.steps.find(step => step.label === 'return "retry";');
    assert.equal(awaiting?.line, 4);
    assert.equal(handler?.line, 5);
    assert.equal(awaiting?.implementation?.path, helper);
    const failed = diagram.links.find(link => link.from === awaiting.id && link.to === handler.id);
    assert.equal(failed?.condition, "대상 평가 또는 대기에 실패할 때");
    assert.equal(diagram.links.find(link => link.from === awaiting.id && link.to === normal.id)?.condition, "대기가 정상 완료된 뒤");
    assert.ok(diagram.links.some(link => link.from === handler.id && link.to === retry.id));
    assert.ok(!diagram.links.some(link => link.from === retry.id));
    assert.ok(!diagram.steps.some(step => step.label === "함수가 반환한 Promise 거절"));
    const fromSource = id => ({ target: "checkout", id });
    const task = {
      schemaVersion: 1, id: "checkout", title: language + " 대기 비교", changesExistingBehavior: true,
      workspaces: [{ id: "orders", repositoryId: "orders", path: "code/orders", flowBases: { [language]: flowBasis } }],
      initial: {
        entry: "wait",
        targets: [{ id: "checkout", kind: "existing", workspace: "orders", file, name: "checkout" }],
        steps: [
          { id: "wait", label: "기존 대기", sourceStep: fromSource(awaiting.id) },
          { id: "handler", label: "기존 실패 처리", sourceStep: fromSource(handler.id) },
        ],
        links: [{ id: "failure", from: "wait", to: "handler", sourceLink: fromSource(failed.id) }],
      },
      phases: [{ id: "notify", title: "실패 알림", file: "worldmap-plan-notify.json", dependsOn: [] }],
    };
    const taskFile = join(taskFolder, "worldmap-task.json");
    await writeFile(taskFile, JSON.stringify(task));
    await writeFile(join(taskFolder, task.phases[0].file), JSON.stringify({
      id: "notify", summary: "실패를 알립니다.", currentFlowTarget: "checkout",
      steps: [{ id: "notice", label: "실패 알림 전송" }],
      links: [{ id: "send-notice", from: "handler", to: "notice" }],
      changes: [{ id: "notice", reason: "실패를 알립니다.", effects: [
        { operation: "add", entity: "step", id: "notice" },
        { operation: "add", entity: "link", id: "send-notice" },
      ] }],
    }));
    let navigations = 0;
    page.on("framenavigated", frame => { if (frame === page.mainFrame()) navigations++; });
    await page.goto(server.url);
    await showTasks(page);
    await page.getByRole("button", { name: task.title, exact: true }).click();
    const planned = page.locator("#task-planned-panel");
    await planned.locator(".task-step").getByText("await load(id)", { exact: true }).waitFor();
    await planned.getByText("대상 평가 또는 대기에 실패할 때 →", { exact: true }).waitFor();
    await planned.locator(".task-step[data-change='add']").getByText("실패 알림 전송", { exact: true }).waitFor();
    const screenshots = process.env.WORLDMAP_SCRIPT_AWAIT_QA_DIR;
    if (screenshots) await page.screenshot({ path: join(screenshots, language + "-planned.png") });

    await page.getByRole("button", { name: "현재 구현 보기", exact: true }).click();
    const current = page.locator("#task-current-panel");
    await current.getByText("대기가 정상 완료된 뒤 →", { exact: true }).waitFor();
    await current.getByText("대상 평가 또는 대기에 실패할 때 →", { exact: true }).waitFor();
    const sourceWindow = current.getByRole("dialog", { name: "코드 원문" });
    await current.getByRole("button", { name: "await load(id)", exact: true }).click();
    await sourceWindow.locator(".node-source-highlight").getByText("await load(id);", { exact: true }).waitFor();
    assert.ok((await sourceWindow.locator("#node-source-location").textContent()).endsWith(file + ":4"));
    if (screenshots) await page.screenshot({ path: join(screenshots, language + "-source.png") });
    await page.keyboard.press("Escape");
    await current.getByRole("button", { name: "catch", exact: true }).click();
    await sourceWindow.locator(".node-source-highlight").getByText("} catch {", { exact: true }).waitFor();
    assert.ok((await sourceWindow.locator("#node-source-location").textContent()).endsWith(file + ":5"));
    await page.keyboard.press("Escape");

    await atomicSave(join(repository, file), source.replace("await load(id)", "await reload(id)"));
    const updated = await publishedFlow(page, "orders", file, "checkout", result => result.flowBasis !== flowBasis);
    assert.ok(updated.diagram.steps.some(step => step.label === "await reload(id)"));
    await planned.getByText(/기준 코드와 계획 갱신/).waitFor();
    await planned.locator(".task-step[data-change='add']").getByText("실패 알림 전송", { exact: true }).waitFor();
    assert.equal(await current.isVisible(), false);
    task.workspaces[0].flowBases[language] = updated.flowBasis;
    await atomicSave(taskFile, JSON.stringify(task));
    await current.getByRole("button", { name: "await reload(id)", exact: true }).waitFor();
    assert.equal(await current.getByRole("button", { name: "await load(id)", exact: true }).count(), 0);
    assert.equal(navigations, 1);
    t.diagnostic("Chrome " + browser.version() + "에서 예정 흐름과 현재 대기, 실패 경로, 원문 및 저장 후 갱신 확인");
  });
}

for (const language of ["TypeScript", "JavaScript"]) {
  test(`${language} 작업에서 반복과 종료 경로를 예정 흐름과 비교한다`, { timeout: 35_000 },
    t => verifyScriptLoopComparison(t, language));
}

async function verifyScriptLoopComparison(t, language) {
  const { root, project, after } = await makeWorkspace(t);
  const tasks = join(root, "tasks");
  const folder = join(tasks, "checkout");
  const config = join(project, ".worldmap");
  const repository = join(root, "orders");
  const typescript = language === "TypeScript";
  const key = typescript ? "typescript" : "javascript";
  const extension = typescript ? "ts" : "js";
  const file = `checkout.${extension}`;
  const helper = `validate.${extension}`;
  const itemType = typescript ? ": number" : "";
  await mkdir(folder, { recursive: true });
  await mkdir(config);
  await mkdir(repository);
  execFileSync("git", ["-C", repository, "init", "--quiet"], { env: gitEnvironment });
  await writeFile(join(config, "repository.json"), JSON.stringify({ id: "orders", path: repository }));
  await writeFile(join(repository, file), `import { validate } from "./validate.js";
export function checkout(items${typescript ? ": number[]" : ""}, inspect${typescript ? ": boolean" : ""}) {
  if (inspect) {
    for (const item of items) {
      if (!validate(item)) {
        break;
      }
      record(item);
    }
    return finish();
  }
  return "skipped";
}
function record(item${itemType}) {
  return item;
}
function finish() {
  return "finished";
}
`);
  await writeFile(join(repository, helper), `export function validate(item${itemType}) {
  return item > 0;
}
`);

  const server = await startServer(project, undefined, ["--tasks-dir", tasks]);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, baseURL: server.url });
  page.setDefaultTimeout(7_000);
  const screenshots = process.env.WORLDMAP_SCRIPT_LOOP_QA_DIR;
  const capture = name => screenshots && page.screenshot({ path: join(screenshots, `${key}-${name}.png`) });
  const { diagram, flowBasis } = await publishedFlow(page, "orders", file, "checkout");
  const step = label => {
    const value = diagram.steps.find(step => step.label === label);
    assert.ok(value, `현재 흐름에서 ${label} 단계를 찾을 수 없습니다.`);
    return value;
  };
  const loop = step("items의 항목을 하나씩 순회");
  const validate = step("validate(item)");
  const condition = step("조건 확인 (!validate(item))");
  const record = step("record(item)");
  const breakStep = step("break;");
  const stopping = step("중단 전 반복 종료 처리 (items)");
  const finish = step("finish()");
  const edge = (from, to, condition) => diagram.links.find(link =>
    link.from === from.id && link.to === to.id && link.condition === condition);
  assert.ok(edge(loop, validate, "항목을 가져와 바인딩을 마친 뒤"));
  assert.ok(edge(loop, finish, "더 가져올 항목이 없을 때"));
  assert.ok(edge(condition, record, "거짓"));
  assert.ok(edge(condition, breakStep, "참"));
  assert.ok(edge(breakStep, stopping));
  assert.ok(edge(stopping, finish, "반복의 종료 처리가 정상 완료된 뒤"));
  assert.ok(edge(stopping, step("함수가 예외를 던져 종료"), "반복의 종료 처리에 실패할 때"));
  assert.equal(diagram.links.filter(link => link.from === breakStep.id).length, 1);
  const repeat = edge(record, loop, "다음 항목 확인");
  assert.ok(repeat);
  assert.equal(validate.implementation.path, helper);
  assert.deepEqual(validate.implementation.steps.map(({ id }) => id), ["0", "1"]);
  assert.equal(loop.line, 4);
  assert.equal(breakStep.line, 6);

  const id = value => `code-${value}`;
  const fromSource = id => ({ target: "checkout", id });
  const taskFile = join(folder, "worldmap-task.json");
  const task = {
    schemaVersion: 1, id: "checkout", title: `${language} 반복 비교`, changesExistingBehavior: true,
    workspaces: [{ id: "orders", repositoryId: "orders", path: "code/orders", flowBases: { [key]: flowBasis } }],
    initial: {
      entry: id(diagram.steps[0].id),
      targets: [{ id: "checkout", kind: "existing", workspace: "orders", file, name: "checkout" }],
      steps: diagram.steps.map(step => ({ id: id(step.id), label: step.label, sourceStep: fromSource(step.id) })),
      links: diagram.links.map(link => ({
        id: id(link.id), from: id(link.from), to: id(link.to), condition: link.condition, sourceLink: fromSource(link.id),
      })),
    },
    phases: [{ id: "inventory", title: "반복에 재고 확인 추가", file: "worldmap-plan-inventory.json", dependsOn: [] }],
  };
  const phaseFile = join(folder, task.phases[0].file);
  const phase = {
    id: "inventory", summary: "다음 항목으로 진행하기 전에 재고를 확인합니다.", currentFlowTarget: "checkout",
    steps: [{ id: "inventory", label: "재고 확인" }],
    links: [{ id: "check-inventory", from: id(record.id), to: "inventory" },
      { id: "repeat-after-check", from: "inventory", to: id(loop.id), condition: "다음 항목 확인" }],
    changes: [{ id: "inventory-check", reason: "각 항목의 재고를 확인합니다.", effects: [
      { operation: "remove", entity: "link", id: id(repeat.id) },
      { operation: "add", entity: "step", id: "inventory" },
      { operation: "add", entity: "link", id: "check-inventory" },
      { operation: "add", entity: "link", id: "repeat-after-check" },
    ] }],
  };
  const reviewedBasis = createHash("sha256").update(JSON.stringify([
    `${key}-v1`,
    await Promise.all([file, helper].sort().map(async path =>
      [path, createHash("sha256").update(await readFile(join(repository, path))).digest("hex")])),
    [],
  ])).digest("hex");
  assert.equal(flowBasis, reviewedBasis);
  const oldTask = {
    ...task,
    workspaces: [{ ...task.workspaces[0], flowBases: { [key]: reviewedBasis } }],
    initial: {
      ...task.initial,
      entry: "start",
      steps: [
        { id: "start", label: "주문 검토", sourceStep: fromSource("0") },
        { id: "inspect", label: "검사 조건 확인", sourceStep: fromSource("1") },
        { id: "skip", label: "기존 계획의 건너뜀", sourceStep: fromSource("3") },
      ],
      links: [
        { id: "begin", from: "start", to: "inspect", sourceLink: fromSource("0") },
        { id: "skip", from: "inspect", to: "skip", condition: "거짓" },
      ],
    },
  };
  await writeFile(phaseFile, JSON.stringify({ id: phase.id, summary: phase.summary, currentFlowTarget: phase.currentFlowTarget, changes: [] }));
  await atomicSave(taskFile, JSON.stringify(oldTask));

  let navigations = 0;
  page.on("framenavigated", frame => { if (frame === page.mainFrame()) navigations++; });
  await page.goto(server.url);
  await showTasks(page);
  await page.getByRole("button", { name: task.title, exact: true }).click();
  const planned = page.locator("#task-planned-panel");
  const current = page.locator("#task-current-panel");
  const updateReferences = planned.getByText(/계획에서 지정한 일부 코드 흐름을 연결할 수 없습니다/);
  await updateReferences.waitFor();
  await planned.locator(".task-step").getByText("기존 계획의 건너뜀", { exact: true }).waitFor();
  assert.equal(await planned.locator(".task-step").getByText("validate(item)", { exact: true }).count(), 0);
  await capture("old-references");

  await atomicSave(phaseFile, JSON.stringify(phase));
  await atomicSave(taskFile, JSON.stringify(task));
  await planned.locator(".task-step[data-change='add']").getByText("재고 확인", { exact: true }).waitFor();
  await updateReferences.waitFor({ state: "hidden" });
  assert.deepEqual(await planned.locator(".task-branch[data-change='add'] strong").allTextContents(), ["재고 확인", loop.label]);
  await capture("planned");

  await page.getByRole("button", { name: "현재 구현 보기", exact: true }).click();
  await current.getByText("다음 항목 확인 →", { exact: true }).waitFor();
  await current.getByText("더 가져올 항목이 없을 때 →", { exact: true }).waitFor();
  await current.getByText("반복의 종료 처리가 정상 완료된 뒤 →", { exact: true }).waitFor();
  await current.getByText("반복의 종료 처리에 실패할 때 →", { exact: true }).waitFor();
  assert.equal(await current.getByText("재고 확인", { exact: true }).count(), 0);
  await capture("current");

  const sourceWindow = current.getByRole("dialog", { name: "코드 원문" });
  for (const { label, line } of [loop, breakStep]) {
    await current.getByRole("button", { name: label, exact: true }).click();
    const expectedSource = line === loop.line ? /for \(const item of items\)/ : /break;/;
    await sourceWindow.locator(".node-source-highlight").getByText(expectedSource).waitFor();
    assert.ok((await sourceWindow.locator("#node-source-location").textContent()).endsWith(`${file}:${line}`));
    await capture(line === loop.line ? "loop-source" : "break-source");
    await page.keyboard.press("Escape");
  }
  await page.getByRole("button", { name: "예정 흐름 보기", exact: true }).click();
  await planned.locator(".task-step[data-change='add']").getByText("재고 확인", { exact: true }).waitFor();
  assert.equal(navigations, 1);
  t.diagnostic(`Chrome ${browser.version()}에서 예전 계획 보존과 참조 복구, 반복과 종료, 예정 변경과 원문을 같은 탭에서 확인`);
}

test("구현 승인은 수정 대상만 준비하며 작업 화면은 같은 공개본과 계획 변경을 비교한다", { timeout: 40_000 }, async (t) => {
  const { root, project, after } = await makeWorkspace(t);
  const tasks = join(root, "tasks");
  const folder = join(tasks, "photo");
  const worktree = join(folder, "code", "app");
  const config = join(project, ".worldmap");
  const app = join(root, "앱 저장소");
  const backend = join(root, "백엔드 저장소");
  const file = "PhotoUpload.swift";
  const source = `import Foundation
enum UploadError: Error { case tooLarge }
struct PhotoUpload {
  static func check(sourceURL: Foundation.URL) throws {
    guard let size = try? sourceURL.resourceValues(forKeys: [.fileSizeKey]).fileSize else { return }
    let limit = 10_000_000
    guard size <= limit else { throw UploadError.tooLarge }
  }
  static func cancel() { return }
}
`;
  const git = (repository, ...args) => execFileSync("git", ["-C", repository, ...args], { env: gitEnvironment, encoding: "utf8" }).trim();
  async function repo(path, name, contents) {
    await mkdir(path);
    await writeFile(join(path, name), contents);
    git(path, "init", "--quiet", "-b", "main");
    git(path, "add", "--", name);
    git(path, "-c", "user.name=World Map Test", "-c", "user.email=worldmap@example.invalid", "commit", "--quiet", "--no-gpg-sign", "-m", "합성 기준");
    return git(path, "rev-parse", "HEAD");
  }
  const base = await repo(app, file, source);
  await repo(backend, "Receiver.swift", "struct Receiver { static func receive() {} }\n");
  await mkdir(folder, { recursive: true });
  await mkdir(config);
  await writeFile(join(config, "repository.json"), JSON.stringify({ repositories: [
    { id: "app", path: app }, { id: "backend", path: backend },
  ] }));
  const { task, phase } = photoPlan();
  task.title = "사진 업로드 한도 변경";
  task.changesExistingBehavior = true;
  task.workspaces[0].repositoryId = "app";
  task.workspaces.push({ id: "backend", repositoryId: "backend", path: "code/backend" });
  task.implementation = [{ workspace: "app", baseCommit: base }];
  phase.currentFlowTarget = "size";
  phase.targets = [{ id: "size", kind: "existing", workspace: "app", file, name: "PhotoUpload.check(sourceURL:)" },
    { id: "receiver", kind: "existing", workspace: "backend", file: "Receiver.swift", name: "Receiver.receive()" }];
  task.initial.steps.find(step => step.id === "upload").target = "receiver";
  phase.steps.find(step => step.id === "check").target = "size";
  phase.links.find(link => link.id === "too-large").condition = "20,000,000바이트 초과";
  phase.links.find(link => link.id === "ok").condition = "20,000,000바이트 이하";
  const planFile = join(folder, "worldmap-plan-limit.json");
  await writeFile(join(folder, "worldmap-task.json"), JSON.stringify(task));
  await writeFile(planFile, JSON.stringify(phase));
  const server = await startServer(project, undefined, ["--tasks-dir", tasks]);
  after.push(() => server.stop());
  const screenshots = process.env.WORLDMAP_PREPARATION_QA_DIR;
  const browser = await chromium.launch({ executablePath: chrome, headless: !screenshots });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ baseURL: server.url, viewport: { width: 1340, height: 940 } });
  page.setDefaultTimeout(8_000);
  let navigations = 0;
  page.on("framenavigated", frame => { if (frame === page.mainFrame()) navigations++; });
  const baseline = await publishedFlow(page, "app", file, "PhotoUpload.check(sourceURL:)");
  task.workspaces[0].flowBasis = baseline.flowBasis;
  const edge = baseline.diagram.links.find(link => link.condition === "10,000,000바이트 초과");
  assert.ok(edge);
  const initial = task.initial;
  initial.entry = "source-" + baseline.diagram.steps[0].id;
  initial.steps = baseline.diagram.steps.map(step => ({
    id: "source-" + step.id, sourceStep: { target: "size", id: step.id }, label: step.id === edge.to ? "용량 초과 오류로 종료" : step.label,
  }));
  initial.links = baseline.diagram.links.map(link => ({
    id: "source-" + link.id, sourceLink: { target: "size", id: link.id }, from: "source-" + link.from, to: "source-" + link.to, condition: link.condition,
  }));
  const independent = baseline.diagram.links.find(link => link.condition && !link.condition.includes("10,000,000"));
  assert.ok(independent);
  initial.links.find(link => link.sourceLink.id === independent.id).condition = "계획의 기존 연결 설명";
  phase.steps = [];
  phase.links = [];
  phase.changes = [{ id: "increase-limit", reason: "사진 한도를 높입니다.", effects: [
    ...baseline.diagram.steps.filter(step => step.label.includes("10_000_000"))
      .map(step => ({ operation: "modify", entity: "step", id: "source-" + step.id, label: step.label.replace("10_000_000", "20_000_000") })),
    ...baseline.diagram.links.filter(link => link.condition?.includes("10,000,000"))
      .map(link => ({ operation: "modify", entity: "link", id: "source-" + link.id, condition: link.condition.replace("10,000,000", "20,000,000") })),
  ],
  }];
  await atomicSave(join(folder, "worldmap-task.json"), JSON.stringify(task));
  await atomicSave(planFile, JSON.stringify(phase));
  await page.goto(server.url);
  await showTasks(page);
  await page.getByRole("group").filter({ hasText: "앱 저장소" }).getByRole("button", { name: task.title, exact: true }).click();
  const panel = page.getByRole("region", { name: "구현 준비" });
  const approve = panel.getByRole("button", { name: "구현 승인", exact: true });
  const planned = page.locator("#task-planned-panel");
  const current = page.locator("#task-current-panel");
  const registration = repository => git(repository, "worktree", "list", "--porcelain").match(/^worktree .+$/gm);
  await planned.getByText("20,000,000바이트 초과 →", { exact: true }).waitFor();
  await planned.getByText(`${independent.condition} →`, { exact: true }).first().waitFor();
  assert.doesNotMatch(await planned.textContent(), /계획의 기존 연결 설명|용량 초과 오류로 종료|10[,_]000[,_]000/);
  const changedLimit = planned.locator(".task-step[data-change='modify'] > strong").filter({ hasText: "20_000_000" });
  const changedBranches = planned.locator(".task-branch[data-change='modify'] > span");
  const limitColor = await changedLimit.evaluate(label => getComputedStyle(label).color);
  assert.equal(await changedBranches.count(), 2);
  assert.deepEqual(await changedBranches.evaluateAll(labels => labels.map(label => getComputedStyle(label).color)), [limitColor, limitColor]);
  assert.notEqual(await planned.getByText(`${independent.condition} →`, { exact: true }).first()
    .evaluate(label => getComputedStyle(label).color), limitColor);
  const check = baseline.diagram.steps.find(step => step.label === "size <= limit");
  assert.ok(check);
  const plannedCheck = planned.getByRole("button", { name: check.label, exact: true });
  await plannedCheck.click();
  assert.equal(await plannedCheck.getAttribute("aria-current"), "true");
  const plannedRow = await plannedCheck.evaluate(node => getComputedStyle(node.closest("li")).gridRowStart);
  const markersIn = (panel) => panel.locator(".task-diagram > li > .task-step > .map-dot");
  assert.equal(await markersIn(planned).count(), baseline.diagram.steps.length);
  const failure = planned.getByRole("button", { name: baseline.diagram.steps.find(step => step.id === edge.to).label, exact: true });
  const normal = baseline.diagram.links.find(link => link.from === edge.from && link.id !== edge.id);
  const passed = planned.getByRole("button", { name: baseline.diagram.steps.find(step => step.id === normal.to).label, exact: true });
  const [failureBox, successBox] = await Promise.all([failure.locator(".map-dot").boundingBox(), passed.locator(".map-dot").boundingBox()]);
  assert.ok(Math.abs(failureBox.x - successBox.x) > 50, "성공과 오류 단계가 다른 열에 배치돼야 한다");
  assert.ok(Math.abs(failureBox.y - successBox.y) < 4, "같은 깊이의 두 분기는 같은 줄에 배치돼야 한다");
  await panel.getByText(base, { exact: true }).waitFor();
  assert.match(await panel.textContent(), /앱 저장소/);
  assert.doesNotMatch(await panel.textContent(), /백엔드 저장소/);
  assert.deepEqual(registration(app), ["worktree " + app]);
  assert.deepEqual(registration(backend), ["worktree " + backend]);
  if (screenshots) await page.screenshot({ path: join(screenshots, "before-approval.png") });

  const query = `/api/task-preparation?task=photo&id=${encodeURIComponent(task.id)}`;
  const previous = await (await page.request.get(query)).json();
  phase.summary = "사진 한도 변경을 최종 검토했습니다.";
  const changedStep = phase.changes[0].effects.find(effect => effect.entity === "step" && effect.operation === "modify");
  assert.ok(changedStep);
  changedStep.label = "서버 기준을 검토한 사진 한도 20MB";
  await atomicSave(planFile, JSON.stringify(phase));
  const stale = await page.request.post(query, { headers: { Origin: server.url }, data: { planVersion: previous.planVersion } });
  assert.equal(stale.status(), 409);
  assert.deepEqual(registration(app), ["worktree " + app]);
  await planned.locator(".task-step").getByText(changedStep.label, { exact: true }).waitFor();
  await page.getByRole("button", { name: "현재 구현 보기" }).click();
  await current.getByText("10,000,000바이트 초과 →", { exact: true }).waitFor();
  const currentCheck = current.getByRole("button", { name: check.label, exact: true });
  assert.equal(await currentCheck.getAttribute("aria-current"), "true");
  assert.equal(await markersIn(current).count(), baseline.diagram.steps.length);
  assert.equal(await currentCheck.evaluate(node => getComputedStyle(node.closest("li")).gridRowStart), plannedRow);
  assert.ok(await currentCheck.evaluate(node => {
    const bar = document.getElementById("task-flow-views").getBoundingClientRect();
    const area = node.closest(".map").getBoundingClientRect();
    const point = node.getBoundingClientRect();
    const branches = node.parentElement.querySelector(":scope > .task-branches").getBoundingClientRect();
    return point.top >= bar.bottom && branches.bottom <= area.bottom;
  }));
  if (screenshots) await page.screenshot({ path: join(screenshots, "comparison-current.png") });
  await currentCheck.click();
  await page.getByRole("dialog", { name: "코드 원문" }).locator(".node-source-highlight").waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await currentCheck.getAttribute("aria-current"), "true");
  await page.getByRole("button", { name: "예정 흐름 보기" }).click();
  await planned.getByText("20,000,000바이트 초과 →", { exact: true }).waitFor();
  assert.equal(await plannedCheck.getAttribute("aria-current"), "true");
  if (screenshots) await page.screenshot({ path: join(screenshots, "comparison-planned.png") });
  await page.setViewportSize({ width: 560, height: 850 });
  const narrowGraph = planned.locator(".task-graph").first();
  assert.ok(await narrowGraph.evaluate(graph => graph.scrollWidth <= graph.clientWidth + 1));
  await page.waitForFunction(labels => {
    const panel = document.getElementById("task-planned-panel");
    const nodes = Array.from(panel.querySelectorAll("#task-flow .task-step"));
    return labels.every(label => {
      const match = nodes.find(node => node.querySelector("strong")?.textContent === label);
      return match && getComputedStyle(match.closest("li")).gridColumnStart === "1";
    });
  }, [baseline.diagram.steps.find(step => step.id === edge.to).label,
    baseline.diagram.steps.find(step => step.id === normal.to).label]);
  await page.setViewportSize({ width: 1340, height: 940 });
  await page.getByRole("button", { name: "현재 구현 보기" }).click();
  await current.getByText("10,000,000바이트 초과 →", { exact: true }).waitFor();
  const approval = page.waitForResponse(response => new URL(response.url()).pathname === "/api/task-preparation" &&
    response.request().method() === "POST");
  await approve.click();
  const approved = await approval;
  assert.equal(approved.status(), 202, JSON.stringify(await approved.json()));
  await panel.getByText("전용 작업 공간이 준비됐습니다.", { exact: true }).waitFor();
  await current.getByText("10,000,000바이트 초과 →", { exact: true }).waitFor();
  assert.deepEqual(registration(app), ["worktree " + app, "worktree " + worktree]);
  assert.equal(git(worktree, "rev-parse", "HEAD"), base);
  assert.deepEqual(registration(backend), ["worktree " + backend]);
  if (screenshots) await page.screenshot({ path: join(screenshots, "before-save.png") });

  await atomicSave(join(worktree, file), source.replace("10_000_000", "20_000_000"));
  assert.equal(await readFile(join(worktree, file), "utf8"), source.replace("10_000_000", "20_000_000"));
  await current.getByText("10,000,000바이트 초과 →", { exact: true }).waitFor();
  assert.doesNotMatch(await current.textContent(), /20,000,000/);
  assert.equal(await readFile(join(app, file), "utf8"), source);
  assert.equal(navigations, 1);
  if (screenshots) await page.screenshot({ path: join(screenshots, "after-save.png") });
  const branch = git(worktree, "symbolic-ref", "--short", "HEAD");
  const savedWorktree = join(root, "보존한 합성 공간");
  git(worktree, "switch", "--quiet", "--detach");
  git(app, "worktree", "move", worktree, savedWorktree);
  git(app, "worktree", "add", "--quiet", "--", worktree, branch);
  const otherAdmin = git(worktree, "rev-parse", "--absolute-git-dir");
  const saved = await (await page.request.get(query)).json();
  assert.equal(saved.status, "failed");
  const retry = await page.request.post(query, { headers: { Origin: server.url }, data: { planVersion: saved.planVersion } });
  assert.equal(retry.status(), 202);
  await panel.getByText(/이미 준비한 작업 공간의 식별값이 바뀌었습니다/).waitFor();
  await assert.rejects(access(join(otherAdmin, "worldmap-workspace-id")), { code: "ENOENT" });
  assert.equal(await readFile(join(savedWorktree, file), "utf8"), source.replace("10_000_000", "20_000_000"));

  const records = join(config, "workspace-preparation");
  const ready = (await readdir(records)).filter(name => name.endsWith(".ready"));
  assert.equal(ready.length, 1);
  await rm(join(records, ready[0]));
  const interrupted = await page.request.post(query, { headers: { Origin: server.url }, data: { planVersion: saved.planVersion } });
  assert.equal(interrupted.status(), 202);
  await panel.getByText(/기존 작업 공간의 생성 기록을 확인해 주세요/).waitFor();
  await assert.rejects(access(join(otherAdmin, "worldmap-workspace-id")), { code: "ENOENT" });
  const split = { id: "additional-check", label: "검사를 한 번 더 수행", sourceStep: { target: "size", id: check.id } };
  phase.steps.push(split);
  phase.links.push(
    { id: "more-first", from: "source-" + check.id, to: split.id, condition: "파일 유형 확인 때" },
    { id: "more-second", from: "source-" + check.id, to: split.id, condition: "해상도 확인 때" },
    { id: "continue", from: split.id, to: "source-" + normal.to, condition: "상세 검사 완료 뒤" },
  );
  phase.changes.push({ id: "split-check", reason: "추가 검사 단계를 분리합니다.", effects: [
    { operation: "add", entity: "step", id: split.id },
    { operation: "modify", entity: "step", id: split.id, label: split.label },
    ...phase.links.map(link => ({ operation: "add", entity: "link", id: link.id })),
  ] });
  await atomicSave(planFile, JSON.stringify(phase));
  await page.getByRole("button", { name: "예정 흐름 보기" }).click();
  const plannedSplit = planned.locator("button.task-step").filter({ hasText: split.label });
  await plannedSplit.click();
  assert.equal(await plannedSplit.getAttribute("aria-current"), "true");
  assert.equal(await plannedCheck.getAttribute("aria-current"), null);
  await page.getByRole("button", { name: "현재 구현 보기" }).click();
  await currentCheck.waitFor();
  assert.equal(await currentCheck.getAttribute("aria-current"), "true");
  await page.getByRole("button", { name: "예정 흐름 보기" }).click();
  await plannedSplit.waitFor();
  assert.equal(await plannedSplit.getAttribute("aria-current"), "true");
  assert.equal(await plannedCheck.getAttribute("aria-current"), null);
  const edgePoints = await page.waitForFunction(({ fromId, toId }) => {
    const panel = document.getElementById("task-planned-panel");
    if (panel.hidden) return;
    const nodes = Array.from(panel.querySelectorAll(".task-step[data-flow-step]"));
    const from = nodes.find(node => node.dataset.flowStep === fromId)?.querySelector(".map-dot")?.getBoundingClientRect();
    const to = nodes.find(node => node.dataset.flowStep === toId)?.querySelector(".map-dot")?.getBoundingClientRect();
    const canvas = panel.querySelector("canvas[data-selectable='true']");
    if (!from?.width || !to?.width || !canvas) return;
    const map = panel.closest(".map");
    const viewport = map.getBoundingClientRect();
    const midpoint = (from.top + to.top) / 2;
    const visibleCenter = (viewport.top + viewport.bottom) / 2;
    if (Math.abs(midpoint - visibleCenter) > 30) map.scrollTop += midpoint - visibleCenter;
    const updatedFrom = nodes.find(node => node.dataset.flowStep === fromId).querySelector(".map-dot").getBoundingClientRect();
    const updatedTo = nodes.find(node => node.dataset.flowStep === toId).querySelector(".map-dot").getBoundingClientRect();
    const rect = canvas.getBoundingClientRect();
    const scale = canvas.width / rect.width;
    const ctx = canvas.getContext("2d");
    for (let part = .36; part < .73; part += .015) {
      const y = Math.round((updatedFrom.y + (updatedTo.y - updatedFrom.y) * part - rect.top) * scale);
      const { data } = ctx.getImageData(0, y, canvas.width, 1);
      const points = [];
      for (let offset = 0; offset < data.length; offset += 4) {
        if (data[offset + 1] < 205 || data[offset] > 150 || data[offset + 3] < 175) continue;
        const x = rect.left + (offset / 4 + .5) / scale;
        const clientY = rect.top + (y + .5) / scale;
        if (document.elementFromPoint(x, clientY) === canvas) points.push({ x, y: clientY });
      }
      if (points.length > 1 && points.at(-1).x - points[0].x > 8) return [points[0], points.at(-1)];
    }
  }, { fromId: "source-" + check.id, toId: split.id }, { timeout: 5_000 });
  const selectedConditions = new Set();
  for (const { x, y } of await edgePoints.jsonValue()) {
    await page.mouse.click(x, y);
    selectedConditions.add(await planned.locator(".task-branch[aria-pressed='true'] > span").textContent());
  }
  assert.deepEqual(selectedConditions, new Set(["파일 유형 확인 때 →", "해상도 확인 때 →"]));
  await page.setViewportSize({ width: 560, height: 850 });
  const compactOrder = await page.waitForFunction(({ splitId, passId }) => {
    const nodes = Array.from(document.querySelectorAll("#task-flow .task-step[data-flow-step]"));
    const box = id => nodes.find(node => node.dataset.flowStep === id)?.getBoundingClientRect();
    const split = box(splitId);
    const passed = box(passId);
    if (split?.width && passed?.width) return [split.top, passed.top];
  }, { splitId: split.id, passId: "source-" + normal.to });
  const [splitTop, passedTop] = await compactOrder.jsonValue();
  assert.ok(splitTop < passedTop, "한 열에서도 추가 단계 뒤 합류해야 한다");
  await page.setViewportSize({ width: 1340, height: 940 });
  const later = { id: "cancel", title: "취소 흐름", file: "worldmap-plan-cancel.json", dependsOn: [phase.id] };
  const different = { id: later.id, summary: "등록한 취소 함수의 흐름을 검토합니다.", currentFlowTarget: "cancel",
    targets: [{ id: "cancel", kind: "existing", workspace: "app", file, name: "PhotoUpload.cancel()" }], changes: [] };
  await atomicSave(join(folder, later.file), JSON.stringify(different));
  await atomicSave(join(folder, "worldmap-task.json"), JSON.stringify({ ...task, phases: [...task.phases, later] }));
  await page.getByRole("button", { name: later.title, exact: true }).click();
  await planned.getByText(/일부 코드 흐름을 연결할 수 없습니다/).waitFor();
  await planned.getByText("계획의 기존 연결 설명 →", { exact: true }).waitFor();
  await planned.getByText("20,000,000바이트 초과 →", { exact: true }).waitFor();
  t.diagnostic("최신 계획만 승인, 앱 전용 worktree 준비, 백엔드 제외, 공개본의 기존 연결과 계획의 수정된 한도 합성, 작업 공간 저장과 독립된 현재 구현, 완료 또는 시도 기록만 남았을 때 교체된 공간의 인수 거절");
});

test("작업 화면이 바뀌면 대기한 분석을 취소하고 완료한 그래프를 작업별로 복원한다", { timeout: 45_000 }, async (t) => {
  const { root, project, after } = await makeWorkspace(t);
  const repositories = join(root, "repositories");
  const tasks = join(root, "tasks");
  const barriers = join(root, "flow-barriers");
  const file = "PhotoUpload.swift";
  const declaration = "PhotoUpload.check(sourceURL:)";
  const source = limit => `import Foundation
struct PhotoUpload {
  static func check(sourceURL: Foundation.URL) throws {
    guard let size = try? sourceURL.resourceValues(forKeys: [.fileSizeKey]).fileSize else { return }
    guard size <= ${limit} else { throw UploadError.tooLarge }
  }
  static func select(sourceURL: Foundation.URL) { }
}
enum UploadError: Error { case tooLarge }
`;
  for (const directory of [repositories, tasks, barriers]) await mkdir(directory);
  const registration = [];
  for (const [id, limit] of [["A", "12_345_678"], ["B", "24_567_891"], ["C", "31_111_111"]]) {
    const { task, phase } = photoPlan();
    task.id = id;
    task.title = `검증 작업 ${id}`;
    task.changesExistingBehavior = true;
    task.workspaces[0].repositoryId = id;
    phase.summary = `${id}의 예정 흐름을 확인합니다.`;
    task.initial.steps[0].label = `${id} 사진 선택`;
    phase.targets = [{ id: "size-check", kind: "existing", workspace: "app", file, name: declaration }];
    phase.currentFlowTarget = "size-check";
    const folder = join(tasks, id);
    const repository = join(repositories, id);
    await mkdir(repository);
    execFileSync("git", ["-C", repository, "init", "--quiet"], { env: gitEnvironment });
    await writeFile(join(repository, file), source(limit));
    registration.push({ id, path: repository });
    await mkdir(folder);
    if (id === "A") {
      const detail = { id: "comparison", title: "두 번째 계획", file: "worldmap-plan-comparison.json", dependsOn: [phase.id] };
      task.phases.push(detail);
      phase.currentFlowTarget = "select";
      phase.targets.push({ id: "select", kind: "existing", workspace: "app", file, name: "PhotoUpload.select(sourceURL:)" });
      await writeFile(join(folder, detail.file), JSON.stringify({ id: detail.id, summary: phase.summary,
        currentFlowTarget: "size-check", changes: [] }));
    }
    await writeFile(join(folder, "worldmap-task.json"), JSON.stringify(task));
    await writeFile(join(folder, task.phases[0].file), JSON.stringify(phase));
  }
  await mkdir(join(project, ".worldmap"));
  await writeFile(join(project, ".worldmap", "repository.json"), JSON.stringify({ repositories: registration }));
  const server = await startServer(project, { WORLDMAP_TEST_FLOW_BARRIERS: barriers }, ["--tasks-dir", tasks]);
  after.push(() => server.stop());
  const screenshots = process.env.WORLDMAP_FLOW_RESTORE_QA_DIR;
  const browser = await chromium.launch({ executablePath: chrome, headless: !screenshots });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ baseURL: server.url, viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(8_000);
  for (const { id } of registration) {
    const path = join(tasks, id, "worldmap-task.json");
    const plan = JSON.parse(await readFile(path, "utf8"));
    plan.workspaces[0].flowBasis = (await publishedFlow(page, id, file, declaration)).flowBasis;
    await atomicSave(path, JSON.stringify(plan));
  }
  await writeFile(join(barriers, "hold-A"), "");
  await page.goto(server.url);
  await showTasks(page);
  const select = id => page.getByRole("button", { name: `검증 작업 ${id}`, exact: true }).click();
  const planned = page.locator("#task-planned-panel");
  const current = page.locator("#task-current-panel");
  const compare = page.getByRole("button", { name: "현재 구현 보기" });

  await select("A");
  await planned.locator("#task-flow .task-step").getByText("A 사진 선택", { exact: true }).waitFor();
  await page.getByRole("button", { name: "두 번째 계획", exact: true }).click();
  await compare.click();
  const first = await pendingPublication(barriers);
  assert.equal(await readFile(join(barriers, first), "utf8"), "A");
  assert.equal(await planned.isVisible(), true);
  await select("B");
  await planned.locator("#task-flow .task-step").getByText("B 사진 선택", { exact: true }).waitFor();
  await compare.click();
  await current.getByText("24,567,891바이트 초과 →", { exact: true }).waitFor();
  const cancellation = join(barriers, first.replace("ready-", "cancel-"));
  await page.waitForFunction(() => document.getElementById("task-current-wait").hidden);
  const cancelDeadline = performance.now() + 2_000;
  while (performance.now() < cancelDeadline && !await stat(cancellation).catch(() => undefined)) await wait(20);
  await access(cancellation);
  if (screenshots) await page.screenshot({ path: join(screenshots, "B-after-cancel.png") });

  await select("A");
  await planned.locator("#task-flow .task-step").getByText("A 사진 선택", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "두 번째 계획", exact: true }).getAttribute("aria-pressed"), "true");
  const second = await pendingPublication(barriers, first);
  await writeFile(join(barriers, second.replace("ready-", "release-")), "");
  await current.getByText("12,345,678바이트 초과 →", { exact: true }).waitFor();
  await select("B");
  await current.getByText("24,567,891바이트 초과 →", { exact: true }).waitFor();
  await select("A");
  await current.getByText("12,345,678바이트 초과 →", { exact: true }).waitFor();
  assert.doesNotMatch(await current.textContent(), /24,567,891/);
  if (screenshots) await page.screenshot({ path: join(screenshots, "A-restored.png") });

  await select("C");
  await planned.locator("#task-flow .task-step").getByText("C 사진 선택", { exact: true }).waitFor();
  await select("B");
  await current.getByText("24,567,891바이트 초과 →", { exact: true }).waitFor();
  const request = randomUUID();
  await atomicSave(taskFlowRequestPath(project, "A"), "{");
  await atomicSave(taskFlowRequestPath(project, "C"), JSON.stringify({ task: "C", workspace: "app", file, declaration, request }));
  await page.waitForFunction(async request => {
    const response = await fetch("/api/current-flow");
    const result = await response.json();
    return result.request === request && !result.pending && !result.diagram;
  }, request);
  assert.equal(await page.locator("#task-current-error").textContent(), "");
  await select("C");
  await current.getByText("31,111,111바이트 초과 →", { exact: true }).waitFor();

  const proxy = await startEventStreamProxy(server.url);
  after.unshift(() => proxy.stop());
  const reconnecting = await browser.newPage({ baseURL: proxy.url });
  await reconnecting.goto(proxy.url);
  await showTasks(reconnecting);
  await reconnecting.getByRole("button", { name: "검증 작업 B", exact: true }).click();
  await reconnecting.locator("#task-planned-panel").locator("#task-flow .task-step").getByText("B 사진 선택", { exact: true }).waitFor();
  proxy.interrupt();
  await reconnecting.locator("#map-connection").waitFor({ state: "visible" });
  const duringDisconnect = randomUUID();
  await atomicSave(taskFlowRequestPath(project, "B"), JSON.stringify({
    task: "B", workspace: "app", file, declaration, request: duringDisconnect,
  }));
  await page.waitForFunction(async request => (await (await fetch("/api/current-flow")).json()).request === request,
    duringDisconnect);
  proxy.restore();
  await reconnecting.locator("#task-current-panel").getByText("24,567,891바이트 초과 →", { exact: true }).waitFor();
  proxy.interrupt();
  await reconnecting.locator("#map-connection").waitFor({ state: "visible" });
  await reconnecting.getByRole("button", { name: "예정 흐름 보기", exact: true }).click();
  const restoredSelection = reconnecting.waitForResponse(response => new URL(response.url()).pathname === "/api/current-flow" &&
    response.request().method() === "POST" && response.request().postDataJSON()?.compare === false);
  proxy.restore();
  assert.equal((await (await restoredSelection).json()).compare, false);
  await reconnecting.locator("#task-planned-panel").locator("#task-flow .task-step").getByText("B 사진 선택", { exact: true }).waitFor();
});

test("최근에 본 현재 구현은 재사용하고 보관 한도를 넘은 결과는 자동으로 계산한다", { timeout: 20_000 }, async (t) => {
  const { root, project, after } = await makeWorkspace(t);
  const folder = join(root, "sample");
  const workspace = join(folder, "code", "app");
  const config = join(project, ".worldmap");
  await mkdir(workspace, { recursive: true });
  await mkdir(config);
  const start = { workspace: "app", file: "Sample.swift", declaration: "Sample.run()" };
  await writeFile(join(workspace, start.file), "enum Sample { static func run() {} }\n");
  const catalog = {
    canCompareCurrent: () => true,
    currentFlowStart: () => start,
    workspace: () => ({ folder, path: "code/app", repositoryId: "fixture", flowBasis: "검증 기준" }),
  };
  let analyses = 0;
  let failOnce = false;
  const flow = await openCurrentFlow(config, catalog, () => ({ basis: "검증 기준", publication: "검증 공개본", waiting: false }),
    async () => {
      if (failOnce) {
        failOnce = false;
        throw new Error("검증용 일시 조회 실패");
      }
      return { steps: [], links: [], summary: `분석 ${++analyses}` };
    }, () => {});
  after.push(() => flow.close());
  const id = randomUUID();
  const close = flow.connect(id);
  let revision = 0;
  async function show(task) {
    flow.select(id, revision++, { task, compare: true });
    const deadline = performance.now() + 2_000;
    while (flow.view(id).pending && performance.now() < deadline) await wait(10);
    const view = flow.view(id);
    assert.equal(view.location?.task, task);
    assert.ok(view.diagram);
    return view.diagram.summary;
  }
  try {
    for (let index = 0; index < 16; index++) await show(`작업 ${index}`);
    flow.select(id, revision++, { task: "작업 0", compare: true });
    assert.ok(flow.view(id).diagram);
    await show("작업 0");
    await show("작업 16");
    flow.select(id, revision++, { task: "작업 1", compare: true });
    assert.equal(flow.view(id).diagram, undefined);
    assert.equal(flow.view(id).pending, true);
    await show("작업 1");
    flow.select(id, revision++, { task: "작업 0", compare: true });
    assert.ok(flow.view(id).diagram);
    failOnce = true;
    flow.select(id, revision++, { task: "일시 실패", compare: true });
    const deadline = performance.now() + 2_000;
    while (flow.view(id).pending && performance.now() < deadline) await wait(10);
    assert.equal(flow.view(id).unavailable, false);
    assert.match(flow.view(id).error, /현재 구현 보기를 다시 선택/);
    await show("일시 실패");
  } finally {
    close();
  }
});

test("제외 규칙과 보호 경계를 Swift 본문 분석 전에 적용한다", { timeout: 15_000 }, async (t) => {
  const { repository } = await makeFixture(t);
  await mkdir(join(repository, "Hidden"));
  await writeFile(join(repository, ".gitignore"), "/Hidden/\n");
  await writeFile(join(repository, ".worldmapignore"), "!/Hidden/\n/Hidden/*\n!/Hidden/Included.swift\n!/Hidden/Secrets.swift\n");
  await writeFile(join(repository, "Hidden", "Included.swift"), "enum Included {}\n");
  await writeFile(join(repository, "Hidden", "Excluded.swift"), "enum Excluded {}\n");
  await writeFile(join(repository, "Hidden", "Secrets.swift"), "enum SyntheticProtectedName {}\n");
  const graph = await analyzeSwift(repository);
  assert.ok(graph.nodes.some((node) => node.path === "Hidden/Included.swift"));
  assert.ok(!graph.nodes.some((node) => /(?:Excluded|Secrets)\.swift$/.test(node.path)));
  inspectCall(graph);
});

test("정적 HTTP 대응은 지원 구문과 저장소 경계를 확인하고 복수 후보를 남긴다", () => {
  const client = extractHttpFacts("upload.ts", [
    'fetch("/photos", { method: "POST" });',
    'fetch("/photos");',
    'fetch("//external.example/photos", { method: "POST" });',
    'fetch("/drafts/../photos", { method: "POST" });',
    'fetch("/photos", { method: value });',
    'fetch("/photos", { method: "POST", ...options });',
    'function local(fetch) { fetch("/photos", { method: "POST" }); }',
  ].join("\n"));
  const backend = extractHttpFacts("server.js", [
    'import web from "express";',
    'const app = web();',
    'app.post("/photos", receive);',
    'app.POST("/photos", receive);',
    'app.post("/photos/:id", receive);',
    'unrelated.post("/photos", receive);',
  ].join("\n"));
  assert.deepEqual(client.facts.map(({ method, path, line }) => [method, path, line]), [["POST", "/photos", 1], ["GET", "/photos", 2]]);
  assert.deepEqual(backend.facts.map(({ method, path, line }) => [method, path, line]), [["POST", "/photos", 3]]);
  assert.deepEqual(extractHttpFacts("broken.ts", 'fetch("/photos", {'), { facts: [], syntaxIssue: true });
  assert.deepEqual(matchHttp([
    { id: "web", facts: [...client.facts, ...backend.facts] },
    { id: "api-a", facts: backend.facts },
    { id: "api-b", facts: backend.facts },
  ]), ["api-a", "api-b"].map((to) => ({ from: "web", to, method: "POST", path: "/photos", ambiguous: true })));
  assert.deepEqual(matchHttp([
    { id: "web", facts: client.facts },
    { id: "api", facts: [...backend.facts, ...backend.facts] },
  ]), [{ from: "web", to: "api", method: "POST", path: "/photos", ambiguous: false }]);
});

test("TypeScript 호출 지도에서 검색과 원문을 열고 저장과 삭제를 같은 탭에서 반영한다", { timeout: 40_000 }, async t => {
  const { root, project, after } = await makeWorkspace(t);
  const repository = join(root, "checkout");
  await mkdir(repository);
  execFileSync("git", ["-C", repository, "init", "--quiet"], { env: gitEnvironment });
  const caller = [
    'import { validateOrder as validate, validationTypeOnly } from "./validate.js";',
    'import type { validateOrder as typeOnly } from "./validate.js";',
    'import { outside } from "../outside";',
    'import { validateOrder as escaped } from "../worldmap/validate";',
    'import { ignored } from "./ignored";',
    'export function checkout() { sanity(); return validate(); }',
    'function sanity() { return true; }',
    'export function defaults(order = validate()) { return order; }',
    'export function typed(value: { [validate()]: number }) { return value; }',
    'export function blocked(validate: () => number) { validate(); typeOnly(); validationTypeOnly(); outside(); ignored(); escaped(); }',
    '',
  ].join("\n");
  const target = [
    "export function validateOrder() { return 10; }",
    "export type { validateOrder as validationTypeOnly };",
    "",
  ].join("\n");
  const files = [
    ["checkout.ts", caller],
    ["validate.ts", target],
    ["decoy.ts", target.replace("10", "999")],
    ["ignored.ts", "export function ignored() { return -1; }\n"],
    [".worldmapignore", "/ignored.ts\n"],
    ["Local.swift", "enum Local { static func local() -> Int { return 1 } }\n"],
  ];
  await Promise.all(files.map(([path, source]) => writeFile(join(repository, path), source)));
  await writeFile(join(root, "outside.ts"), "export function outside() { return -2; }\n");

  const server = await startServer(project);
  after.push(() => server.stop());
  addRepository(server.url, repository);
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ baseURL: server.url, viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(8_000);
  let navigations = 0;
  const errors = [];
  page.on("framenavigated", frame => { if (frame === page.mainFrame()) navigations++; });
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(server.url);
  const map = page.locator("#world-map");
  await map.getByRole("button", { name: "validate.ts", exact: true }).waitFor();

  async function entry() {
    const response = await page.request.get("/api/group");
    assert.ok(response.ok());
    return (await response.json()).repositories[0];
  }
  const initial = await entry();
  const node = (path, label) => {
    const found = initial.graph.nodes.find(item => item.path === path && item.label === label && item.kind === "function");
    assert.ok(found, `함수 노드를 찾을 수 없습니다. ${path} ${label}`);
    return found;
  };
  const callerNode = node("checkout.ts", "checkout");
  const targetNode = node("validate.ts", "validateOrder");
  const helperNode = node("checkout.ts", "sanity");
  const defaultsNode = node("checkout.ts", "defaults");
  node("decoy.ts", "validateOrder");
  assert.equal(initial.graph.nodes.filter(item => item.path === "checkout.ts" && item.kind === "file").length, 1);
  assert.ok(initial.graph.nodes.every(item => item.path !== "ignored.ts" && !item.path.includes("outside")));
  const tsCalls = graph => graph.relations.filter(relation => relation.kind === "calls" && relation.path === "checkout.ts");
  assert.deepEqual(tsCalls(initial.graph).map(edge => [edge.from, edge.to, edge.line]).sort(), [
    [callerNode.id, targetNode.id, 6],
    [callerNode.id, helperNode.id, 6],
    [defaultsNode.id, targetNode.id, 8],
  ].sort());

  await page.locator("[data-search-repository]").filter({ hasText: "checkout" }).click();
  const search = page.getByRole("searchbox", { name: "기능 검색" });
  const results = page.getByRole("list", { name: "기능 검색 결과" });
  const choice = results.getByRole("button").filter({ hasText: "validate.ts:1" });
  await search.fill("validateOrder");
  await search.press("Enter");
  await choice.click();
  await map.getByRole("button", { name: "validateOrder", exact: true, pressed: true }).waitFor();
  const dialog = page.getByRole("dialog", { name: "코드 원문" });
  const code = dialog.locator("#node-source-code");
  await code.getByText("export function validateOrder() { return 10; }", { exact: true }).waitFor();
  await code.locator(".token.number").getByText("10", { exact: true }).waitFor();

  await atomicSave(join(repository, "Local.swift"), "enum Local { static func newerLocal() -> Int { return 2 } }\n");
  const hasUpdatedSwift = ({ graph }) => graph.nodes.some(node => node.path === "Local.swift" && node.label === "newerLocal()");
  let mixed = await entry();
  const deadline = performance.now() + 8_000;
  while (!hasUpdatedSwift(mixed) && performance.now() < deadline) {
    await wait(60);
    mixed = await entry();
  }
  assert.ok(hasUpdatedSwift(mixed), JSON.stringify(mixed.repository));
  assert.deepEqual(tsCalls(mixed.graph), tsCalls(initial.graph));
  assert.equal(mixed.graph.unresolvedCalls, initial.graph.unresolvedCalls);

  await atomicSave(join(repository, "validate.ts"), target.replace("10", "20"));
  await code.getByText("export function validateOrder() { return 20; }", { exact: true }).waitFor();
  const changed = await entry();
  assert.notEqual(changed.publication, initial.publication);
  assert.deepEqual(tsCalls(changed.graph), tsCalls(initial.graph));
  const oldSource = new URLSearchParams({ repository: initial.repository.id, publication: initial.publication, node: targetNode.id });
  assert.equal((await page.request.get(`/api/node-source?${oldSource}`)).status(), 409);

  await rm(join(repository, "validate.ts"));
  await dialog.waitFor({ state: "hidden" });
  await map.getByRole("button", { name: "validate.ts", exact: true }).waitFor({ state: "detached" });
  const deleted = await entry();
  assert.deepEqual(tsCalls(deleted.graph).map(edge => edge.to), [helperNode.id]);
  await search.press("Enter");
  await results.getByRole("button").filter({ hasText: "decoy.ts:1" }).waitFor();
  assert.equal(await choice.count(), 0);
  assert.equal(navigations, 1);
  assert.deepEqual(errors, []);
  t.diagnostic("별칭과 동명 선언, 이름 가림, 기본 매개변수, 타입 전용 import 및 export, 제외 및 저장소 밖 파일, Swift 변경 보존, 갱신과 삭제를 확인");
});

test("TypeScript 객체 메서드의 호출 대상을 찾아 검색과 저장을 같은 탭에서 반영한다", { timeout: 40_000 }, async t => {
  const { root, project, after } = await makeWorkspace(t);
  const repository = join(root, "method-map");
  await mkdir(repository);
  execFileSync("git", ["-C", repository, "init", "--quiet"], { env: gitEnvironment });
  const factory = [
    "interface Completion { start(): number; resume(): number; }",
    "export function remoteCompletion(): Completion {",
    "  return {",
    "    start() { return 10; },",
    "    resume() { return 20; },",
    "  };",
    "}",
    "",
  ].join("\n");
  const caller = [
    'import { remoteCompletion } from "./remote-completion.js";',
    'import type { remoteCompletion as typeOnly } from "./remote-completion.js";',
    'import { remoteCompletion as escaped } from "../worldmap/remote-completion";',
    'const completion = remoteCompletion();',
    'const decoy: { start(): number } = { start() { return 999; } };',
    'const fromType = typeOnly();',
    'const fromOutside = escaped();',
    'const asserted = {} as typeof completion;',
    'const changed = remoteCompletion();',
    'const alias = changed;',
    'alias.start = () => 40;',
    'function* generatorFactory() { return { next() { return 41; } }; }',
    'async function asyncFactory() { return { catch() { return 42; } }; }',
    'const iterator = generatorFactory();',
    'const promise = asyncFactory();',
    'export function route() { return completion.start(); }',
    'export function unrelated() { return decoy.start(); }',
    'export function unsupported(key: "start") { fromType.start(); fromOutside.start(); asserted.start(); completion[key](); changed.start(); iterator.next(); promise.catch(); }',
    '',
  ].join("\n");
  await writeFile(join(repository, "remote-completion.ts"), factory);
  await writeFile(join(repository, "server.ts"), caller);

  const server = await startServer(project);
  after.push(() => server.stop());
  addRepository(server.url, repository);
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ baseURL: server.url, viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(8_000);
  let navigations = 0;
  const errors = [];
  page.on("framenavigated", frame => { if (frame === page.mainFrame()) navigations++; });
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(server.url);
  const map = page.locator("#world-map");
  await map.getByRole("button", { name: "remote-completion.ts", exact: true }).waitFor();

  async function graph() {
    const response = await page.request.get("/api/group");
    assert.ok(response.ok());
    return (await response.json()).repositories[0].graph;
  }
  const initial = await graph();
  function findNode({ nodes }, label, path) {
    const node = nodes.find(node => node.label === label && node.path === path && node.kind === "function");
    assert.ok(node, "노드를 찾을 수 없습니다. " + path + " " + label);
    return node;
  }
  const callerNode = findNode(initial, "route", "server.ts");
  const start = findNode(initial, "remoteCompletion.start", "remote-completion.ts");
  const resume = findNode(initial, "remoteCompletion.resume", "remote-completion.ts");
  const decoy = findNode(initial, "decoy.start", "server.ts");
  const unrelated = findNode(initial, "unrelated", "server.ts");
  const unsupported = findNode(initial, "unsupported", "server.ts");
  const calls = (graph, node) => graph.relations.filter(edge => edge.kind === "calls" && edge.from === node.id);
  const routeLine = caller.split("\n").findIndex(line => line.includes("function route")) + 1;
  assert.deepEqual(calls(initial, callerNode).map(edge => [edge.to, edge.path, edge.line]), [[start.id, "server.ts", routeLine]]);
  assert.deepEqual(calls(initial, unrelated).map(edge => edge.to), [decoy.id]);
  assert.deepEqual(calls(initial, unsupported), []);

  await page.locator("[data-search-repository]").filter({ hasText: "method-map" }).click();
  const search = page.getByRole("searchbox", { name: "기능 검색" });
  const results = page.getByRole("list", { name: "기능 검색 결과" });
  async function openMethod(label) {
    await search.fill(label);
    await search.press("Enter");
    await results.getByRole("button").filter({ hasText: label }).click();
    await map.getByRole("button", { name: label, exact: true, pressed: true }).waitFor();
  }
  await openMethod("remoteCompletion.start");
  const dialog = page.getByRole("dialog", { name: "코드 원문" });
  const code = dialog.locator("#node-source-code");
  await code.getByText("start() { return 10; }", { exact: true }).waitFor();

  await atomicSave(join(repository, "server.ts"), caller.replace("return completion.start()", "return completion.resume()"));
  const deadline = performance.now() + 8_000;
  let changed = await graph();
  while (calls(changed, callerNode)[0]?.to !== resume.id && performance.now() < deadline) {
    await wait(60);
    changed = await graph();
  }
  assert.deepEqual(calls(changed, callerNode).map(edge => edge.to), [resume.id]);
  assert.deepEqual(calls(changed, unrelated).map(edge => edge.to), [decoy.id]);
  await dialog.getByRole("button", { name: "코드 창 닫기" }).click();
  await openMethod("remoteCompletion.resume");
  await code.getByText("resume() { return 20; }", { exact: true }).waitFor();
  assert.equal(navigations, 1);
  assert.deepEqual(errors, []);
  t.diagnostic("팩터리 반환 객체와 동명 메서드를 구별하고 타입 전용, 범위 밖, 타입 단언, 속성 덮어쓰기, 동적 키, 비동기 및 제너레이터 래퍼를 연결에서 제외하고 명시한 인터페이스의 실제 구현에 연결");
});

test("JavaScript 직접 호출 지도와 검색을 저장 후 같은 탭에서 갱신한다", { timeout: 40_000 }, async t => {
  const { root, project, after } = await makeWorkspace(t);
  const repository = join(root, "javascript-client");
  const backend = join(root, "javascript-api");
  for (const path of [repository, backend]) {
    await mkdir(path);
    execFileSync("git", ["-C", path, "init", "--quiet"], { env: gitEnvironment });
  }
  const caller = [
    'import { validatePrimary as validate, validateAlternate } from "./validate.js";',
    'import { ignored } from "./ignored.js";',
    'import { outside } from "../outside.js";',
    'const { validateAlternate: fromCommonJS } = require("./validate.js");',
    'export function checkoutOrder() { sanity(); return validate(); }',
    'function sanity() { fetch("/validate", { method: "POST" }); }',
    'export function unsupported(validate) { validate(); ignored(); outside(); fromCommonJS(); }',
    '',
  ].join("\n");
  const primary = "export function validatePrimary() { return 10; }";
  const alternate = "export function validateAlternate() { return 20; }";
  const files = [
    ["main.js", caller],
    ["validate.js", primary + "\n" + alternate + "\n"],
    ["legacy.ts", 'import { validatePrimary } from "./validate.js";\nexport function legacyCheck() { return validatePrimary(); }\n'],
    ["validate.ts", primary.replace("10", "30") + "\n"],
    ["Local.swift", "enum Local { static func local() -> Int { return 1 } }\n"],
    ["ignored.js", "export function ignored() {}\n"],
    [".worldmapignore", "/ignored.js\n"],
  ];
  await Promise.all(files.map(([path, text]) => writeFile(join(repository, path), text)));
  await writeFile(join(root, "outside.js"), "export function outside() {}\n");
  await writeFile(join(backend, "server.js"), [
    'import express from "express";',
    'const app = express();',
    'app.post("/validate", (_req, res) => res.sendStatus(204));',
    '',
  ].join("\n"));

  const server = await startServer(project);
  after.push(() => server.stop());
  addRepository(server.url, repository);
  addRepository(server.url, backend);
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ baseURL: server.url, viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(8_000);
  let navigations = 0;
  const errors = [];
  page.on("framenavigated", frame => { if (frame === page.mainFrame()) navigations++; });
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(server.url);
  const screenshots = process.env.WORLDMAP_JS_CALL_QA_DIR;
  const map = page.locator("#world-map");
  const links = page.locator("#map-relations");
  await links.getByText("javascript-client → POST /validate → javascript-api", { exact: true }).waitFor({ state: "attached" });

  const response = await page.request.get("/api/group");
  assert.ok(response.ok());
  const { graph } = (await response.json()).repositories[0];
  function node(path, label) {
    const item = graph.nodes.find(item => item.kind === "function" && item.path === path && item.label === label);
    assert.ok(item, "함수 노드를 찾을 수 없습니다. " + path + " " + label);
    return item.id;
  }
  const checkout = node("main.js", "checkoutOrder");
  const sanity = node("main.js", "sanity");
  const primaryId = node("validate.js", "validatePrimary");
  const legacy = node("legacy.ts", "legacyCheck");
  const typeScriptTarget = node("validate.ts", "validatePrimary");
  node("Local.swift", "local()");
  assert.ok(graph.nodes.every(item => item.path !== "ignored.js" && item.path !== "outside.js"));
  assert.deepEqual(
    graph.relations.filter(edge => edge.kind === "calls" && edge.path === "main.js")
      .map(edge => [edge.from, edge.to, edge.line]).sort(),
    [[checkout, sanity, 5], [checkout, primaryId, 5]].sort(),
  );
  assert.deepEqual(graph.relations.filter(edge => edge.kind === "calls" && edge.from === legacy).map(edge => edge.to), [typeScriptTarget]);

  await page.locator("[data-search-repository]").filter({ hasText: "javascript-client" }).click();
  const search = page.getByRole("searchbox", { name: "기능 검색" });
  const results = page.getByRole("list", { name: "기능 검색 결과" });
  const dialog = page.getByRole("dialog", { name: "코드 원문" });
  const code = dialog.locator("#node-source-code");
  const primaryResult = results.getByRole("button").filter({ hasText: "validate.js:1" }).filter({ hasText: "validatePrimary" });
  const alternateResult = results.getByRole("button").filter({ hasText: "validate.js:2" }).filter({ hasText: "validateAlternate" });
  await search.fill("validate");
  await search.press("Enter");
  await primaryResult.click();
  await code.getByText(primary, { exact: true }).waitFor();
  await code.locator(".token.keyword").getByText("return", { exact: true }).waitFor();
  const initialLink = links.getByText("checkoutOrder → validatePrimary (main.js:5)", { exact: true });
  await initialLink.waitFor({ state: "attached" });
  assert.ok(await map.locator("#map-edges").isVisible());

  await dialog.getByRole("button", { name: "코드 창 닫기" }).click();
  await map.getByRole("button", { name: "checkoutOrder", exact: true }).click();
  await code.getByText("export function checkoutOrder() { sanity(); return validate(); }", { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "코드 창 닫기" }).click();
  if (screenshots) await page.screenshot({ path: join(screenshots, "js-map-before.png") });
  const changed = caller.replace("validatePrimary as validate, validateAlternate", "validateAlternate").replace("return validate()", "return validateAlternate()");
  await atomicSave(join(repository, "main.js"), changed);
  const updatedLink = links.getByText("checkoutOrder → validateAlternate (main.js:5)", { exact: true });
  await updatedLink.waitFor({ state: "attached" });
  assert.equal(await initialLink.count(), 0);
  await alternateResult.waitFor();
  if (screenshots) await page.screenshot({ path: join(screenshots, "js-map-after.png") });

  await atomicSave(join(repository, "validate.js"), "\n" + alternate.replace("20", "21") + "\n");
  await primaryResult.waitFor({ state: "detached" });
  await alternateResult.click();
  await code.getByText(alternate.replace("20", "21"), { exact: true }).waitFor();
  await updatedLink.waitFor({ state: "attached" });
  if (screenshots) await page.screenshot({ path: join(screenshots, "js-source-after.png") });
  assert.equal(navigations, 1);
  assert.deepEqual(errors, []);
  t.diagnostic(JSON.stringify({ browser: browser.version(), navigations, source: "validate.js", before: "validatePrimary", after: "validateAlternate" }));
});

test("두 저장소의 HTTP 연결을 표시하고 라우트 변경과 복원 때 같은 탭을 함께 갱신한다", { timeout: 55_000 }, async (t) => {
  const { root, project, after } = await makeWorkspace(t);
  const web = join(root, "사진 웹");
  const backend = join(root, "미디어 서버");
  const barriers = join(root, "barriers");
  for (const directory of [web, backend, barriers]) await mkdir(directory);
  for (const directory of [web, backend]) execFileSync("git", ["-C", directory, "init", "--quiet"], { env: gitEnvironment });
  await writeFile(join(web, "upload.ts"), 'export const upload = () => fetch("/photos", { method: "POST" });\n');
  await writeFile(join(web, ".worldmapignore"), "/ignored.ts\n");
  await writeFile(join(web, "ignored.ts"), 'fetch("/photos-v2", { method: "POST" });\n');
  const route = join(backend, "server.ts");
  const source = 'import express from "express";\nconst app = express();\napp.post("/photos", (_req, res) => res.sendStatus(204));\n';

  let server = await startServer(project, { WORLDMAP_TEST_PUBLICATION_BARRIERS: barriers });
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ baseURL: server.url });
  let navigations = 0;
  page.on("framenavigated", (frame) => { if (frame === page.mainFrame()) navigations++; });
  await page.goto(server.url);
  const map = page.getByRole("region", { name: "코드 그래프" });
  const lines = page.locator("#map-relations li");
  const photoRoute = lines.getByText("사진 웹 → POST /photos → 미디어 서버", { exact: true });
  const group = async () => {
    const response = await page.request.get("/api/group");
    assert.ok(response.ok());
    return response.json();
  };
  function verify(view, routePath, expected) {
    const [client, server] = view.repositories;
    assert.deepEqual(client.graph.http.map(({ kind, method, path }) => [kind, method, path]), [["request", "POST", "/photos"]]);
    assert.deepEqual(server.graph.http.map(({ kind, method, path }) => [kind, method, path]), [["route", "POST", routePath]]);
    assert.deepEqual(view.connections, expected ? [{ from: client.repository.id, to: server.repository.id,
      method: "POST", path: "/photos", ambiguous: false }] : []);
  }

  assert.match(addRepository(server.url, web), /저장소 등록 완료/);
  await map.waitFor();
  assert.equal(await page.locator("#map-overview").count(), 0);
  assert.equal(await page.locator("#map-heading").getAttribute("class"), "visually-hidden");
  assert.equal(await page.locator("#summary").count(), 0);
  assert.match(addRepository(server.url, backend), /저장소 등록 완료/);
  await map.getByRole("heading", { name: "미디어 서버", exact: true }).waitFor();
  await page.getByRole("button", { name: "다시 시도", exact: true }).waitFor();
  assert.equal(await photoRoute.count(), 0);
  let view = await group();
  assert.equal(view.repositories[0].repository.status, "ready");
  assert.equal(view.repositories[1].graph, null);

  await writeFile(route, source);
  await photoRoute.waitFor({ state: "attached" });
  verify(await group(), "/photos", true);
  assert.deepEqual(await map.getByRole("heading").allTextContents(), ["사진 웹", "미디어 서버"]);
  const folders = page.locator("#directory-list > li > details > summary");
  assert.deepEqual(await folders.allTextContents(), ["사진 웹", "미디어 서버"]);
  await folders.filter({ hasText: "미디어 서버" }).click();
  assert.ok(await page.locator("#directory-list").getByText("server.ts", { exact: true }).isVisible());

  await atomicSave(route, source + "app.get(");
  await page.locator("#notice-text").filter({ hasText: "server.ts의 구문을 확인해 주세요" }).waitFor({ state: "visible" });
  assert.equal(await photoRoute.count(), 1);
  verify(await group(), "/photos", true);

  await atomicSave(route, source.replace("/photos", "/photos-v2"));
  const first = await pendingPublication(barriers);
  verify(await group(), "/photos", true);
  assert.equal(await lines.count(), 1);
  await writeFile(join(barriers, first.replace("ready-", "release-")), "");
  await photoRoute.waitFor({ state: "detached" });
  verify(await group(), "/photos-v2", false);

  await atomicSave(route, source);
  const second = await pendingPublication(barriers, first);
  verify(await group(), "/photos-v2", false);
  await writeFile(join(barriers, second.replace("ready-", "release-")), "");
  await photoRoute.waitFor({ state: "attached" });
  verify(await group(), "/photos", true);
  assert.deepEqual(server.updates.map(({ parsedFiles }) => parsedFiles), [1, 1]);
  assert.equal(navigations, 1);
  const persisted = JSON.parse(await readFile(join(project, ".worldmap", "repository.json"), "utf8"));
  assert.deepEqual(persisted.repositories.map(({ path }) => path), [web, backend]);
  const taskFolder = join(project, ".worldmap", "tasks", "shared-photo");
  await mkdir(taskFolder);
  const { task, phase } = photoPlan();
  task.workspaces = persisted.repositories.map(({ id }, index) => ({ id: `workspace-${index}`, repositoryId: id, path: `code/${index}` }));
  await writeFile(join(taskFolder, "worldmap-plan-limit.json"), JSON.stringify(phase));
  await writeFile(join(taskFolder, "worldmap-task.json"), JSON.stringify(task));
  const rowStyle = (row) => row.evaluate(element => {
    const { padding, fontSize, fontWeight, borderTopWidth, backgroundColor } = getComputedStyle(element);
    const icon = getComputedStyle(element, "::before").width;
    return { padding, fontSize, fontWeight, borderTopWidth, backgroundColor, icon };
  });
  await page.locator("#files-tab").hover();
  const fileFolderStyle = await rowStyle(page.locator("#directory-list summary").filter({ hasText: "미디어 서버" }));
  const fileRowStyle = await rowStyle(page.locator("#directory-list").getByText("server.ts", { exact: true }));
  await showTasks(page);
  const taskRows = page.getByRole("button", { name: task.title, exact: true });
  await taskRows.nth(1).waitFor();
  assert.deepEqual(await rowStyle(page.locator("#task-list summary").filter({ hasText: "미디어 서버" })), fileFolderStyle);
  assert.deepEqual(await rowStyle(taskRows.nth(1)), fileRowStyle);
  assert.deepEqual(await page.locator("#task-list summary").allTextContents(), ["사진 웹", "미디어 서버"]);
  await taskRows.nth(1).click();
  assert.deepEqual(await taskRows.evaluateAll(rows => rows.map(row => row.getAttribute("aria-pressed"))), ["true", "true"]);
  assert.notEqual((await rowStyle(taskRows.nth(1))).backgroundColor, fileRowStyle.backgroundColor);
  await page.getByRole("button", { name: "전체 코드 지도" }).click();
  assert.equal(await map.getByRole("heading", { name: "미디어 서버", exact: true }).isVisible(), true);
  await server.stop();
  server = await startServer(project);
  const reopened = await browser.newPage();
  await reopened.goto(server.url);
  await reopened.locator("#map-relations li").getByText("사진 웹 → POST /photos → 미디어 서버", { exact: true })
    .waitFor({ state: "attached" });
  t.diagnostic("저장소 일부 실패, HTTP 최초 표시, 라우트 변경과 복원 시 한 응답으로 반영, 재실행 후 그룹 등록 복원");
});

test("Swift 구현 상세는 호출 대상, 순회, 대기와 실행 문맥을 확인한 범위에서 연결한다", async (t) => {
  const { project } = await makeWorkspace(t);
  const source = `func receive(_ value: Int) async throws {}
  enum App {
    static func update(_ items: [Int]) async throws {
      for item in items {
        try await receive(item)
        App.record(item)
      }
      async let first = App.calculate(1)
      async let second = App.calculate(2)
      let values = await [first, second]
      await App.display(values)
    }
    static func record(_ value: Int) {}
    static func calculate(_ value: Int) async -> Int { return value }
    @_Concurrency.MainActor static func display(_ values: [Int]) {}
    @MainActor static func displaySummary() {}
    static func ambiguous() { App.record(1); App.record(2) }
    static func extensionCaller() -> Bool { return OtherWorker.run(1) }
    static func flexibleCaller() -> Bool { return Flexible.run(1) }
    static func implicitAwait() async { async let result = App.calculate(1) }
    static func cycle() { App.cycle() }
    static func instanceCaller(_ sample: AppInstance) { sample.process() }
  }
  struct AppInstance { func process() {} }
  enum OtherWorker { static func run(_ value: String) -> Bool { return true } }
  enum Flexible {
    static func run(_ value: String) -> Bool { return true }
    static func run(_ value: Int, enabled: Bool = false) -> Bool { return enabled }
  }
  enum Shadowed {
    static let StaticWorker = LocalWorker()
    static func shadowedCaller() -> Bool { return StaticWorker.run(1) }
  }
  enum StaticWorker { static func run(_ value: Int) -> Bool { return true } }
  struct LocalWorker { func run(_ value: Int) -> Bool { return false } }
  `;
  const path = "App.swift";
  await writeFile(join(project, path), source);
  await writeFile(join(project, "Extension.swift"),
    "extension OtherWorker { static func run(_ value: Int) -> Bool { return false } }");
  const graph = await analyzeSwift(project);
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const detail = (name) => analyzeSwiftImplementation(graph.nodes.find(node => node.label === name),
    file => readFile(join(project, file), "utf8"),
    async (node, lines) => graph.relations
      .filter(r => r.from === node.id && r.kind === "calls" && lines.includes(r.line))
      .map(r => ({ line: r.line, target: nodes.get(r.to) })));
  const diagram = await detail("update(_:)");
  assert.match(diagram.summary, /items의 항목을 하나씩 처리.*동시에 진행할 수 있는 자식 작업 2개를 시작.*자식 작업 2개의 결과를 기다립니다/s);
  const step = (pattern) => diagram.steps.find(({ label }) => pattern.test(label));
  const edge = (a, b) => diagram.links.find(({ from, to }) => from === a.id && to === b.id);
  const loop = step(/items의 항목을 하나씩 순회/);
  const receive = step(/receive.*반환을 기다림/);
  const record = step(/^App.record/);
  const repeating = step(/반복 본문이 끝나면/);
  const first = step(/자식 작업 first 시작/);
  const second = step(/자식 작업 second 시작/);
  const awaitBoth = step(/자식 작업 first, second의 결과를 기다림/);
  const display = step(/display.*반환을 기다림/);
  assert.match(receive.unresolved, /정적으로 하나/);
  assert.match(edge(loop, receive).condition, /순회할 항목/);
  assert.equal(edge(receive, record).condition, "호출의 대기가 정상 종료된 뒤");
  assert.ok(edge(record, repeating));
  assert.equal(edge(loop, first).condition, "순회를 정상 종료한 뒤");
  assert.equal(edge(first, second).condition, "자식 작업을 시작한 뒤");
  assert.ok(edge(second, awaitBoth));
  assert.equal(edge(awaitBoth, display).condition, "자식 작업의 대기가 정상 종료된 뒤");
  assert.equal(record.implementation.path, path);
  assert.match(first.implementation.steps[1].label, /반환으로 종료/);
  assert.match(display.implementation.steps[1].label, /MainActor 실행 문맥/);
  const ambiguous = (await detail("ambiguous()")).steps.filter(({ label }) => label === "App.record(_:)");
  assert.equal(ambiguous.length, 2);
  assert.ok(ambiguous.every(({ unresolved, implementation }) => !implementation && /정적으로 하나/.test(unresolved)));
  const summaryFlow = await detail("displaySummary()");
  const attribute = summaryFlow.steps.find(({ label }) => label === "@MainActor 속성 지정");
  assert.equal(attribute.unresolved, "실행 문맥 확인 필요");
  assert.equal(projectKeyFlow(summaryFlow).flow.partial, true);
  const extension = (await detail("extensionCaller()")).steps.find(({ label }) => label === "OtherWorker.run(_:)");
  assert.match(extension.unresolved, /정적으로 하나/);
  assert.equal(extension.implementation, undefined);
  const shadowed = (await detail("shadowedCaller()")).steps.find(({ label }) => label === "StaticWorker.run(_:)");
  assert.match(shadowed.unresolved, /정적으로 하나/);
  assert.equal(shadowed.implementation, undefined);
  const flexible = (await detail("flexibleCaller()")).steps.find(({ label }) => label === "Flexible.run(_:)");
  assert.match(flexible.unresolved, /정적으로 하나/);
  assert.equal(flexible.implementation, undefined);
  const implicit = await detail("implicitAwait()");
  assert.match(implicit.summary, /자식 작업을 시작.*취소를 요청하고 종료를 기다립니다/s);
  const cleanup = implicit.steps.find(({ label }) => /남은 자식 작업을 정리/.test(label));
  assert.match(cleanup.note, /취소를 요청하고 종료를 기다립니다/);
  assert.ok(implicit.links.some(({ from, to }) => from === cleanup.id && implicit.steps[Number(to)].label === "함수 끝"));
  assert.ok((await detail("cycle()")).steps.some(({ unresolved }) => /돌아오는 호출/.test(unresolved ?? "")));
  assert.ok((await detail("instanceCaller(_:)")).steps.some(({ unresolved }) => /정적으로 하나/.test(unresolved ?? "")));
});

test("지도 코드 창을 고정하고 너비를 조절하며 좁은 지도에서도 닫을 수 있다", { timeout: 35_000 }, async (t) => {
  const { root, project, after } = await makeWorkspace(t);
  const examples = new Map();
  for (const [name, type] of [["사진 예제", "Photos"], ["앨범 예제", "Album"]]) {
    const directory = join(root, name);
    await mkdir(directory);
    execFileSync("git", ["-C", directory, "init", "--quiet"], { env: gitEnvironment });
    const source = `enum ${type} {\n  static let caption: String = "<strong>예제</strong>"\n${"  // 예제 코드\n".repeat(60)}}\n`;
    examples.set(type, source);
    await writeFile(join(directory, `${type}.swift`), source);
  }
  const { environment } = await setupCodexFixture(root, after);
  const server = await startServer(project, environment, ["--codex-chat"]);
  after.push(() => server.stop());
  for (const name of ["사진 예제", "앨범 예제"]) addRepository(server.url, join(root, name));
  const screenshots = process.env.WORLDMAP_CODE_WINDOW_QA_DIR;
  const browser = await chromium.launch({ executablePath: chrome, headless: !screenshots });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1680, height: 950 } });
  page.setDefaultTimeout(8_000);
  await page.goto(server.url);
  const map = page.getByRole("region", { name: "코드 그래프" });
  const photos = map.getByRole("button", { name: "Photos.swift", exact: true });
  const album = map.getByRole("button", { name: "Album.swift", exact: true });
  const dialog = page.getByRole("dialog", { name: "코드 원문" });
  const resize = dialog.getByRole("button", { name: "코드 창 너비 조절" });
  const close = dialog.getByRole("button", { name: "코드 창 닫기" });
  const sidebarToggle = page.getByRole("button", { name: "탐색", exact: true });
  const chatToggle = page.getByRole("button", { name: "대화", exact: true });
  const stage = map.locator("#map-stage");
  const code = dialog.locator("#node-source-code");
  const camera = () => map.locator("#map-nodes").evaluate(node => getComputedStyle(node).transform);
  const windowFrame = () => dialog.evaluate(({ offsetLeft, offsetTop, offsetWidth, offsetHeight }) =>
    ({ left: offsetLeft, top: offsetTop, width: offsetWidth, height: offsetHeight }));
  async function drag(handle, dx, dy) {
    const { x, y, width, height } = await handle.boundingBox();
    await page.mouse.move(x + width / 2, y + height / 2);
    await page.mouse.down();
    await page.mouse.move(x + width / 2 + dx, y + height / 2 + dy, { steps: 8 });
    await page.mouse.up();
  }

  await album.waitFor();
  const explorer = page.getByRole("tabpanel", { name: "파일 탐색기" });
  await explorer.getByText("사진 예제", { exact: true }).click();
  const file = explorer.getByRole("button", { name: "Photos.swift", exact: true });
  const mapBounds = await stage.boundingBox();
  await file.click();
  const string = code.locator(".token.string").getByText('"<strong>예제</strong>"', { exact: true });
  await string.waitFor();
  assert.equal(await code.textContent(), examples.get("Photos"));
  assert.equal(await code.locator("strong").count(), 0);
  const tokenColor = locator => locator.evaluate(node => getComputedStyle(node).color);
  const keyword = code.locator(".token.keyword").getByText("let", { exact: true });
  assert.notEqual(await tokenColor(string), await tokenColor(keyword));
  assert.notEqual(await tokenColor(code.locator(".token.comment").first()), await tokenColor(keyword));
  const frame = await dialog.boundingBox();
  const sidebar = await page.locator("#sidebar-divider").boundingBox();
  const searchFields = await page.locator(".map-search-fields").boundingBox();
  const controls = await map.locator("#map-view-controls").boundingBox();
  assert.ok(frame.x >= sidebar.x + sidebar.width && frame.x <= sidebar.x + sidebar.width + 8);
  assert.ok(Math.abs(frame.y - (searchFields.y + searchFields.height + 8)) < 1);
  assert.ok(Math.abs(frame.y + frame.height - (controls.y - 8)) < 1);
  assert.equal(frame.width, 480);
  assert.deepEqual(await stage.boundingBox(), mapBounds);
  await close.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.ok(await file.evaluate(node => node === document.activeElement));
  await map.getByRole("button", { name: "초기화", exact: true }).click();
  const beforeOpen = await camera();
  await photos.click();
  await dialog.getByText("enum Photos", { exact: false }).waitFor();
  const initial = await windowFrame();
  assert.equal(initial.width, 480);
  const before = await camera();
  assert.equal(before, beforeOpen);
  await drag(dialog.locator("h2"), 130, 54);
  assert.deepEqual(await windowFrame(), initial);
  assert.equal(await dialog.getByRole("button", { name: "코드 창 이동" }).count(), 0);
  await drag(resize, -180, -380);
  assert.deepEqual(await windowFrame(), { ...initial, width: 320 });
  await drag(resize, 72, 62);
  assert.deepEqual(await windowFrame(), { ...initial, width: 392 });
  await resize.press("ArrowRight");
  await resize.press("ArrowDown");
  const adjusted = await windowFrame();
  assert.deepEqual(adjusted, { ...initial, width: 412 });
  assert.equal(await camera(), before);
  const body = dialog.getByRole("region", { name: "소스 코드" });
  assert.ok(await body.evaluate(node => node.scrollHeight > node.clientHeight));
  if (screenshots) await page.screenshot({ path: join(screenshots, "adjusted.png") });

  await album.click();
  await dialog.getByText("enum Album", { exact: false }).waitFor();
  assert.deepEqual(await windowFrame(), adjusted);
  await close.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await album.click();
  await dialog.getByText("enum Album", { exact: false }).waitFor();
  assert.deepEqual(await windowFrame(), adjusted);

  await chatToggle.click();
  await page.setViewportSize({ width: 1000, height: 560 });
  await chatToggle.click();
  await page.waitForFunction(() => {
    const stage = document.getElementById("map-stage").getBoundingClientRect();
    const frame = document.getElementById("node-source").getBoundingClientRect();
    return frame.width < 360 && frame.left >= stage.left && frame.right <= stage.right && frame.bottom <= innerHeight;
  });
  await close.click({ trial: true });
  if (screenshots) await page.screenshot({ path: join(screenshots, "narrow.png") });

  await page.setViewportSize({ width: 800, height: 600 });
  await chatToggle.click();
  await page.waitForFunction(() => document.getElementById("node-source").getBoundingClientRect().right <=
    document.getElementById("chat-divider").getBoundingClientRect().left);
  await close.click({ trial: true });
  const overlayWidth = (await windowFrame()).width;
  const chatDivider = page.getByRole("separator", { name: "대화 패널 폭" });
  await chatDivider.press("ArrowRight");
  await page.waitForFunction(width => document.getElementById("node-source").offsetWidth > width, overlayWidth);
  await chatDivider.press("ArrowLeft");
  await page.waitForFunction(width => document.getElementById("node-source").offsetWidth === width, overlayWidth);
  await page.setViewportSize({ width: 580, height: 600 });
  await page.waitForFunction(() => {
    const pane = document.getElementById("node-source");
    return pane.getBoundingClientRect().right <= document.getElementById("chat-divider").getBoundingClientRect().left &&
      document.getElementById("node-source-name").clientWidth > 0;
  });
  await close.click({ trial: true });

  await page.setViewportSize({ width: 800, height: 600 });
  await sidebarToggle.click();
  await page.waitForFunction(() => document.getElementById("node-source").getBoundingClientRect().left >=
    document.getElementById("sidebar-divider").getBoundingClientRect().right);
  await close.click({ trial: true });
  await sidebarToggle.click();

  await page.setViewportSize({ width: 1680, height: 950 });
  await page.waitForFunction(({ left, top, width, height }) => {
    const pane = document.getElementById("node-source");
    return pane.offsetLeft === left && pane.offsetTop === top && pane.offsetWidth === width && pane.offsetHeight === height;
  }, adjusted);
  await close.click();
  await dialog.waitFor({ state: "hidden" });
  t.diagnostic("검색과 확대 컨트롤 사이를 채우고 너비 조절 중에도 원문 창의 위치와 높이 및 카메라를 유지하며, 좁은 화면에서 닫기와 너비 복원 확인");
});

test("지도 노드의 원문이 저장소와 공개본에 맞게 열리고 닫아도 지도를 유지한다", { timeout: 40_000 }, async (t) => {
  const { root, project, after } = await makeWorkspace(t);
  const first = join(root, "첫 사진 저장소");
  const second = join(root, "둘째 사진 저장소");
  const barriers = join(root, "barriers");
  const swiftPath = "Media/Photos.swift";
  const scriptPath = "Server/upload.ts";
  const example = limit => `enum Photos {
  static let title = "<em id='preview-markup'>예제</em>"
  static func acceptsFile(bytes: Int) -> Bool { bytes <= ${limit} }
  static func acceptsFile(bytes: Double) -> Bool { bytes <= 24.5 }
}
`;
  const script = 'fetch("/photos", { method: "POST" });\n';
  for (const [directory, limit] of [[first, "10_000_000"], [second, "20_000_000"]]) {
    await mkdir(join(directory, "Media"), { recursive: true });
    await mkdir(join(directory, "Server"));
    execFileSync("git", ["-C", directory, "init", "--quiet"], { env: gitEnvironment });
    await writeFile(join(directory, swiftPath), example(limit));
    await writeFile(join(directory, scriptPath), script);
    await writeFile(join(directory, "Media", "Secrets.swift"), "enum SyntheticProtectedExample {}\n");
  }
  await mkdir(barriers);
  const server = await startServer(project, { WORLDMAP_TEST_PUBLICATION_BARRIERS: barriers });
  after.push(() => server.stop());
  addRepository(server.url, first);
  addRepository(server.url, second);
  const screenshots = process.env.WORLDMAP_NODE_SOURCE_QA_DIR;
  const browser = await chromium.launch({ executablePath: chrome, headless: !screenshots });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, baseURL: server.url });
  page.setDefaultTimeout(8_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(server.url);
  const map = page.getByRole("region", { name: "코드 그래프" });
  const firstMap = map.getByRole("region", { name: "첫 사진 저장소", exact: true });
  const secondMap = map.getByRole("region", { name: "둘째 사진 저장소", exact: true });
  const dialog = page.getByRole("dialog", { name: "코드 원문" });
  const code = dialog.locator("code");
  const close = dialog.getByRole("button", { name: "코드 창 닫기" });
  const firstFile = firstMap.getByRole("button", { name: "Photos.swift", exact: true });
  await secondMap.getByRole("button", { name: "Photos.swift", exact: true }).waitFor();
  const camera = () => map.locator("#map-nodes").evaluate(node => getComputedStyle(node).transform);
  const overview = await camera();
  await map.getByRole("button", { name: "확대", exact: true }).click();
  await map.locator("#map-stage").press("ArrowRight");
  const before = await camera();
  assert.notEqual(before, overview);
  await firstFile.click();
  await dialog.getByText("10_000_000", { exact: false }).waitFor();
  assert.equal(await code.textContent(), example("10_000_000"));
  assert.equal(await page.locator("#preview-markup").count(), 0);
  assert.equal(await dialog.locator("#node-source-lines").textContent(), "1\n2\n3\n4\n5");
  await dialog.getByText("첫 사진 저장소 / Media/Photos.swift:1~5", { exact: true }).waitFor();
  await close.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.ok(await firstFile.evaluate(node => node === document.activeElement));
  assert.equal(await camera(), before);
  await map.getByRole("button", { name: "초기화" }).click();

  const acceptsInt = cluster => cluster.getByRole("button", { name: "acceptsFile(bytes:)", exact: true })
    .and(cluster.locator('[title$="Media/Photos.swift:3"]'));
  await acceptsInt(firstMap).click();
  await dialog.getByText("10_000_000", { exact: false }).waitFor();
  assert.equal(await code.textContent(), "static func acceptsFile(bytes: Int) -> Bool { bytes <= 10_000_000 }");
  await dialog.getByText("첫 사진 저장소 / Media/Photos.swift:3", { exact: true }).waitFor();
  if (screenshots) await page.screenshot({ path: join(screenshots, "function.png") });
  await close.click();

  await secondMap.getByRole("button", { name: "Photos.swift", exact: true }).click();
  await dialog.getByText("20_000_000", { exact: false }).waitFor();
  await close.click();
  await acceptsInt(secondMap).click();
  await dialog.getByText("20_000_000", { exact: false }).waitFor();
  assert.equal(await code.textContent(), "static func acceptsFile(bytes: Int) -> Bool { bytes <= 20_000_000 }");
  await dialog.getByText("둘째 사진 저장소 / Media/Photos.swift:3", { exact: true }).waitFor();
  await close.click();
  await secondMap.getByRole("button", { name: "upload.ts", exact: true }).click();
  await dialog.getByText("fetch", { exact: false }).waitFor();
  assert.equal(await code.textContent(), script);
  await close.click();

  const firstPublished = (await (await page.request.get("/api/group")).json()).repositories.find(item => item.repository.path === first);
  const repository = firstPublished.repository.id;
  const publication = firstPublished.publication;
  const file = firstPublished.graph.nodes.find(node => node.kind === "file" && node.path === swiftPath);
  const readSource = (node, revision = publication) => page.request.get(`/api/node-source?${
    new URLSearchParams({ node, repository, publication: revision })}`);
  assert.equal((await readSource(JSON.stringify(["file", "Media/Secrets.swift"]))).status(), 404);
  assert.equal((await readSource(JSON.stringify(["file", "../Media/Photos.swift"]))).status(), 404);
  assert.equal((await readSource(file.id, "다른 공개본")).status(), 409);
  const type = firstPublished.graph.nodes.find(node => node.kind === "type" && node.label === "Photos");
  const typeExcerpt = await (await readSource(type.id)).json();
  assert.equal(typeExcerpt.text, example("10_000_000").trimEnd());

  const firstSource = url => url.pathname === "/api/node-source" && url.searchParams.get("repository") === repository &&
    url.searchParams.get("node") === file.id;
  let allowSource;
  let startSource;
  const sourceGate = new Promise(resolve => { allowSource = resolve; });
  const sourceStarted = new Promise(resolve => { startSource = resolve; });
  await page.route(firstSource, async route => { startSource(); await sourceGate; await route.continue(); });
  await firstFile.click();
  await sourceStarted;
  await close.click();
  await dialog.waitFor({ state: "hidden" });
  await secondMap.getByRole("button", { name: "Photos.swift", exact: true }).click();
  await dialog.getByText("20_000_000", { exact: false }).waitFor();
  const lateSource = page.waitForResponse(response => firstSource(new URL(response.url())));
  allowSource();
  await (await lateSource).finished();
  await page.unroute(firstSource);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await code.textContent(), example("20_000_000"));
  await close.click();

  await firstFile.click();
  await dialog.getByText("10_000_000", { exact: false }).waitFor();
  await atomicSave(join(first, swiftPath), example("11_111_111"));
  const waiting = await pendingPublication(barriers);
  assert.equal((await readSource(file.id)).status(), 409);
  assert.equal(await code.textContent(), example("10_000_000"));
  await writeFile(join(barriers, waiting.replace("ready-", "release-")), "");
  await dialog.getByText("11_111_111", { exact: false }).waitFor();
  assert.equal(await code.textContent(), example("11_111_111"));

  const latest = (await (await page.request.get("/api/group")).json()).repositories.find(item => item.repository.path === first).publication;
  await atomicSave(join(first, ".worldmapignore"), `${swiftPath}\n`);
  const excluded = await pendingPublication(barriers, waiting);
  assert.equal((await readSource(file.id, latest)).status(), 422);
  await writeFile(join(barriers, excluded.replace("ready-", "release-")), "");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await page.locator("#node-source-code").textContent(), "");
  assert.deepEqual(errors, []);
  t.diagnostic("같은 이름과 경로의 두 저장소를 구분하고 코드와 줄 번호, 지도 위치 복원, 소스 저장과 제외 규칙 반영 확인");
});

test("파일 탐색기, 저장소 검색과 프로젝트 대화가 같은 전체 지도에서 코드 위치와 핵심 흐름을 연다", { timeout: 55_000 }, async (t) => {
  const { root, project, after } = await makeWorkspace(t);
  const backend = join(root, "백엔드");
  const other = join(root, "다른 저장소");
  const barriers = join(root, "barriers");
  for (const directory of [backend, other, barriers]) await mkdir(directory);
  for (const directory of [backend, other]) execFileSync("git", ["-C", directory, "init", "--quiet"], { env: gitEnvironment });
  const photos = `import Foundation
  enum PhotoError: Error { case missingFileSize, tooLarge }
  enum Photos {
    static func uploadPhoto(sourceURL: Foundation.URL) throws {
      try Photos.validatePhotoFileBytes(sourceURL: sourceURL)
      Photos.sendPhoto()
    }
    static func validatePhotoFileBytes(sourceURL: Foundation.URL) throws {
      guard let bytes = try sourceURL.resourceValues(forKeys: [.fileSizeKey]).fileSize else {
        throw PhotoError.missingFileSize
      }
      guard bytes <= 10_000_000 else { throw PhotoError.tooLarge }
      SizeLimits.applyByteLimit()
    }
    static func sendPhoto() {}
  }
  `;
  const policySource = `enum SizeLimits {
    static func applyByteLimit() { SizeLimits.isPolicyEnabled() }
    static func isPolicyEnabled() -> Bool { return true }
  }
  `;
  const source = join(backend, "Media", "Photos.swift");
  const policy = join(backend, "Policies", "SizeLimits.swift");
  for (const folder of [backend, other]) {
    await mkdir(join(folder, "Media"));
    await mkdir(join(folder, "Policies"));
    await writeFile(join(folder, "Media", "Photos.swift"), folder === backend ? photos : photos.replace("10_000_000", "20_000_000"));
    await writeFile(join(folder, "Policies", "SizeLimits.swift"), policySource);
  }
  const { environment, protocol } = await setupCodexFixture(root, after);
  const server = await startServer(project, { ...environment, WORLDMAP_TEST_PUBLICATION_BARRIERS: barriers,
    WORLDMAP_TEST_INITIAL_PUBLICATION_BARRIERS: barriers }, ["--codex-chat"]);
  after.push(() => server.stop());
  addRepository(server.url, backend);
  const firstPending = await pendingPublication(barriers);
  const screenshots = process.env.WORLDMAP_MAP_NAV_QA_DIR;
  const browser = await chromium.launch({ executablePath: chrome, headless: !screenshots });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ baseURL: server.url, viewport: { width: 1680, height: 950 } });
  page.setDefaultTimeout(8_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    const NativeEventSource = window.EventSource;
    window.EventSource = class extends NativeEventSource {
      constructor(url, options) {
        super(url, options);
        if (new URL(url, location.href).pathname === "/api/events") window.interruptGraphStream = () => {
          this.close();
          this.dispatchEvent(new Event("error"));
        };
      }
    };
  });
  await page.goto(server.url);
  const map = page.getByRole("region", { name: "코드 그래프" });
  const backendMap = map.getByRole("region", { name: "백엔드", exact: true });
  const otherMap = map.getByRole("region", { name: "다른 저장소", exact: true });
  const core = map.getByRole("region", { name: "핵심 흐름" });
  const search = page.getByRole("searchbox", { name: "기능 검색" });
  await search.waitFor();
  assert.equal(await search.isDisabled(), true);
  const locator = join(project, ".worldmap", "project-flow-location.json");

  const composer = page.getByRole("textbox", { name: "메시지" });
  const send = async (text, answer) => {
    const responses = page.getByText(answer, { exact: true });
    const previous = await responses.count();
    await composer.fill(text);
    await composer.press("Enter");
    await responses.nth(previous).waitFor();
    await page.locator("#chat-working").waitFor({ state: "hidden" });
  };
  await send("사진 업로드는 어떻게 동작해?", "파일 크기를 확인한 뒤 사진을 업로드합니다.");
  await assert.rejects(access(locator), { code: "ENOENT" });
  assert.equal(await core.count(), 0);
  const waitingForGraph = page.waitForResponse(async response => response.url() === server.url + "/api/project-flow" &&
    response.ok() && (await response.json()).pending === true);
  await send("사진 업로드 흐름을 그래프로 보여 줘.", "사진 업로드의 핵심 흐름을 요청했습니다.");
  await waitingForGraph;
  assert.equal(await core.count(), 0);
  await writeFile(join(barriers, firstPending.replace("ready-", "release-")), "");
  await core.getByText("기준 초과 → 오류로 중단", { exact: true }).waitFor();
  await page.getByRole("button", { name: "전체 지도 보기" }).click();
  const middle = await page.locator(".map").boundingBox();
  const graph = await map.locator("#map-stage").boundingBox();
  const searchFields = await page.locator(".map-search-fields").boundingBox();
  assert.deepEqual(graph, middle, "그래프가 가운데 영역 전체를 채워야 한다");
  assert.ok(searchFields.width <= 300 && searchFields.height <= 32);
  assert.ok(Math.abs(searchFields.x + searchFields.width / 2 - (graph.x + graph.width / 2)) < 1);

  addRepository(server.url, other);
  const secondPending = await pendingPublication(barriers, firstPending);
  await writeFile(join(barriers, secondPending.replace("ready-", "release-")), "");
  await otherMap.getByRole("button", { name: "Photos.swift" }).waitFor();
  await backendMap.getByRole("button", { name: "Photos.swift" }).waitFor();
  const camera = map.locator("#map-nodes");
  const readCamera = () => camera.evaluate(node => getComputedStyle(node).transform);
  const fullView = await readCamera();
  await map.getByRole("button", { name: "확대", exact: true }).click();
  const beforeCamera = await readCamera();
  assert.notEqual(beforeCamera, fullView);
  const unrelatedNode = backendMap.getByRole("button", { name: "Photos.swift" });
  const unrelatedBefore = await unrelatedNode.boundingBox();
  const selectedBefore = otherMap.getByRole("button", { name: "Photos.swift" });
  await selectedBefore.click();
  assert.equal(await selectedBefore.getAttribute("aria-pressed"), "true");
  assert.equal(await readCamera(), beforeCamera);
  assert.deepEqual(await unrelatedNode.boundingBox(), unrelatedBefore);
  if (process.env.WORLDMAP_NODE_GRAPH_QA_DIR) {
    await page.screenshot({ path: join(process.env.WORLDMAP_NODE_GRAPH_QA_DIR, "repositories.png") });
  }
  const previousScroll = await page.locator(".map").evaluate(map => map.scrollTop);
  const graphStream = url => url.origin === server.url && url.pathname === "/api/events";
  await page.route(graphStream, route => route.abort());
  await page.evaluate(() => window.interruptGraphStream());
  await page.locator("#map-connection").waitFor({ state: "visible" });
  await send("사진 업로드 흐름을 그래프로 보여 줘.", "사진 업로드의 핵심 흐름을 요청했습니다.");
  assert.equal(await core.count(), 0);
  await page.unroute(graphStream);
  await core.getByText("기준 초과 → 오류로 중단", { exact: true }).waitFor();
  await page.locator("#map-connection").waitFor({ state: "hidden" });
  assert.equal(await map.getAttribute("data-flow-focus"), "true");
  assert.ok(await map.getByRole("button", { name: "확대", exact: true }).isVisible());
  await page.waitForFunction(previous => getComputedStyle(document.getElementById("map-nodes")).transform !== previous,
    beforeCamera);
  assert.equal(await otherMap.count(), 1);
  assert.ok(await core.getByText("파일 크기 확인", { exact: true }).first().isVisible());
  assert.ok(await core.getByText("Photos.sendPhoto()", { exact: true }).first().isVisible());
  assert.doesNotMatch(await core.textContent(), /10,000,000바이트|Photos.swift|구현 상세/);
  assert.equal(await backendMap.getByRole("button", { name: "uploadPhoto(sourceURL:)" }).getAttribute("aria-pressed"), "true");
  const instructions = (await protocol()).filter(item => item.method === "thread/inject_items");
  assert.equal(instructions.length, 1);
  assert.equal(instructions[0].includesProjectFlow, true);

  const base = (await (await page.request.get("/api/group")).json()).repositories[0];
  const searchArgs = new URLSearchParams({ repository: base.repository.id, q: "사진 용량 검사" });
  const found = await (await page.request.get("/api/search?" + searchArgs)).json();
  assert.equal(found.publication, base.publication);
  const byteNode = found.matches.find(({ label }) => label === "validatePhotoFileBytes(sourceURL:)");
  assert.ok(byteNode);
  const readDetails = (publication, node = byteNode.id) => page.request.get("/api/implementation?" +
    new URLSearchParams({ repository: base.repository.id, publication, node }));
  assert.equal((await readDetails(base.publication, "../Secrets.swift")).status(), 404);
  const initialDetail = (await (await readDetails(base.publication)).json()).diagram;
  assert.match(initialDetail.summary, /10,000,000바이트 초과일 때는 오류로 종료합니다/);
  assert.match(JSON.stringify(initialDetail), /참을 반환합니다/);

  await atomicSave(policy, policySource.replace("return true", "return false"));
  const policyPending = await pendingPublication(barriers, firstPending, secondPending);
  assert.equal((await readDetails(base.publication)).status(), 409);
  await writeFile(join(barriers, policyPending.replace("ready-", "release-")), "");
  const group = async () => (await page.request.get("/api/group")).json();
  let policyRevision;
  for (let i = 0; i < 50; i++) {
    policyRevision = (await group()).repositories[0].publication;
    if (policyRevision !== base.publication) break;
    await wait(50);
  }
  assert.notEqual(policyRevision, base.publication);
  assert.match(JSON.stringify(await (await readDetails(policyRevision)).json()), /거짓을 반환합니다/);

  await atomicSave(source, photos.replaceAll("sendPhoto", "shipPhoto").replace("10_000_000", "7_000_003"));
  const pending = await pendingPublication(barriers, firstPending, secondPending, policyPending);
  assert.equal((await readDetails(policyRevision)).status(), 409);
  assert.ok(await core.getByText("Photos.sendPhoto()", { exact: true }).first().isVisible());
  await writeFile(join(barriers, pending.replace("ready-", "release-")), "");
  await core.getByText("Photos.shipPhoto()", { exact: true }).first().waitFor({ state: "visible" });
  assert.doesNotMatch(await core.textContent(), /7,000,003바이트/);
  await page.getByRole("button", { name: "전체 지도 보기" }).click();
  await otherMap.getByRole("button", { name: "Photos.swift" }).waitFor();
  assert.equal(await selectedBefore.getAttribute("aria-pressed"), "true");
  assert.equal(await page.locator(".map").evaluate(map => map.scrollTop), previousScroll);
  assert.equal(await readCamera(), beforeCamera);
  assert.deepEqual(await unrelatedNode.boundingBox(), unrelatedBefore);

  const explorer = page.getByRole("tabpanel", { name: "파일 탐색기" });
  const backendTree = explorer.locator("#directory-list > li > details").filter({
    has: page.getByText("백엔드", { exact: true }),
  });
  await backendTree.getByText("백엔드", { exact: true }).click();
  await backendTree.getByText("Media", { exact: true }).click();
  assert.equal(await search.isEnabled(), true);
  await map.getByRole("button", { name: "초기화" }).click();
  const fileCamera = await camera.evaluate(node => new DOMMatrix(getComputedStyle(node).transform).a);
  await backendTree.getByRole("button", { name: "Photos.swift", exact: true }).click();
  const fileOnMap = backendMap.getByRole("button", { name: "Photos.swift", exact: true });
  await page.waitForFunction(([file, previous]) => {
    const stage = document.getElementById("map-stage").getBoundingClientRect();
    const dot = file.querySelector(".map-dot").getBoundingClientRect();
    const current = new DOMMatrix(getComputedStyle(document.getElementById("map-nodes")).transform).a;
    return current > previous && dot.left >= stage.left && dot.right <= stage.right && dot.top >= stage.top && dot.bottom <= stage.bottom;
  }, [await fileOnMap.elementHandle(), fileCamera]);
  assert.equal(await fileOnMap.getAttribute("aria-pressed"), "true");
  assert.equal(await otherMap.count(), 1);
  assert.equal(await core.count(), 0);
  if (screenshots) await page.screenshot({ path: join(screenshots, "file.png") });

  await map.getByRole("button", { name: "초기화" }).click();
  await camera.evaluate(layer => {
    const before = layer.style.transform;
    const observer = new MutationObserver(() => {
      if (before === layer.style.transform) return;
      observer.disconnect();
      layer.querySelector('.map-point[aria-pressed="true"]').click();
      window.manualCamera = { transform: layer.style.transform, selectedAt: performance.now() };
    });
    observer.observe(layer, { attributes: true, attributeFilter: ["style"] });
  });
  await backendTree.getByRole("button", { name: "Photos.swift", exact: true }).click();
  await page.waitForFunction(() => window.manualCamera && performance.now() - window.manualCamera.selectedAt > 350);
  assert.equal(await camera.evaluate(node => node.style.transform), await page.evaluate(() => window.manualCamera.transform));

  await page.emulateMedia({ reducedMotion: "reduce" });
  const results = page.getByRole("list", { name: "기능 검색 결과" });
  const find = async (query, name) => {
    await search.fill(query);
    await search.press("Enter");
    const result = results.getByRole("button", { name });
    await result.waitFor();
    return result;
  };
  await (await find("사진 용량 검사", /validatePhotoFileBytes/)).click();
  await core.getByText("기준 초과 → 오류로 중단", { exact: true }).waitFor();
  assert.equal(await backendMap.getByRole("button", { name: "validatePhotoFileBytes(sourceURL:)" }).getAttribute("aria-pressed"), "true");
  assert.notEqual(await readCamera(), beforeCamera);
  if (screenshots) await page.screenshot({ path: join(screenshots, "search.png") });

  await (await find("사진 업로드", /^uploadPhoto/)).click();
  await core.getByText("Photos.shipPhoto()", { exact: true }).first().waitFor();
  const searchCamera = await readCamera();
  const searchFlow = await core.textContent();
  await page.getByRole("button", { name: "전체 지도 보기" }).click();
  await send("사진 업로드 흐름을 그래프로 보여 줘.", "사진 업로드의 핵심 흐름을 요청했습니다.");
  await core.getByText("Photos.shipPhoto()", { exact: true }).first().waitFor();
  assert.equal(await readCamera(), searchCamera);
  assert.equal(await core.textContent(), searchFlow);
  if (screenshots) await page.screenshot({ path: join(screenshots, "chat.png") });

  const isDirectFlow = url => url.pathname === "/api/project-flow" && url.searchParams.has("node");
  const holdSearchFlow = async () => {
    let releaseSearch;
    let directStarted;
    const searchGate = new Promise(resolve => { releaseSearch = resolve; });
    const heldRequest = new Promise(resolve => { directStarted = resolve; });
    await page.route(isDirectFlow, async route => { directStarted(); await searchGate; await route.continue(); });
    await (await find("사진 용량 검사", /validatePhotoFileBytes/)).click();
    await heldRequest;
    return async () => {
      const arrived = page.waitForResponse(response => isDirectFlow(new URL(response.url())));
      releaseSearch();
      await (await arrived).finished();
      await page.unroute(isDirectFlow);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    };
  };
  const releaseForSelection = await holdSearchFlow();
  await fileOnMap.click();
  await releaseForSelection();
  assert.equal(await fileOnMap.getAttribute("aria-pressed"), "true");
  assert.equal(await core.count(), 0);

  await (await find("사진 업로드", /^uploadPhoto/)).click();
  await core.getByText("Photos.shipPhoto()", { exact: true }).first().waitFor();
  const releaseForScopeChange = await holdSearchFlow();
  await explorer.getByText("다른 저장소", { exact: true }).click();
  assert.equal(await page.locator("#map-search-scope").textContent(), "다른 저장소");
  await releaseForScopeChange();
  assert.ok(await core.getByText("Photos.shipPhoto()", { exact: true }).first().isVisible());
  await atomicSave(source, photos.replaceAll("sendPhoto", "finishPhoto"));
  const latestPending = await pendingPublication(barriers, firstPending, secondPending, policyPending, pending);
  await writeFile(join(barriers, latestPending.replace("ready-", "release-")), "");
  await core.getByText("Photos.finishPhoto()", { exact: true }).first().waitFor();

  await page.getByRole("button", { name: "전체 지도 보기" }).click();
  const location = JSON.parse(await readFile(locator, "utf8"));
  await atomicSave(locator, JSON.stringify({ ...location, request: "711acee0-065e-4d47-893d-27db31299807", file: "../Secrets.swift" }));
  await page.getByRole("status").getByText(/조회 위치가 올바른지/).waitFor();
  assert.equal(await map.getAttribute("data-flow-focus"), "false");
  t.diagnostic("파일 위치 확대, 저장소 범위 검색, 검색과 대화의 동일한 지도 위치 및 핵심 흐름 확인");
  assert.deepEqual(errors, []);
});

test("실행 중 CLI 등록으로 분석을 자동 시작하고 열린 브라우저에 최초 그래프를 표시한다", { timeout: 45_000 }, async (t) => {
  const { repository, project, after } = await makeFixture(t);
  await access(chrome);
  const server = await startServer(project);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: !process.env.WORLDMAP_NODE_GRAPH_QA_DIR });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ baseURL: server.url, viewport: { width: 1440, height: 900 } });
  const browserErrors = [];
  page.on("pageerror", (error) => browserErrors.push(error.message));
  await page.goto(server.url);
  await page.getByRole("heading", { name: "코드 지도" }).waitFor();
  assert.equal(await page.locator("#graph").isVisible(), false);
  const states = await page.evaluateHandle(() => new Promise((resolve) => {
    const seen = [];
    const events = new EventSource("/api/events");
    events.addEventListener("open", () => resolve(seen), { once: true });
    events.addEventListener("repository", (event) => {
      const state = JSON.parse(event.data).status;
      seen.push(state);
      if (state === "ready" || state === "failed") events.close();
    });
  }));
  assert.equal(await page.getByRole("button", { name: "저장소 등록" }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "대화", exact: true }).isDisabled(), true);
  assert.match(addRepository(server.url, repository), /저장소 등록 완료/);
  const persisted = JSON.parse(await readFile(join(project, ".worldmap", "repository.json"), "utf8"));
  assert.equal(persisted.path, repository);
  try {
    await focusCaller(page);
    await policyNode(page, initialPolicy).waitFor({ timeout: 10_000 });
  } catch (error) {
    const status = await (await page.request.get("/api/repository")).json();
    throw new Error(`최초 호출이 표시되지 않았습니다. ${JSON.stringify(status.repository)}`, { cause: error });
  }
  assert.deepEqual(await states.jsonValue(), ["analyzing", "ready"]);
  assert.equal(await page.locator("#flight").isVisible(), false);
  assert.match(await page.locator("#map-relations").textContent(), /prepare.*→ acceptsFile/);
  assert.equal(await policyNode(page, alternatePolicy).count(), 0);
  await page.locator("#clear-map-focus").click();
  const api = await page.request.get("/api/graph");
  assert.ok(api.ok());
  inspectCall((await api.json()).graph);
  assert.match(addRepository(server.url, repository), /이미 등록된 저장소/);
  const explorer = page.getByRole("tabpanel", { name: "파일 탐색기" });
  await explorer.waitFor({ timeout: 3_000 });
  await explorer.locator("#directory-list > li > details > summary").click();
  const callerFile = explorer.getByText(basename(callerPath), { exact: true });
  assert.equal(await callerFile.isVisible(), false);
  for (const name of dirname(callerPath).split("/")) {
    await explorer.locator("summary").getByText(name, { exact: true }).click();
  }
  assert.equal(await callerFile.getAttribute("title"), callerPath);
  await callerFile.waitFor();
  const addedPath = join(repository, dirname(callerPath), "ExplorerExample.swift");
  const map = page.locator("#world-map");
  const region = map.locator(`.map-region[data-region="${photoRegion}"]`);
  const originalMarkers = await region.getByRole("button").allTextContents();
  const stage = map.locator("#map-stage");
  const camera = map.locator("#map-nodes");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const sky = () => stage.evaluate(node => {
    const nebula = getComputedStyle(node, "::before");
    return { name: nebula.animationName, duration: nebula.animationDuration, transform: nebula.transform,
      background: getComputedStyle(node).backgroundColor };
  });
  const firstSky = await sky();
  assert.equal(firstSky.name, "nebula-drift");
  assert.equal(firstSky.duration, "48s");
  assert.equal(firstSky.background, "rgb(5, 5, 8)");
  const stageHandle = await stage.elementHandle();
  await page.waitForFunction(([node, transform]) => getComputedStyle(node, "::before").transform !== transform,
    [stageHandle, firstSky.transform]);
  await page.emulateMedia({ reducedMotion: "reduce" });
  assert.equal((await sky()).name, "none");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const cameraState = () => camera.evaluate(node => {
    const matrix = new DOMMatrix(getComputedStyle(node).transform);
    return { x: matrix.e, y: matrix.f, scale: matrix.a, flat: matrix.is2D };
  });
  const initialView = await cameraState();
  assert.equal(initialView.flat, true);
  const grab = await stage.boundingBox();
  const edges = map.locator("#map-edges");
  const starsInCorner = () => edges.evaluate(canvas => {
    const width = Math.floor(canvas.width / 5), height = Math.floor(canvas.height / 5);
    const pixels = canvas.getContext("2d").getImageData(0, 0, width, height).data;
    const stars = [];
    for (let index = 3; index < pixels.length; index += 4) {
      if (pixels[index]) stars.push([index, pixels[index]]);
    }
    return stars;
  });
  const distantStars = await starsInCorner();
  assert.ok(distantStars.length > 0);
  const repoMarker = map.locator(".map-cluster h2 .map-dot").first();
  const starState = () => repoMarker.evaluate(marker => {
    const bounds = marker.closest("#map-stage").getBoundingClientRect(), dot = marker.getBoundingClientRect();
    return { x: dot.x + dot.width / 2 - bounds.x, y: dot.y + dot.height / 2 - bounds.y,
      glow: getComputedStyle(marker.parentElement, "::before").backgroundImage };
  });
  const starBefore = await starState();
  assert.match(starBefore.glow, /^radial-gradient/);
  if (process.env.WORLDMAP_NODE_GRAPH_QA_DIR) {
    await page.screenshot({ path: join(process.env.WORLDMAP_NODE_GRAPH_QA_DIR, "overview.png") });
  }
  const wheelX = grab.x + grab.width / 2 + 32;
  const wheelY = grab.y + grab.height / 2 - 28;
  const sourceFile = region.getByRole("button", { name: basename(callerPath) });
  const stablePosition = () => sourceFile.evaluate(node => [node.getBoundingClientRect().x, node.getBoundingClientRect().y]);
  const wheel = await stage.evaluateHandle(node => {
    const position = [];
    node.addEventListener("wheel", event => {
      const bounds = node.getBoundingClientRect();
      position.push(event.clientX - bounds.left, event.clientY - bounds.top);
    }, { once: true });
    return position;
  });
  await page.mouse.move(wheelX, wheelY);
  await page.mouse.wheel(0, -110);
  await page.waitForFunction(([node, scale]) => new DOMMatrix(getComputedStyle(node).transform).a > scale,
    [await camera.elementHandle(), initialView.scale]);
  const zoomed = await cameraState();
  const ratio = zoomed.scale / initialView.scale;
  const [relativeX, relativeY] = await wheel.jsonValue();
  assert.ok(Math.abs(zoomed.x - (relativeX + (initialView.x - relativeX) * ratio)) < .01);
  assert.ok(Math.abs(zoomed.y - (relativeY + (initialView.y - relativeY) * ratio)) < .01);
  await page.mouse.move(grab.x + 10, grab.y + 15);
  await page.mouse.down();
  await page.mouse.move(grab.x + 57, grab.y + 39, { steps: 5 });
  await page.mouse.up();
  const moved = await cameraState();
  assert.ok(Math.abs(moved.x - zoomed.x - 47) < .01);
  assert.ok(Math.abs(moved.y - zoomed.y - 24) < .01);
  assert.equal(moved.scale, zoomed.scale);
  const starAfter = await starState();
  assert.equal(starAfter.glow, starBefore.glow);
  assert.ok(Math.abs(starAfter.x - (moved.x + (starBefore.x - initialView.x) * ratio)) < .05);
  assert.ok(Math.abs(starAfter.y - (moved.y + (starBefore.y - initialView.y) * ratio)) < .05);
  assert.deepEqual(await starsInCorner(), distantStars);
  await stage.press("ArrowRight");
  assert.ok(Math.abs((await cameraState()).x - moved.x + 50) < .01);
  const closeCodeWindow = page.getByRole("button", { name: "코드 창 닫기" });
  await sourceFile.click();
  await closeCodeWindow.click();
  const from = region.getByRole("button", { name: callerDeclaration });
  const light = await edges.evaluateHandle(canvas => {
    const drawn = [];
    const context = canvas.getContext("2d");
    const arc = context.arc.bind(context);
    context.arc = (x, y, ...rest) => {
      drawn.push({ x, y });
      arc(x, y, ...rest);
    };
    return drawn;
  });
  await from.click();
  await page.waitForFunction(drawn => drawn.length > 2 && drawn.some(point =>
    Math.hypot(point.x - drawn[0].x, point.y - drawn[0].y) > 2), light);
  assert.equal(await from.getAttribute("aria-pressed"), "true");
  assert.equal(await region.getByRole("button", { name: "acceptsFile(bytes:)" }).getAttribute("data-dimmed"), "false");
  assert.match(await map.getByRole("list", { name: "지도 연결" }).textContent(), /prepare.*→ acceptsFile/);
  const dot = from.locator(".map-dot");
  await page.waitForFunction(([canvas, source]) => {
    const bounds = canvas.getBoundingClientRect();
    const anchor = source.getBoundingClientRect();
    const scale = canvas.width / bounds.width;
    const x = (anchor.x + anchor.width / 2 - bounds.x) * scale;
    const y = (anchor.y + anchor.height / 2 - bounds.y) * scale;
    const pixels = canvas.getContext("2d").getImageData(x - 3, y - 3, 6, 6).data;
    return pixels.some((value, index) => index % 4 === 0 && value > 145 &&
      pixels[index + 1] > 170 && pixels[index + 2] > 215 && pixels[index + 3] > 170);
  }, [await edges.elementHandle(), await dot.elementHandle()]);
  if (process.env.WORLDMAP_NODE_GRAPH_QA_DIR) {
    await page.screenshot({ path: join(process.env.WORLDMAP_NODE_GRAPH_QA_DIR, "selected.png") });
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  await closeCodeWindow.click();
  await from.click();
  const lightFrames = (await light.jsonValue()).length;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal((await light.jsonValue()).length, lightFrames);
  assert.equal(await from.getAttribute("aria-pressed"), "true");
  await map.getByRole("button", { name: "초기화" }).click();
  const centered = await stage.evaluate(node => {
    const bounds = node.getBoundingClientRect();
    const dots = [...node.querySelectorAll(".map-dot")].map(dot => dot.getBoundingClientRect());
    const xs = dots.map(dot => dot.x + dot.width / 2 - bounds.left);
    const ys = dots.map(dot => dot.y + dot.height / 2 - bounds.top);
    return [(Math.min(...xs) + Math.max(...xs)) / 2 - node.clientWidth / 2,
      (Math.min(...ys) + Math.max(...ys)) / 2 - node.clientHeight / 2];
  });
  assert.ok(centered.every(offset => Math.abs(offset) < .1), `선택한 함수까지 포함한 중심과의 차이: ${centered}`);
  await map.getByRole("button", { name: "선택 해제" }).click();
  await map.getByRole("button", { name: "초기화" }).click();
  assert.deepEqual(await cameraState(), initialView);
  const beforeSave = await stablePosition();
  await writeFile(addedPath, "func explorerExample() {}\n");
  await explorer.getByText("ExplorerExample.swift", { exact: true }).waitFor({ timeout: 10_000 });
  assert.equal(await callerFile.isVisible(), true);
  await mkdir(join(repository, "Alpha"));
  await writeFile(join(repository, "Alpha", "Landing.swift"), "struct Landing { static func landing() { landing() } }\n");
  await writeFile(join(repository, photoRegion, "First.swift"), "func first() {}\n");
  await map.getByRole("button", { name: "Landing.swift", exact: true }).waitFor({ timeout: 10_000 });
  assert.equal(await map.locator(".map-region").first().getAttribute("data-region"), photoRegion);
  assert.deepEqual((await region.getByRole("button").allTextContents()).slice(0, originalMarkers.length), originalMarkers);
  assert.deepEqual(await stablePosition(), beforeSave);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await map.getByRole("button", { name: "초기화" }).click();
  await map.getByRole("button", { name: "Landing.swift", exact: true }).click();
  await closeCodeWindow.click();
  await map.getByRole("button", { name: "landing()", exact: true }).click();
  assert.match(await map.getByRole("list", { name: "지도 연결" }).textContent(), /landing\(\) → landing\(\)/);
  await page.waitForFunction(([drawn, count]) => drawn.length > count, [light, lightFrames], { timeout: 2_500 });
  await map.getByRole("button", { name: "선택 해제" }).click();
  assert.deepEqual(browserErrors, []);
  if (process.env.WORLDMAP_SCREENSHOT) await page.screenshot({ path: process.env.WORLDMAP_SCREENSHOT });
});

function policyNode(page, target) {
  return page.locator("#map-nodes").getByRole("button", { name: policyDeclaration, exact: true })
    .and(page.getByTitle(new RegExp(`/[^/]*${target}\\.swift:`)));
}

async function focusCaller(page) {
  const map = page.getByRole("region", { name: "코드 그래프" });
  const close = page.getByRole("button", { name: "코드 창 닫기" });
  await map.getByRole("button", { name: basename(callerPath), exact: true }).press("Enter");
  await close.click();
  await map.getByRole("button", { name: callerDeclaration, exact: true }).press("Enter");
  await close.click();
}

async function startBrowserFixture(fixture, { environment, startProxy } = {}) {
  const server = await startServer(fixture.project, environment);
  const browser = await chromium.launch({ executablePath: chrome, headless: true }).catch(async (error) => {
    await server.stop();
    throw error;
  });
  let proxy;
  fixture.after.push(async () => {
    await browser.close();
    await proxy?.stop();
    await server.stop();
  });
  proxy = await startProxy?.(server.url);
  const url = proxy?.url ?? server.url;
  const page = await browser.newPage({ baseURL: url, viewport: { width: 1440, height: 900 } });
  let topLevelLoads = 0;
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) topLevelLoads++;
  });
  await page.goto(url);
  addRepository(server.url, fixture.repository);
  await focusCaller(page);
  await policyNode(page, initialPolicy).waitFor({ state: "visible", timeout: 10_000 });
  return { page, server, proxy, loads: () => topLevelLoads };
}

async function atomicSave(path, text) {
  const temporary = path + ".tmp";
  await writeFile(temporary, text);
  await rename(temporary, path);
}

function replacePhotoPolicy(text) {
  const before = `${initialPolicy}.acceptsFile(bytes: bytes)`;
  assert.equal(text.split(before).length, 2, "검증용 호출 한 줄이 있어야 한다");
  return text.replace(before, `${alternatePolicy}.acceptsFile(bytes: bytes)`);
}

async function verifyCallChange(page) {
  await policyNode(page, alternatePolicy).waitFor({ state: "visible", timeout: 12_000 });
  const visibleAt = performance.now();
  assert.equal(await policyNode(page, initialPolicy).count(), 0);
  const graph = (await (await page.request.get("/api/graph")).json()).graph;
  inspectUpdatedCall(graph);
  return visibleAt;
}

function inspectUpdatedCall(graph) {
  const caller = graph.nodes.find((node) => node.path === callerPath && node.label === callerDeclaration);
  const target = graph.nodes.find((node) => node.path === targetPath && node.label === policyDeclaration);
  const alternative = graph.nodes.find((node) => node.path === alternativePath && node.label === policyDeclaration);
  assert.ok(caller && target && alternative);
  assert.ok(graph.relations.some((relation) => relation.kind === "calls" && relation.from === caller.id &&
    relation.to === alternative.id && relation.path === callerPath && relation.line === callLine));
  assert.ok(!graph.relations.some((relation) => relation.kind === "calls" && relation.from === caller.id &&
    relation.to === target.id));
}

test("실제 등록 폴더를 옮긴 동안의 저장을 감시 복구 뒤 같은 탭에 표시한다", { timeout: 40_000 }, async (t) => {
  const fixture = await makeFixture(t, "저장소-감시-검증");
  const { page, server, loads } = await startBrowserFixture(fixture);
  const notice = page.locator("#notice-text");
  const source = join(fixture.repository, callerPath);
  const original = await readFile(source, "utf8");
  const moved = join(fixture.root, "repo-moved");
  await rename(fixture.repository, moved);
  try {
    await atomicSave(join(moved, callerPath), replacePhotoPolicy(original));
    await notice.filter({ hasText: "파일 감시가 중단됐습니다" }).waitFor({ state: "visible", timeout: 6_000 });
    assert.ok(await policyNode(page, initialPolicy).isVisible());
    const response = await fetch(`${server.url}/api/graph`, { signal: AbortSignal.timeout(5_000) });
    assert.ok(response.ok);
    inspectCall((await response.json()).graph);
    assert.equal(server.updates.length, 0);
  } finally {
    await rename(moved, fixture.repository);
  }

  await verifyCallChange(page);
  await notice.waitFor({ state: "hidden", timeout: 8_000 });
  assert.equal(server.updates.length, 0, "놓친 저장은 변경 묶음 대신 복구 재분석으로 처리해야 한다");
  await atomicSave(source, original);
  await policyNode(page, initialPolicy).waitFor({ state: "visible", timeout: 10_000 });
  assert.equal(await policyNode(page, alternatePolicy).count(), 0);
  assert.equal(server.updates.length, 1, "복구 뒤의 일반 저장은 기존 갱신 경로를 사용해야 한다");
  assert.equal(loads(), 1);
  t.diagnostic("실제 폴더 이동 감지, 이동 중 저장, 복구 재분석 및 후속 저장 자동 갱신, 최상위 페이지 이동 1회");
});

test("감시 오류가 이어져도 기존 그래프를 유지하고 복구 분석에서 제외 규칙과 새 저장을 확인한다", { timeout: 55_000 }, async (t) => {
  const fixture = await makeFixture(t);
  const rule = join(fixture.repository, ".worldmapignore");
  const stashedRule = join(fixture.root, "stashed-rule");
  const gate = join(fixture.root, "watch-interrupted");
  const barriers = join(fixture.root, "recovery-barriers");
  const ignoredPath = "Ignored.swift";
  await mkdir(barriers);
  await writeFile(rule, `/${ignoredPath}\n`);
  await writeFile(join(fixture.repository, ignoredPath), "enum IgnoredSample {}\n");
  const { page, server, loads } = await startBrowserFixture(fixture, { environment: {
    WORLDMAP_TEST_WATCH_GATE: gate, WORLDMAP_TEST_RECOVERY_BARRIERS: barriers,
  } });
  const notice = page.locator("#notice-text");
  const oldCall = policyNode(page, initialPolicy);
  const retry = page.getByRole("button", { name: "다시 시도" });
  const source = join(fixture.repository, callerPath);

  await writeFile(gate, "");
  await notice.filter({ hasText: "파일 감시가 중단됐습니다" }).waitFor({ state: "visible", timeout: 8_000 });
  await rename(rule, stashedRule);
  await atomicSave(source, replacePhotoPolicy(await readFile(source, "utf8")));
  await retry.waitFor({ state: "visible", timeout: 14_000 });
  assert.equal((await readFile(gate, "utf8")).trim().split("\n").length, 4);
  assert.match(await notice.textContent(), /그래프가 최신 상태인지 확인할 수 없습니다.*경로와 접근 권한/);
  assert.ok(await oldCall.isVisible());
  assert.equal(server.updates.length, 0);

  await rename(gate, join(fixture.root, "watch-restored"));
  await retry.click();
  await notice.filter({ hasText: "기존 제외 규칙 .worldmapignore을 찾을 수 없습니다" })
    .waitFor({ state: "visible", timeout: 8_000 });
  assert.ok(await oldCall.isVisible());

  await rename(stashedRule, rule);
  const publication = await pendingPublication(barriers);
  assert.match(await notice.textContent(), /파일 감시를 복구했습니다.*그래프가 최신 상태인지 확인할 수 없습니다/);
  assert.ok(await oldCall.isVisible());
  const additionalPath = "DuringRecovery.swift";
  await atomicSave(join(fixture.repository, additionalPath), "enum DuringRecovery {}\n");
  await writeFile(join(barriers, publication.replace("ready-", "release-")), "");
  await verifyCallChange(page);
  await notice.waitFor({ state: "hidden", timeout: 8_000 });
  const deadline = performance.now() + 10_000;
  while (server.updates.length === 0 && performance.now() < deadline) await wait(20);
  assert.equal(server.updates.length, 1, "복구 분석 중의 저장은 다음 묶음에서 처리해야 한다");
  const { graph } = await (await page.request.get("/api/graph")).json();
  assert.ok(graph.nodes.some((node) => node.path === additionalPath));
  assert.ok(!graph.nodes.some((node) => node.path === ignoredPath));
  assert.equal(loads(), 1);
  t.diagnostic("감시 오류와 자동 복구 네 번의 실패, 규칙 파일의 소실 및 복원, 복구 공개 전 안내 유지와 후속 저장 반영");
});

test("알림이 끊긴 동안 공개된 그래프를 재연결한 브라우저 탭에서 자동 표시한다", { timeout: 40_000 }, async (t) => {
  const fixture = await makeFixture(t);
  const { page, server, proxy, loads } = await startBrowserFixture(fixture, { startProxy: startEventStreamProxy });
  const isEventStream = request => {
    const url = new URL(request.url());
    return url.origin === proxy.url && url.pathname === "/api/events";
  };
  const source = join(fixture.repository, callerPath);
  const updated = replacePhotoPolicy(await readFile(source, "utf8"));

  const interruptedStream = page.waitForEvent("requestfailed", { predicate: isEventStream, timeout: 8_000 });
  proxy.interrupt();
  const interrupted = await interruptedStream;
  await atomicSave(source, updated);

  const deadline = performance.now() + 10_000;
  while (server.updates.length === 0 && performance.now() < deadline) await wait(20);
  assert.equal(server.updates.length, 1, "연결이 끊긴 동안 서버가 새 그래프를 한 번 공개해야 한다");
  const published = await fetch(`${server.url}/api/graph`, { signal: AbortSignal.timeout(5_000) });
  assert.ok(published.ok);
  inspectUpdatedCall((await published.json()).graph);
  assert.ok(await policyNode(page, initialPolicy).isVisible());
  assert.equal(await policyNode(page, alternatePolicy).count(), 0);

  const reconnected = page.waitForResponse((response) => isEventStream(response.request()) && response.ok(), { timeout: 12_000 });
  const latest = page.waitForResponse((response) =>
    response.url() === `${proxy.url}/api/group` && response.ok(), { timeout: 12_000 });
  proxy.restore();
  const [stream, graph] = await Promise.all([reconnected, latest]);
  assert.match(stream.headers()["content-type"], /^text\/event-stream/);
  inspectUpdatedCall((await graph.json()).repositories[0].graph);
  await policyNode(page, alternatePolicy).waitFor({ state: "visible", timeout: 8_000 });
  assert.equal(await policyNode(page, initialPolicy).count(), 0);
  assert.equal(server.updates.length, 1);
  assert.equal(loads(), 1, "새로고침 없이 같은 탭에서 갱신해야 한다");
  t.diagnostic(JSON.stringify({
    interrupted: interrupted.failure()?.errorText, publishedDuringInterruption: true,
    reconnectedStatus: stream.status(), graphStatus: graph.status(), topLevelLoads: loads(),
  }));
});

test("World Map 재실행 뒤 같은 탭의 기본 그래프를 복원하고 기존 주소의 다른 프로젝트를 무시한다", { timeout: 45_000 }, async (t) => {
  const { project, repository, root, after } = await makeFixture(t);
  let server = await startServer(project);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ baseURL: server.url });
  page.setDefaultTimeout(9_000);
  let navigations = 0;
  page.on("framenavigated", frame => { if (frame === page.mainFrame()) navigations++; });
  await page.goto(server.url);
  addRepository(server.url, repository);
  await focusCaller(page);
  await policyNode(page, initialPolicy).waitFor();
  const connectionNotice = page.getByText(/터미널에서 World Map을 다시 실행해 주세요/);
  const previousUrl = server.url;
  await server.stop("SIGINT");
  await connectionNotice.waitFor();
  assert.ok(await policyNode(page, initialPolicy).isVisible());

  const isPreviousStream = response => {
    const url = new URL(response.url());
    return url.origin === previousUrl && url.pathname === "/api/events";
  };
  const rejectedStream = page.waitForResponse(response => isPreviousStream(response) && response.status() === 404);
  const otherService = createServer((_request, response) => response.writeHead(404).end());
  otherService.listen(Number(new URL(previousUrl).port), "127.0.0.1");
  await once(otherService, "listening");
  try {
    await rejectedStream;
    assert.ok(await connectionNotice.isVisible());
  } finally {
    await new Promise((resolve, reject) => otherService.close(error => error ? reject(error) : resolve()));
  }
  const source = join(repository, callerPath);
  const original = await readFile(source, "utf8");
  await atomicSave(source, replacePhotoPolicy(original));
  server = await startServer(project);
  assert.equal(server.url, previousUrl);
  await verifyCallChange(page);
  await connectionNotice.waitFor({ state: "hidden" });

  const portFile = join(".worldmap", "browser-port");
  const otherProject = join(root, "other-project");
  await mkdir(join(otherProject, ".worldmap"), { recursive: true });
  await writeFile(join(otherProject, portFile), await readFile(join(project, portFile)));
  await server.stop("SIGINT");
  await connectionNotice.waitFor();
  const differentProject = page.waitForResponse(response => isPreviousStream(response) && response.ok());
  const foreign = await startServer(otherProject);
  after.push(() => foreign.stop());
  assert.equal(foreign.url, previousUrl);
  await differentProject;
  assert.ok(await connectionNotice.isVisible());
  assert.ok(await policyNode(page, alternatePolicy).isVisible());
  const expected = await page.locator("#workspace").getAttribute("data-project");
  assert.equal((await fetch(foreign.url + "/api/group", { headers: { "X-World-Map-Project": expected } })).status, 409);

  await atomicSave(source, original);
  server = await startServer(project);
  assert.notEqual(server.url, previousUrl);
  assert.ok((await fetch(foreign.url)).ok, "다른 프로젝트가 같은 주소에서 계속 동작해야 한다");
  const opened = await browser.newPage();
  await opened.goto(server.url);
  await focusCaller(opened);
  await policyNode(opened, initialPolicy).waitFor();
  assert.ok(await policyNode(page, alternatePolicy).isVisible());
  assert.ok(await connectionNotice.isVisible());
  assert.equal(navigations, 1);
  t.diagnostic(JSON.stringify({ previousUrl, fallbackUrl: server.url, topLevelLoads: navigations }));
});

async function freeBytes(path) {
  const { bavail, bsize } = await statfs(path, { bigint: true });
  return Number(bavail * bsize);
}

async function allocatedBytes(directory) {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    const sizes = await Promise.all(entries.map(async (entry) => {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) return await allocatedBytes(path);
      if (!entry.isFile()) return 0;
      return (await stat(path)).blocks * 512;
    }));
    return sizes.reduce((sum, size) => sum + size, 0);
  } catch (error) {
    if (error.code === "ENOENT") return 0;
    throw error;
  }
}

for (const mode of ["cow", "copy"]) {
  test(`실제 ${mode === "cow" ? "COW 복제" : "일반 복사"}에서 파일 저장 후 열린 브라우저의 직접 호출을 교체한다`,
    { timeout: 40_000 }, async (t) => {
      assert.equal(process.platform, "darwin", "이 검증의 복제 기준 환경은 현재 Mac이다");
      const fixture = await makeFixture(t);
      const { page, server, loads } = await startBrowserFixture(fixture, {
        environment: mode === "copy" ? { WORLDMAP_TEST_CLONE_ERROR: "ENOTSUP" } : undefined,
      });
      const source = join(fixture.repository, callerPath);
      const updated = replacePhotoPolicy(await readFile(source, "utf8"));
      const workspace = join(fixture.project, ".worldmap");
      const beforeFree = await freeBytes(workspace);
      const beforeAllocated = await allocatedBytes(workspace);
      let minimumFree = beforeFree;
      let maximumAllocated = beforeAllocated;
      let measuring = true;
      const samples = (async () => {
        while (measuring) {
          const [free, allocated] = await Promise.all([freeBytes(workspace), allocatedBytes(workspace)]);
          minimumFree = Math.min(minimumFree, free);
          maximumAllocated = Math.max(maximumAllocated, allocated);
          await wait(10);
        }
      })();
      const start = performance.now();
      let visibleAt;
      try {
        await atomicSave(source, updated);
        visibleAt = await verifyCallChange(page);
      } finally {
        measuring = false;
        await samples;
      }
      assert.equal(loads(), 1, "같은 페이지에서 갱신해야 한다");
      assert.equal(server.updates.length, 1);
      const report = server.updates[0];
      assert.equal(report.method, mode);
      assert.equal(report.parsedFiles, 1);
      assert.ok(report.databaseBytes > 0);
      t.diagnostic(JSON.stringify({ ...report, browserMilliseconds: Math.round(visibleAt - start),
        sampledExtraAllocatedBytes: maximumAllocated - beforeAllocated, sampledVolumeFreeDecreaseBytes: beforeFree - minimumFree }));
      if (mode === "copy") assert.ok(report.spaceRequiredBytes >= maximumAllocated - beforeAllocated);
    });
}

async function pendingPublication(barriers, ...previous) {
  const timeout = performance.now() + 10_000;
  while (performance.now() < timeout) {
    const name = (await readdir(barriers)).find((file) => file.startsWith("ready-") && !previous.includes(file));
    if (name) return name;
    await wait(20);
  }
  assert.fail("검증용 공개 대기 지점에 도달하지 않았다");
}

test("앞선 분석 결과를 검증하는 동안 다음 저장이 와도 결과를 순서대로 공개한다", { timeout: 40_000 }, async (t) => {
  const fixture = await makeFixture(t);
  const barriers = join(fixture.root, "barriers");
  await mkdir(barriers);
  const { page, server, loads } = await startBrowserFixture(fixture, {
    environment: { WORLDMAP_TEST_PUBLICATION_BARRIERS: barriers },
  });
  const source = join(fixture.repository, callerPath);
  const initial = await readFile(source, "utf8");
  await atomicSave(source, replacePhotoPolicy(initial));
  const first = await pendingPublication(barriers);
  assert.ok(await policyNode(page, initialPolicy).isVisible(), "새 결과가 나오기 전에는 기존 그래프를 유지해야 한다");
  await atomicSave(source, initial);
  await wait(400);
  assert.equal((await readdir(barriers)).filter((name) => name.startsWith("ready-")).length, 1);
  await writeFile(join(barriers, first.replace("ready-", "release-")), "");
  await verifyCallChange(page);
  const second = await pendingPublication(barriers, first);
  assert.ok(await policyNode(page, alternatePolicy).isVisible());
  await writeFile(join(barriers, second.replace("ready-", "release-")), "");
  await policyNode(page, initialPolicy).waitFor({ state: "visible", timeout: 10_000 });
  assert.equal(await policyNode(page, alternatePolicy).count(), 0);
  assert.equal(server.updates.length, 2);
  assert.equal(loads(), 1);
});

for (const [name, environment, message] of [
  ["DB 복제 권한 오류", { WORLDMAP_TEST_CLONE_ERROR: "EACCES" }, /EACCES/],
  ["일반 복사에 필요한 여유 공간 부족", { WORLDMAP_TEST_CLONE_ERROR: "ENOTSUP", WORLDMAP_TEST_NO_COPY_SPACE: "1" }, /저장 공간을 확보/],
]) {
  test(`${name}에 기존 그래프와 조치 안내를 유지한다`, { timeout: 35_000 }, async (t) => {
    const fixture = await makeFixture(t);
    const { page, server, loads } = await startBrowserFixture(fixture, { environment });
    const source = join(fixture.repository, callerPath);
    await atomicSave(source, replacePhotoPolicy(await readFile(source, "utf8")));
    const notice = page.getByText(/저장한 변경이 그래프에 반영되지 않았습니다/);
    await notice.waitFor({ state: "visible", timeout: 10_000 });
    assert.match(await notice.textContent(), message);
    assert.ok(await policyNode(page, initialPolicy).isVisible());
    assert.equal(await policyNode(page, alternatePolicy).count(), 0);
    assert.ok(await page.getByRole("button", { name: "다시 시도" }).isVisible());
    assert.equal(server.updates.length, 0);
    assert.equal(loads(), 1);
  });
}

for (const restart of [false, true]) {
  test(restart ? "재실행 뒤 A를 선택할 때 원격 마무리를 재개한다" : "한 번의 PR 요청 뒤 전체 병합과 검색 공개로 A만 완료한다",
    { timeout: 80_000 }, async (t) => {
    const { root, project, repository, after } = await makeFixture(t);
    const gitAt = (folder, ...args) => execFileSync("git", ["-C", folder, ...args], {
      env: gitEnvironment, encoding: "utf8", timeout: 12_000,
    }).trim();
    const commit = (folder, text) => {
      gitAt(folder, "add", ".");
      gitAt(folder, "-c", "user.name=World Map Test", "-c", "user.email=worldmap@example.invalid",
        "commit", "--quiet", "--no-gpg-sign", "-m", text);
      return gitAt(folder, "rev-parse", "HEAD");
    };
    const baseCommit = commit(repository, "검증 기준");
    gitAt(repository, "branch", "-M", "main");
    const bare = join(root, "origin.git");
    gitAt(root, "init", "--quiet", "--bare", bare);
    gitAt(repository, "push", "--quiet", bare, "HEAD:refs/heads/main");
    const remote = "https://github.com/worldmap-fixture/photos.git";
    gitAt(repository, "remote", "add", "origin", remote);
    gitAt(repository, "config", "url.file://" + bare + ".insteadOf", remote);

    const { environment, protocol } = await setupCodexFixture(root, after);
    const prState = join(root, "pulls.json");
    const remoteTick = join(root, "remote-tick");
    const receiptGate = join(root, "receipt-gate");
    const clock = join(root, "remote-clock");
    if (restart) environment.WORLDMAP_TEST_RECEIPT_GATE = receiptGate;
    else {
      environment.WORLDMAP_TEST_REMOTE_TICK = remoteTick;
      environment.WORLDMAP_TEST_REMOTE_CLOCK = clock;
    }
    const ghProgram = join(root, "read-pull.mjs");
    await writeFile(ghProgram, [
      'import { appendFileSync, readFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'const root = process.env.WORLDMAP_CHAT_FIXTURE_ROOT;',
      'const number = Number(process.argv[4]);',
      'const result = JSON.parse(readFileSync(join(root, "pulls.json"), "utf8"))[number];',
      'if (!result || process.argv[2] !== "pr" || process.argv[3] !== "view") process.exit(2);',
      'appendFileSync(join(root, "pull-reads.jsonl"), JSON.stringify({ number, state: result.state }) + "\\n");',
      'console.log(JSON.stringify(result));',
    ].join("\n"));
    await writeFile(join(root, "bin", "gh"), '#!/bin/sh\nexec "' + process.execPath + '" "' + ghProgram + '" "$@"\n', { mode: 0o700 });
    const tasks = join(root, "tasks");
    const config = join(project, ".worldmap");
    await mkdir(config);
    await writeFile(join(config, "repository.json"), JSON.stringify({
      id: "photo-repo", path: repository, remote: { repository: "worldmap-fixture/photos", branch: "main" },
    }));
    for (const id of ["A", "B"]) {
      const { task, phase } = photoPlan();
      task.id = id;
      task.title = "원격 마무리 " + id;
      task.workspaces[0].repositoryId = "photo-repo";
      task.implementation = [{ workspace: task.workspaces[0].id, baseCommit }];
      phase.changes.push({ id: "upload-guidance", reason: "권장 크기 안내를 추가합니다.", effects: [] });
      const folder = join(tasks, id);
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, task.phases[0].file), JSON.stringify(phase));
      await writeFile(join(folder, "worldmap-task.json"), JSON.stringify(task));
    }
    let server = await startServer(project, environment, ["--codex-chat", "--tasks-dir", tasks]);
    after.push(() => server.stop());
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    after.unshift(() => browser.close());
    const openPage = async () => {
      const tab = await browser.newPage({ baseURL: server.url, viewport: { width: 1450, height: 900 } });
      tab.setDefaultTimeout(15_000);
      return tab;
    };
    let page = await openPage();
    const waitForState = async (path, predicate) => {
      const deadline = Date.now() + 16_000;
      let state;
      do {
        const response = await page.request.get(path);
        state = await response.json();
        if (response.ok() && predicate(state)) return state;
        await wait(75);
      } while (Date.now() < deadline);
      assert.fail(JSON.stringify({ path, state }));
    };
    await page.goto(server.url);
    await showTasks(page);
    const button = id => page.getByRole("button", { name: "원격 마무리 " + id, exact: true });
    await button("B").click();
    await page.locator("#chat-main-thread").waitFor();
    await page.locator("#chat-input").fill("B의 계획을 설명해 줘");
    await page.locator("#chat-input").press("Enter");
    await page.locator("#chat-working").waitFor({ state: "hidden" });
    const worktree = id => join(tasks, id, photoPlan().task.workspaces[0].path);
    for (const id of ["A", "B"]) {
      const route = "/api/task-preparation?" + new URLSearchParams({ task: id, id });
      const response = await page.request.get(route);
      assert.ok(response.ok(), await response.text());
      const { planVersion } = await response.json();
      const approved = await page.request.post(route, { headers: { Origin: server.url }, data: { planVersion } });
      assert.ok(approved.ok(), await approved.text());
      await waitForState(route, state => state.status === "ready");
      assert.ok((await stat(worktree(id))).isDirectory(), gitAt(repository, "worktree", "list", "--porcelain"));
    }
    const preserved = join(worktree("B"), "local-notes.txt");
    await writeFile(preserved, "B에만 남은 미커밋 변경\n");
    const bPlan = await readFile(join(tasks, "B", "worldmap-task.json"));
    const bThreadPath = join(tasks, "B", "worldmap-codex-" + createHash("sha256").update("B").digest("hex") + ".json");
    const bThread = await readFile(bThreadPath);

    const firstFile = join(photoRegion, "FirstMerge.swift");
    const secondFile = join(photoRegion, "FinalMerge.swift");
    await writeFile(join(worktree("A"), firstFile), "func firstRemoteMerge() -> Int { return 17 }\n");
    const first = commit(worktree("A"), "첫 번째 변경");
    await writeFile(join(worktree("A"), secondFile), "func finalRemoteMerge() -> Int { return 39 }\n");
    const second = commit(worktree("A"), "두 번째 변경");
    const states = async (mergedCount, needsReview = false) => atomicSave(prState, JSON.stringify(Object.fromEntries([first, second].map((sha, index) => {
      const number = index + 1;
      const merged = number <= mergedCount;
      return [number, { number, url: "https://github.com/worldmap-fixture/photos/pull/" + number, state: merged ? "MERGED" : "OPEN",
        mergedAt: merged ? "2026-12-05T00:00:00Z" : null, baseRefName: "main",
        headRefOid: sha, mergeCommit: merged ? { oid: sha } : null, reviewDecision: needsReview && index === 1 ? "REVIEW_REQUIRED" : "APPROVED" }];
    }))));
    await states(0);

    await button("A").click();
    await page.locator("#chat-main-thread").waitFor();
    const sent = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/api/chat") &&
      response.request().method() === "POST" && response.request().postDataJSON()?.text === "커밋하고 푸시해서 PR 열어 줘");
    const input = page.locator("#chat-input");
    await input.fill("커밋하고 푸시해서 PR 열어 줘");
    await input.press("Enter");
    const reply = await sent;
    assert.ok(reply.ok(), await reply.text());
    const request = reply.request().postDataJSON().completion;
    let check = "/api/task-completion?" + new URLSearchParams({ task: "A", id: "A", request });
    const merged = count => waitForState(check, state => state.merged === count);
    await merged(0);
    gitAt(worktree("A"), "push", "--quiet", bare, first + ":refs/heads/main");
    await states(1);
    await merged(1);
    assert.equal(await button("A").isVisible(), true);
    assert.equal(await button("B").isVisible(), true);
    assert.equal(await page.locator("#task-completion-summary").isVisible(), false);
    await access(worktree("A"));

    async function resume() {
      const selected = page.waitForResponse(response => new URL(response.url()).pathname === "/api/task-completion" &&
        response.request().method() === "POST" && response.request().postDataJSON()?.action === "resume");
      await button("A").click();
      const response = await selected;
      assert.ok((await response.json()).request);
      check = new URL(response.url()).pathname + new URL(response.url()).search;
    }

    if (restart) {
      await server.stop();
      gitAt(worktree("A"), "push", "--quiet", bare, second + ":refs/heads/main");
      await states(2);
      const reads = await readFile(join(root, "pull-reads.jsonl"), "utf8");
      await writeFile(receiptGate, "");
      server = await startServer(project, environment, ["--codex-chat", "--tasks-dir", tasks]);
      await page.goto(server.url);
      await showTasks(page);
      await button("A").waitFor();
      assert.equal(await readFile(join(root, "pull-reads.jsonl"), "utf8"), reads);
      await resume();
      await waitForState(check, state => state.error?.includes("검증용 완료 기록 저장 실패"));
      await access(join(tasks, "A", "worldmap-task.json"));
      assert.equal(await button("A").isVisible(), true);
      await page.close();
      await server.stop();
      await rm(receiptGate);
      server = await startServer(project, environment, ["--codex-chat", "--tasks-dir", tasks]);
      page = await openPage();
      await page.goto(server.url);
      await showTasks(page);
      await resume();
    } else {
      await page.reload();
      await showTasks(page);
      await button("A").click();
      gitAt(worktree("A"), "push", "--quiet", bare, second + ":refs/heads/main");
      await states(2, true);
      await waitForState(check, state => state.error?.includes("리뷰 승인"));
      assert.equal(await button("A").isVisible(), true);
      assert.equal(await page.locator("#task-completion-summary").isVisible(), false);

      await page.locator("#chat-main-thread").waitFor();
      const review = "원격 마무리 대기 중 A 계획 검토";
      const reviewing = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/api/chat") &&
        response.request().method() === "POST" && response.request().postDataJSON()?.text === review);
      await page.locator("#chat-input").fill(review);
      await page.locator("#chat-input").press("Enter");
      assert.ok((await reviewing).ok());
      await page.locator("#chat-working").waitFor();
      const reads = (await readFile(join(root, "pull-reads.jsonl"), "utf8")).trim().split("\n").length;
      await writeFile(clock, "");
      await states(2);
      await wait(11_000);
      assert.equal((await readFile(join(root, "pull-reads.jsonl"), "utf8")).trim().split("\n").length, reads);
      await access(worktree("A"));

      const ignored = "local-notes-ignored.txt";
      const exclude = gitAt(repository, "rev-parse", "--path-format=absolute", "--git-path", "info/exclude");
      await writeFile(exclude, (await readFile(exclude, "utf8")) + "\n/" + ignored + "\n");
      await writeFile(join(worktree("A"), ignored), "보존할 A 메모\n");
      await writeFile(join(root, "release-review"), "");
      await page.getByText("A 계획을 검토했습니다.", { exact: true }).waitFor();
      await waitForState(check, state => state.error?.includes("Git에서 제외한 파일"));
      assert.equal(await readFile(join(worktree("A"), ignored), "utf8"), "보존할 A 메모\n");
      assert.equal(await button("A").isVisible(), true);
      await rm(join(worktree("A"), ignored));
    }
    const completeState = await waitForState(check, state => state.status === "completed");
    assert.equal(completeState.status, "completed", JSON.stringify({
      completeState, group: await (await page.request.get("/api/group")).json(),
      git: gitAt(repository, "worktree", "list", "--porcelain"),
    }));
    const summary = page.locator("#task-completion-summary");
    await summary.getByRole("heading", { name: "완료한 작업: 원격 마무리 A" }).waitFor({ timeout: 23_000 });
    await button("A").waitFor({ state: "hidden" });
    await button("B").waitFor();
    await assert.rejects(access(worktree("A")), { code: "ENOENT" });
    assert.equal(await readFile(preserved, "utf8"), "B에만 남은 미커밋 변경\n");
    assert.deepEqual(await readFile(join(tasks, "B", "worldmap-task.json")), bPlan);
    assert.deepEqual(await readFile(bThreadPath), bThread);
    await page.getByRole("tab", { name: "파일 탐색기" }).click();
    await page.locator("#directory-list > li > details > summary").click();
    const search = page.getByRole("searchbox", { name: "기능 검색" });
    const filename = "FinalMerge.swift";
    const searchResponse = await page.request.get("/api/search?repository=photo-repo&q=" + encodeURIComponent(filename));
    const found = await searchResponse.json();
    const result = found.matches.find(item => item.path === secondFile);
    assert.ok(result, JSON.stringify(found));
    await search.fill(filename);
    await search.press("Enter");
    const match = page.getByRole("list", { name: "기능 검색 결과" }).getByRole("button", { name: /FinalMerge.swift/ });
    await match.first().click();
    await page.locator("#world-map").getByRole("button", { name: filename, exact: true }).click();
    await page.getByRole("dialog", { name: "코드 원문" }).getByText("return 39", { exact: false }).waitFor();
    assert.equal(await readFile(join(repository, secondFile), "utf8"), gitAt(repository, "show", second + ":" + secondFile) + "\n");
    assert.equal((await protocol()).filter(({ method, text }) => method === "turn/start" && text === "커밋하고 푸시해서 PR 열어 줘").length, 1);
    if (!restart) {
      const teammate = join(root, "teammate");
      gitAt(root, "clone", "--quiet", "--branch", "main", bare, teammate);
      const unrelated = join(photoRegion, "Teammate.swift");
      const collision = "local-map-only.txt";
      const exclude = gitAt(repository, "rev-parse", "--path-format=absolute", "--git-path", "info/exclude");
      await writeFile(exclude, (await readFile(exclude, "utf8")) + "\n/" + collision + "\n");
      await writeFile(join(repository, collision), "보존할 지도 폴더 파일\n");
      await writeFile(join(teammate, unrelated), "enum Teammate { static let version = 67 }\n");
      await writeFile(join(teammate, collision), "팀원이 새로 추적한 파일\n");
      commit(teammate, "다른 팀원의 작업");
      gitAt(teammate, "push", "--quiet", "origin", "main");
      const query = "/api/search?repository=photo-repo&q=Teammate.swift";
      assert.equal((await (await page.request.get(query)).json()).matches.some(({ path }) => path === unrelated), false);
      await writeFile(remoteTick, "");
      await waitForState("/api/group", state => JSON.stringify(state).includes("같은 경로의 로컬 파일"));
      assert.equal(await readFile(join(repository, collision), "utf8"), "보존할 지도 폴더 파일\n");
      await rm(join(repository, collision));
      await waitForState(query, state => state.matches.some(({ path }) => path === unrelated));
      assert.equal(await button("A").count(), 0);
      assert.equal(await readFile(preserved, "utf8"), "B에만 남은 미커밋 변경\n");
    }
  });
}

test("지도에서 이웃 라벨이 노드 위에 겹쳐도 마우스로 대상 원문을 연다", { timeout: 30_000 }, async t => {
  const { root, project, after } = await makeWorkspace(t);
  const repository = join(root, "map");
  await mkdir(repository);
  execFileSync("git", ["-C", repository, "init", "--quiet"], { env: gitEnvironment });
  await writeFile(join(repository, "map.ts"), [
    "export function root() { alpha(); beta(); }",
    "export function alpha() { return 10; }",
    "export function beta() { return 20; }",
  ].join("\n"));
  const server = await startServer(project);
  after.push(() => server.stop());
  addRepository(server.url, repository);
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ baseURL: server.url, viewport: { width: 1440, height: 960 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(8_000);
  await page.goto(server.url);
  const map = page.locator("#world-map");
  await map.getByRole("button", { name: "map.ts", exact: true }).waitFor();
  const search = page.getByRole("searchbox", { name: "기능 검색" });
  const list = page.getByRole("list", { name: "기능 검색 결과" });
  const dialog = page.getByRole("dialog", { name: "코드 원문" });
  const code = dialog.locator("#node-source-code");
  await page.locator("[data-search-repository]").filter({ hasText: /^map$/ }).click();
  await search.fill("root");
  async function openRoot() {
    await search.fill("root");
    await search.press("Enter");
    await list.getByRole("button").filter({ hasText: "map.ts:1" }).click();
    await code.getByText(/function root/).waitFor();
    await dialog.getByRole("button", { name: "코드 창 닫기" }).click();
  }
  await openRoot();
  const beta = map.getByRole("button", { name: "beta", exact: true });
  const alpha = map.getByRole("button", { name: "alpha", exact: true });
  const betaLabel = beta.locator(".map-label");
  await betaLabel.evaluate(label => {
    label.parentElement.style.zIndex = "2";
    label.style.transform = "translateX(40px)";
  });
  await betaLabel.click();
  await code.getByText(/function beta/).waitFor();
  await dialog.getByRole("button", { name: "코드 창 닫기" }).click();
  await search.fill("beta");
  await search.press("Enter");
  await list.getByRole("button").filter({ hasText: "map.ts:3" }).waitFor();
  await openRoot();
  const dot = await alpha.boundingBox();
  assert.ok(dot);
  const position = { x: dot.x + dot.width / 2, y: dot.y + dot.height / 2 };
  const hit = await betaLabel.evaluate((label, { x, y }) => {
    label.parentElement.style.zIndex = "2";
    const bounds = label.getBoundingClientRect();
    label.style.transform = "translate(" + (x - bounds.left - bounds.width / 2) + "px, " + (y - bounds.top - bounds.height / 2) + "px)";
    return document.elementFromPoint(x, y)?.closest("button")?.textContent;
  }, position);
  assert.equal(hit, "beta");
  await page.mouse.click(position.x, position.y);
  await dialog.waitFor();
  const location = await dialog.locator("#node-source-location").textContent();
  assert.match(location, /map\.ts:2/);
});


test("범위 검증: TSX 파일과 직접 호출 탐색, 원문, 같은 탭 갱신", { timeout: 40_000 }, async t => {
  const { root, project, after } = await makeWorkspace(t);
  const repository = join(root, "frontend");
  const runtime = "runtime.ts";
  const entry = "main.tsx";
  const config = join(project, ".worldmap");
  const sample = method => [
    'import { initializeRuntime, alternateRuntime } from "./runtime";',
    "export function boot() {",
    "  const { title } = " + method + "();",
    "  return <main>{title}</main>;",
    "}",
  ].join("\n");
  await Promise.all([mkdir(repository), mkdir(config)]);
  execFileSync("git", ["-C", repository, "init", "--quiet"], { env: gitEnvironment });
  await Promise.all([
    writeFile(join(config, "repository.json"), JSON.stringify({ id: "frontend", path: repository })),
    writeFile(join(repository, entry), sample("initializeRuntime")),
    writeFile(join(repository, runtime), [
      'export function initializeRuntime() { return { title: "Initial" }; }',
      'export function alternateRuntime() { return { title: "Updated" }; }',
    ].join("\n")),
  ]);
  const server = await startServer(project);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ baseURL: server.url, viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(10_000);
  let navigations = 0;
  page.on("framenavigated", frame => { if (frame === page.mainFrame()) navigations++; });
  await page.goto(server.url);
  await page.locator("[data-search-repository]").filter({ hasText: /^frontend$/ }).click();
  const dialog = page.getByRole("dialog", { name: "코드 원문" });
  const code = dialog.locator("#node-source-code");
  const files = page.locator("#directory-list");
  await files.getByRole("button", { name: entry, exact: true }).click();
  await page.locator("#world-map").getByRole("button", { name: entry, exact: true }).click();
  await code.getByText(/return <main>/).waitFor();
  await dialog.getByRole("button", { name: "코드 창 닫기" }).click();
  const search = page.getByRole("searchbox", { name: "기능 검색" });
  const results = page.getByRole("list", { name: "기능 검색 결과" });
  await search.fill("initializeRuntime");
  await search.press("Enter");
  await results.getByRole("button").filter({ hasText: "runtime.ts:1" }).click();
  await code.getByText(/function initializeRuntime/).waitFor();
  const relationMatches = async desired => {
    const response = await page.request.get("/api/group");
    const [{ graph }] = (await response.json()).repositories;
    if (!graph?.nodes.some(node => node.kind === "file" && node.path === entry)) return false;
    const caller = graph.nodes.find(node => node.label === "boot");
    const target = graph.nodes.find(node => node.path === runtime && node.label === desired);
    return graph.relations.some(link => link.kind === "calls" && link.from === caller?.id && link.to === target?.id);
  };
  assert.ok(await relationMatches("initializeRuntime"));
  await writeFile(join(repository, entry), sample("alternateRuntime"));
  const deadline = performance.now() + 8_000;
  while (!(await relationMatches("alternateRuntime")) && performance.now() < deadline) await wait(80);
  assert.ok(await relationMatches("alternateRuntime"));
  assert.equal(await relationMatches("initializeRuntime"), false);
  assert.equal(navigations, 1);
  t.diagnostic("Chrome " + browser.version() + ". TSX 원문과 TS 검색 결과를 열고 호출 대상의 갱신을 확인했습니다.");
});
