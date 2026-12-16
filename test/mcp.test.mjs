import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromium } from "playwright-core";

const command = fileURLToPath(new URL("../scripts/world-map.mjs", import.meta.url));
const serverEntry = fileURLToPath(new URL("../dist/server.js", import.meta.url));
const driver = fileURLToPath(new URL("./support/finish-pr-github.mjs", import.meta.url));
const repositoryName = "worldmap-fixture/photos";
const git = (folder, ...args) => execFileSync("git", ["-C", folder, ...args], { encoding: "utf8" }).trim();
const exists = path => access(path).then(() => true, () => false);
const json = (file, value) => writeFile(file, JSON.stringify(value));
const uuid = () => randomUUID();

async function until(read, match, description, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  let result;
  do {
    result = await read();
    if (match(result)) return result;
    await pause(85);
  } while (Date.now() < deadline);
  assert.fail(description + " " + JSON.stringify(result));
}

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "worldmap-mcp-")));
  const project = join(root, "map");
  const config = join(project, ".worldmap");
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  const bin = join(root, "bin");
  const pulls = join(root, "pulls.json");
  const calls = join(root, "calls");
  await Promise.all([mkdir(config, { recursive: true }), mkdir(repo), mkdir(bin), json(pulls, {}), writeFile(calls, "")]);
  git(repo, "init", "-qb", "main");
  git(repo, "config", "user.name", "World Map MCP Test");
  git(repo, "config", "user.email", "fixture@example.invalid");
  git(repo, "config", "core.hooksPath", "/dev/null");
  await writeFile(join(repo, "main.ts"), "export function before() { return mapFixture(); }\nfunction mapFixture() { return 'fixture'; }\n");
  git(repo, "add", ".");
  git(repo, "-c", "commit.gpgsign=false", "commit", "-qm", "Initial");
  const base = git(repo, "rev-parse", "HEAD");
  git(root, "clone", "--bare", "--quiet", repo, remote);
  const remoteUrl = "https://github.com/" + repositoryName + ".git";
  git(repo, "remote", "add", "origin", remoteUrl);
  git(repo, "config", "url." + remote + ".insteadOf", remoteUrl);
  await json(join(config, "repository.json"), { id: "photos", path: repo, remote: { repository: repositoryName, branch: "main" } });
  await writeFile(join(bin, "gh"), '#!/bin/sh\nexec "$TEST_NODE" "$TEST_DRIVER" "$@"\n', { mode: 0o700 });
  const env = { ...process.env, PATH: bin + delimiter + process.env.PATH, TEST_NODE: process.execPath,
    TEST_DRIVER: driver, TEST_PULLS: pulls, TEST_CALLS: calls, TEST_REMOTE: remote };
  let server;
  let exit;
  async function start() {
    server = spawn(process.execPath, [serverEntry], { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] });
    exit = once(server, "exit");
    let errors = "";
    server.stderr.on("data", data => { errors += data; });
    const lines = createInterface({ input: server.stdout });
    return Promise.race([
      once(lines, "line", { signal: AbortSignal.timeout(10_000) }).then(([line]) => {
        const url = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
        assert.ok(url, line);
        return url;
      }),
      exit.then(() => assert.fail(errors)),
    ]);
  }
  async function stop() {
    if (server?.exitCode === null && server.signalCode === null) {
      server.kill("SIGTERM");
      await exit;
    }
  }
  t.after(async () => { await stop(); await rm(root, { recursive: true, force: true }); });
  const url = await start();
  return { project, repo, remote, base, pulls, calls, url, start, stop };
}

const draft = base => ({
  task: { schemaVersion: 2, id: "mcp-photo", title: "MCP 사진 계획", delivery: "separate",
    workspaces: [{ id: "photos", repositoryId: "photos", path: "photos" }],
    implementation: [{ workspace: "photos", baseCommit: base }],
    phases: [{ id: "phase-1", title: "1단계 문서 검토", file: "worldmap-plan-first.json" },
      { id: "phase-2", title: "2단계 사진 응답", file: "worldmap-plan-second.json" }],
    review: { change: "사진 응답 변경", approach: { technology: "TypeScript", method: "MCP", reason: "통합 검증" },
      examples: ["2단계 사진 응답"], acceptance: ["승인한 단계 worktree만 준비"] } },
  phases: [{ id: "phase-1", summary: "별도 검토", changes: [] },
    { id: "phase-2", summary: "사진 응답 준비", changes: [
      { id: "photo", reason: "사진 응답 확인", pullRequests: [{ repository: repositoryName, number: 43 }] },
    ] }],
});

test("공통 STDIO MCP가 연결한 탭의 2단계 승인으로만 준비하고 같은 탭에 마무리 결과를 표시한다",
  { timeout: 90_000 }, async t => {
    const f = await fixture(t);
    const client = new Client({ name: "world-map-mcp-integration", version: "1" });
    const transport = new StdioClientTransport({ command: process.execPath, args: [command, "mcp", "--project", f.project], stderr: "pipe" });
    await client.connect(transport);
    t.after(() => client.close());
    const actual = (await client.listTools()).tools.map(tool => tool.name);
    assert.deepEqual(actual, ["open_world_map", "read_selected_task", "read_selected_pr", "create_task_plan",
      "show_code_flow", "prepare_task", "finish_pr", "get_operation_status"]);
    const call = (name, args) => client.callTool({ name, arguments: args });
    const ok = async (name, args) => {
      const reply = await call(name, args);
      assert.notEqual(reply.isError, true, JSON.stringify(reply));
      assert.deepEqual(JSON.parse(reply.content[0].text), reply.structuredContent);
      return reply.structuredContent;
    };
    const browser = await chromium.launch({ channel: "chrome" });
    t.after(() => browser.close());
    const context = await browser.newContext();
    const a = await context.newPage();
    const b = await context.newPage();
    const open = { requestId: uuid() };
    const launch = await ok("open_world_map", open);
    assert.equal(launch.status, "awaiting_tab");
    await a.goto(launch.url);
    await b.goto(f.url);
    const bound = await until(() => ok("open_world_map", open), value => value.status === "connected", "World Map 탭 연결");
    assert.equal(bound.connectionId, launch.connectionId);
    await a.waitForURL("**/#wmView=" + bound.viewId);
    await b.waitForURL("**/#wmView=*");
    const viewB = new URLSearchParams(new URL(b.url()).hash.slice(1)).get("wmView");
    assert.notEqual(viewB, bound.viewId);
    assert.equal(await b.getByRole("button", { name: "실행 승인" }).count(), 0);
    const reuse = { requestId: uuid(), reuseViewId: viewB };
    const reuseLaunch = await ok("open_world_map", reuse);
    const competing = await ok("open_world_map", { requestId: uuid(), reuseViewId: viewB });
    let documentNavigations = 0;
    b.on("request", request => { if (request.isNavigationRequest()) documentNavigations++; });
    await b.goto(reuseLaunch.url);
    const second = await until(() => ok("open_world_map", reuse), value => value.status === "connected", "두 번째 World Map 탭 재사용");
    assert.equal(second.viewId, viewB);
    await b.waitForURL("**/#wmView=" + viewB);
    assert.equal(documentNavigations, 0);
    const [competingClaim] = await Promise.all([
      b.waitForResponse(response => response.url().endsWith("/api/mcp/view") &&
        response.request().postDataJSON()?.action === "claim"),
      b.goto(competing.url),
    ]);
    assert.equal(competingClaim.status(), 409);
    const denied = await call("open_world_map", { requestId: uuid(), reuseViewId: viewB });
    assert.equal(denied.isError, true);
    const baseCall = { connectionId: bound.connectionId };
    const blank = await ok("read_selected_task", baseCall);
    assert.equal(blank.selected, null);
    const created = await ok("create_task_plan", { ...baseCall, selectionRevision: blank.selectionRevision, ...draft(f.base) });
    assert.equal(created.created, true);
    const taskFile = created.phaseFiles.find(phase => phase.phaseId === "phase-2").path;
    await a.getByRole("tab", { name: "진행 중 작업" }).click();
    const taskFolder = a.locator("details.task-folder").filter({ hasText: "MCP 사진 계획" });
    const phaseRow = taskFolder.getByRole("button", { name: "2단계 사진 응답", exact: true });
    await taskFolder.waitFor();
    if (!await phaseRow.isVisible()) await taskFolder.locator(":scope > summary").click();
    await phaseRow.click();
    let selected = await until(() => ok("read_selected_task", baseCall), value => value.selected?.phaseId === "phase-2", "2단계 선택");
    await a.reload();
    await a.getByRole("heading", { name: "2단계 사진 응답", exact: true }).waitFor();
    const reachable = await ok("read_selected_task", baseCall);
    assert.equal(reachable.selectionRevision, selected.selectionRevision);
    assert.deepEqual(reachable.selected.linkedPulls, [{ repository: repositoryName, number: 43 }]);

    const statuses = operationId => ok("get_operation_status", { ...baseCall, operationId });
    const prepare = data => ok("prepare_task", {
      ...baseCall, requestId: uuid(), selectionRevision: data.selectionRevision, taskId: "mcp-photo",
      phaseId: "phase-2", planVersion: data.selected.planVersion,
    });

    const start = { repository: "photos", path: "main.ts", symbol: "before", line: 1 };
    const end = { repository: "photos", path: "main.ts", symbol: "mapFixture", line: 2 };
    const flowTitle = "사진 합성 코드 흐름";
    const published = await until(() => ok("read_selected_task", baseCall), value => value.repositories[0]?.publication, "지도 공개본");
    const flow = await ok("show_code_flow", { ...baseCall, requestId: uuid(), selectionRevision: published.selectionRevision,
      publications: { photos: published.repositories[0].publication },
      flow: { title: flowTitle, start, end, segments: [{ kind: "call", from: start, to: end }] } });
    const shown = await until(() => statuses(flow.operationId), op => op.status === "succeeded", "코드 흐름 표시");
    assert.equal(shown.result.connections, 1);
    await a.getByText(flowTitle, { exact: true }).waitFor();
    assert.equal(await b.getByText(flowTitle, { exact: true }).count(), 0);
    await a.reload();
    await a.getByText(flowTitle, { exact: true }).waitFor();
    assert.equal((await ok("read_selected_task", baseCall)).selected.phaseId, "phase-2");

    const stale = await prepare(selected);
    const content = JSON.parse(await readFile(taskFile, "utf8"));
    await json(taskFile, { ...content, summary: "사진 응답 최신 계획" });
    await a.getByRole("button", { name: "실행 승인" }).click();
    const rejected = await until(() => statuses(stale.operationId), op => op.status === "failed", "변경된 계획 차단");
    assert.match(rejected.error, /계획/);
    assert.equal(git(f.repo, "worktree", "list", "--porcelain").split("\n").filter(line => line.startsWith("worktree ")).length, 1);
    selected = await until(() => ok("read_selected_task", baseCall), value =>
      value.selected?.phase?.summary === "사진 응답 최신 계획", "최신 계획 읽기");
    await a.getByText(flowTitle, { exact: true }).waitFor();
    assert.equal(await a.getByRole("heading", { name: "2단계 사진 응답", exact: true }).isVisible(), false);
    await a.getByRole("region", { name: "World Map MCP 실행" }).getByRole("button", { name: "닫기", exact: true }).click();
    const confirmRender = Promise.withResolvers();
    const renderPending = Promise.withResolvers();
    const viewRoute = "**/api/mcp/view";
    await a.route(viewRoute, async route => {
      if (route.request().postDataJSON()?.action === "rendered") {
        renderPending.resolve();
        await confirmRender.promise;
      }
      await route.continue();
    });
    const secondFlowTitle = "사진 합성 코드 흐름 다시 보기";
    try {
      await ok("show_code_flow", { ...baseCall, requestId: uuid(), selectionRevision: selected.selectionRevision,
        publications: { photos: selected.repositories[0].publication },
        flow: { title: secondFlowTitle, start, end, segments: [{ kind: "call", from: start, to: end }] } });
      await a.getByText(secondFlowTitle, { exact: true }).waitFor();
      await renderPending.promise;
      const dismissing = a.waitForResponse(response => response.url().endsWith("/api/mcp/view") &&
        response.request().postDataJSON()?.action === "dismiss_flow");
      await a.locator("#clear-map-focus").click({ timeout: 7000 });
      confirmRender.resolve();
      assert.equal((await dismissing).ok(), true);
    } finally { confirmRender.resolve(); }
    await a.unroute(viewRoute);
    await a.reload();
    await a.getByRole("heading", { name: "2단계 사진 응답", exact: true }).waitFor();
    assert.equal(await a.getByText(secondFlowTitle, { exact: true }).count(), 0);
    const prepared = await prepare(selected);
    await a.getByRole("button", { name: "실행 승인" }).click();
    const ready = await until(() => statuses(prepared.operationId), op => op.status === "succeeded", "2단계 worktree 준비");
    assert.equal(ready.result.worktrees.length, 1);
    assert.equal(ready.result.worktrees[0].phaseId, "phase-2");
    const worktree = ready.result.worktrees[0].path;
    assert.equal(await exists(worktree), true);
    assert.equal(git(f.repo, "worktree", "list", "--porcelain").split("\n").filter(line => line.startsWith("worktree ")).length, 2);
    await a.getByText("전용 worktree를 준비했습니다.", { exact: true }).waitFor();
    assert.equal(await b.getByText("전용 worktree를 준비했습니다.", { exact: true }).count(), 0);

    await writeFile(join(worktree, "photo.ts"), "export function afterApproval() { return 'merged'; }\n");
    git(worktree, "add", ".");
    git(worktree, "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "Phase 2");
    const head = git(worktree, "rev-parse", "HEAD");
    git(worktree, "push", "-q", f.remote, "HEAD:refs/heads/fixture-43");
    await json(f.pulls, { 43: { head } });
    const query = new URLSearchParams({ task: created.key, revision: String((await fetch(f.url + "/api/tasks").then(r => r.json())).revision) });
    const whole = await fetch(f.url + "/api/task?" + query).then(r => r.json());
    await json(join(created.taskFolder, "worldmap-pr-review.json"), {
      schemaVersion: 3, planVersion: whole.planVersion, issues: [],
      reviews: [{ repository: repositoryName, number: 43, head, base: f.base, baseRef: "main", status: "pass" }],
    });
    const pr = { repository: repositoryName, number: 43 };
    const target = await until(() => ok("read_selected_pr", { ...baseCall, pr }),
      value => value.selected?.finishTarget?.pr?.head === head, "통과한 PR과 계획 확인");
    const finish = { ...baseCall, requestId: uuid(), selectionRevision: target.selectionRevision,
      ...target.selected.finishTarget, mergeMethod: "squash" };
    const priorHead = await ok("finish_pr", { ...finish, requestId: uuid() });
    await json(f.pulls, { 43: { head: f.base } });
    await a.getByRole("button", { name: "실행 승인" }).click();
    const outdated = await until(() => statuses(priorHead.operationId), op => op.status === "failed", "변경된 PR 커밋 차단");
    assert.match(outdated.error, /PR|검토/);
    assert.equal(git(f.remote, "rev-parse", "main"), f.base);
    await json(f.pulls, { 43: { head, postMergeViewFailures: 2 } });
    const finishing = await ok("finish_pr", finish);
    assert.equal((await ok("finish_pr", finish)).operationId, finishing.operationId);
    assert.equal(git(f.remote, "rev-parse", "main"), f.base);
    await a.getByRole("button", { name: "실행 승인" }).click();
    const delayed = await until(() => statuses(finishing.operationId), op => op.status === "failed" || op.result?.status === "merge_pending", "병합 직후 조회 일시 실패");
    assert.equal(delayed.status, "running");
    const done = await until(() => statuses(finishing.operationId), op => ["succeeded", "failed"].includes(op.status), "PR 마무리", 25_000);
    assert.equal(done.status, "succeeded", JSON.stringify(done));
    assert.equal(done.result.mergeCommit, head);
    assert.equal(done.result.phaseCompleted, true);
    assert.equal(await exists(worktree), false);
    assert.equal(git(f.remote, "rev-parse", "main"), head);
    await a.getByText("지도에 반영하고 이 단계의 작업 공간을 정리했습니다.", { exact: true }).waitFor();
    assert.equal(await b.getByText("지도에 반영하고 이 단계의 작업 공간을 정리했습니다.", { exact: true }).count(), 0);
    const merged = (await readFile(f.calls, "utf8")).split("\n").filter(line => line.includes('"merge"'));
    assert.equal(merged.length, 1);
  });
