import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromium } from "playwright-core";
import { remoteRepositoryUrl } from "../dist/mcp-repository.js";
import { readyServer } from "../dist/mcp-launcher.js";
import { closeLocalTask } from "../dist/local-task-closure.js";
import { phaseIntegration } from "../dist/pr-integration.js";
import { finishKey, prepareFinishFolder, withFinishLock, writeFinishFile } from "../dist/finish-record.js";
import { openTaskCatalog } from "../dist/tasks.js";
import { verifyWorktree } from "../dist/registered-repositories.js";
import { workspacePreparation } from "../dist/workspace-preparation.js";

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

async function fixture(t, tracePreparation = false, repository = repositoryName) {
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
  const remoteUrl = "https://github.com/" + repository + ".git";
  git(repo, "remote", "add", "origin", remoteUrl);
  git(repo, "config", "url." + remote + ".insteadOf", remoteUrl);
  await json(join(config, "repository.json"), { id: "photos", path: repo, remote: { repository, branch: "main" } });
  await writeFile(join(bin, "gh"), '#!/bin/sh\nexec "$TEST_NODE" "$TEST_DRIVER" "$@"\n', { mode: 0o700 });
  const env = { ...process.env, PATH: bin + delimiter + process.env.PATH, TEST_NODE: process.execPath,
    TEST_DRIVER: driver, TEST_PULLS: pulls, TEST_CALLS: calls, TEST_REMOTE: remote, TEST_REPOSITORY: repository };
  const preparationTrace = join(root, "preparation-fetches");
  if (tracePreparation) {
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    await mkdir(join(root, "tools"));
    await symlink(realGit, join(root, "tools", "git"));
    await writeFile(preparationTrace, "");
    await writeFile(join(bin, "git"), '#!/bin/sh\nroot="$(dirname "$0")/.."\n' +
      'for arg do\n  case "$arg" in *:refs/world-map/preparation/*)\n' +
      '    printf "%s\\n" "$arg" >> "$root/preparation-fetches"\n' +
      '    if test -e "$root/preparation-hold"; then\n      : > "$root/preparation-entered"\n' +
      '      while test -e "$root/preparation-hold"; do sleep .03; done\n    fi;;\n  esac\ndone\n' +
      'exec "$root/tools/git" "$@"\n', { mode: 0o700 });
  }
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
  async function stop(signal = "SIGTERM") {
    if (server?.exitCode === null && server.signalCode === null) {
      server.kill(signal);
      await exit;
    }
  }
  t.after(async () => { await stop(); await rm(root, { recursive: true, force: true }); });
  const url = await start();
  return { config, project, repo, remote, base, pulls, calls, preparationTrace, url, start, stop, env };
}

const draft = (base, repository = repositoryName) => ({
  task: { schemaVersion: 2, id: "mcp-photo", title: "MCP 사진 계획", delivery: "separate",
    workspaces: [{ id: "photos", repositoryId: "photos", path: "photos" }],
    implementation: [{ workspace: "photos", baseCommit: base }],
    phases: [{ id: "phase-1", title: "1단계 문서 검토", file: "worldmap-plan-first.json" },
      { id: "phase-2", title: "2단계 사진 응답", file: "worldmap-plan-second.json" }],
    review: { change: "사진 응답 변경", approach: { technology: "TypeScript", method: "MCP", reason: "통합 검증" },
      examples: ["2단계 사진 응답"], acceptance: ["승인한 단계 worktree만 준비"] } },
  phases: [{ id: "phase-1", summary: "별도 검토", changes: [] },
    { id: "phase-2", summary: "사진 응답 준비", changes: [
      { id: "photo", reason: "사진 응답 확인", pullRequests: [{ repository, number: 43 }] },
      { id: "caption", reason: "사진 설명 확인", pullRequests: [{ repository, number: 43 }] },
    ] }],
});

test("Codex 등록과 이름 및 선택 조회에서 버전 3의 모든 완료 기준을 유지한다", { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  const client = new Client({ name: "world-map-mcp-integration", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [command, "mcp", "--project", f.project] }));
  t.after(() => client.close());
  const tool = (await client.listTools()).tools.find(item => item.name === "create_task_plan");
  assert.match(tool.description, /등록을 요청한 경우에만/);
  assert.deepEqual(tool.inputSchema.properties.task.properties.schemaVersion.enum, [2, 3]);
  const call = async (name, args) => (await client.callTool({ name, arguments: args })).structuredContent;
  const open = { requestId: uuid() };
  const launch = await call("open_world_map", open);
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(launch.url);
  await until(() => call("open_world_map", open), result => result.status === "connected", "탭 연결");
  const connection = { connectionId: launch.connectionId };
  const read = () => call("read_selected_task", connection);
  const { task, phases } = draft(f.base);
  task.schemaVersion = 3;
  const acceptance = ["사진 선택", "전송", "응답 확인", "앨범 표시", "재전송 확인"];
  task.review = { problem: "사진 전송이 끝났는지 알기 어렵습니다.", change: "앨범에서 결과를 확인합니다.",
    insight: "응답을 받은 뒤에도 앨범에 표시되는지 확인합니다.", acceptance };
  phases[0].changes = [{ id: "upload", reason: "업로드가 끝나면 응답을 표시합니다." }];
  phases[1].changes = [{ id: "album", reason: "앨범에 사진을 표시합니다." }];
  for (const phase of phases) {
    phase.insight = "사진이 중복 표시되지 않아야 합니다.";
    phase.acceptance = acceptance.slice(0, 4);
  }
  const register = (selectionRevision, data) => call("create_task_plan", { ...connection, selectionRevision, ...data });
  const { selectionRevision } = await read();
  const invalid = await register(selectionRevision, { task, phases: [{ ...phases[0], insight: " " }, phases[1]] });
  assert.match(invalid.error, /개발자 관점/);
  assert.equal((await call("read_task", { ...connection, taskId: task.id })).status, "not_found");
  const created = await register(selectionRevision, { task, phases });
  assert.equal(created.created, true);
  const full = await call("read_task", { ...connection, title: task.title });
  await page.getByRole("tab", { name: "진행 중 작업" }).click();
  const folder = page.locator("details.task-folder").filter({ hasText: task.title });
  const summary = folder.locator(":scope > summary");
  await summary.waitFor();
  if (await summary.getAttribute("aria-current") !== "true") await summary.click();
  const selected = await until(read, result => result.selected?.task?.id === task.id, "등록한 작업 선택");
  assert.equal(full.schemaVersion, 3);
  assert.equal(selected.selected.schemaVersion, 3);
  assert.equal(selected.selected.planVersion, full.planVersion);
  assert.deepEqual(selected.selected.review, task.review);
  assert.deepEqual(full.phases.map(p => p.acceptance), phases.map(p => p.acceptance));
  assert.deepEqual(selected.selected.phases.map(p => p.insight), phases.map(p => p.insight));
  assert.equal((await register(selected.selectionRevision, { task, phases })).created, false);
  const toggle = page.getByRole("button", { name: "나머지 기준 2개 보기" });
  await toggle.click();
  assert.deepEqual(await read(), selected);
  await page.getByRole("button", { name: task.phases[0].title }).click();
  const stage = await until(read, result => result.selected?.phaseId === phases[0].id, "세부 계획 선택");
  assert.deepEqual(stage.selected.phase.acceptance, phases[0].acceptance);
  assert.equal(stage.selected.planVersion, full.phases[0].planVersion);
  assert.deepEqual(JSON.parse(await readFile(join(created.taskFolder, "worldmap-task.json"))), task);
  assert.deepEqual(JSON.parse(await readFile(created.phaseFiles[0].path)), phases[0]);
  const outdated = await register(selectionRevision, { task: { ...task, id: "stale" }, phases });
  assert.match(outdated.error, /선택/);
  assert.equal((await call("read_task", { ...connection, taskId: "stale" })).status, "not_found");
});

test("공통 단계의 저장소 위치를 연결한 탭에 복원하고 승인 대상과 분리한다", { timeout: 90_000 }, async t => {
  const f = await fixture(t);
  await f.stop();
  const server = join(f.project, "media-server");
  await mkdir(server);
  git(server, "init", "-qb", "main");
  await writeFile(join(server, "photo.ts"), "export function publish() {}\n");
  await json(join(f.config, "repository.json"), { repositories: [
    { id: "photos", path: f.repo }, { id: "server", path: server },
  ] });
  const { task, phases } = draft(f.base);
  task.delivery = "shared";
  task.workspaces.push({ id: "server", repositoryId: "server", path: "server" });
  phases[0].workspaces = ["photos"];
  const folder = join(f.config, "tasks", "previous");
  await mkdir(folder, { recursive: true });
  await json(join(folder, "worldmap-task.json"), task);
  for (const [index, phase] of phases.entries()) await json(join(folder, task.phases[index].file), phase);
  await f.start();
  const client = new Client({ name: "world-map-mcp-integration", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [command, "mcp", "--project", f.project] }));
  t.after(() => client.close());
  const call = async (name, args) => (await client.callTool({ name, arguments: args })).structuredContent;
  const open = { requestId: uuid() };
  const launch = await call("open_world_map", open);
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(launch.url);
  await until(() => call("open_world_map", open), result => result.status === "connected", "탭 연결");
  const read = () => call("read_selected_task", { connectionId: launch.connectionId });
  await page.getByRole("tab", { name: "진행 중 작업" }).click();
  const rows = page.locator("#task-list .task-folder");
  const mixed = rows.getByRole("button", { name: task.phases[1].title, exact: true, includeHidden: true });
  const versions = [];
  for (const [index, location] of ["photos", "server"].entries()) {
    await rows.nth(index).locator("summary").click();
    await mixed.nth(index).press("Enter");
    const result = await until(read, result => result?.selected?.repositoryId === location, "저장소 위치 선택");
    assert.equal(result.selected.phaseId, "phase-2");
    assert.equal(result.selected.phase.unassigned, true);
    versions.push(result.selected.planVersion);
  }
  assert.equal(versions[0], versions[1]);
  await page.route("**/api/mcp/view", route => route.request().postDataJSON()?.action === "release" ? route.abort() : route.continue());
  await page.route("**/api/group", async route => {
    await pause(4600);
    await route.continue();
  });
  await page.reload();
  await until(read, result => result?.selected?.repositoryId === "server", "저장소 목록 대기 중 선택 유지");
  await page.getByRole("heading", { name: task.phases[1].title, exact: true }).waitFor();
  await page.unroute("**/api/mcp/view");
  await page.unroute("**/api/group");
  await page.getByRole("tab", { name: "진행 중 작업" }).click();
  await mixed.last().waitFor();
  assert.equal(await mixed.last().getAttribute("aria-pressed"), "true");
  assert.equal(await mixed.first().getAttribute("aria-pressed"), "false");
  assert.equal((await read()).selected.repositoryId, "server");
  // 저장소 목록이 먼저 도착하고 작업 목록은 탭 선택 동기화가 한 번 지난 뒤 도착합니다.
  const incoming = Promise.withResolvers();
  const release = Promise.withResolvers();
  const releaseNext = Promise.withResolvers();
  let superseded = false;
  await page.route("**/api/tasks", async route => {
    incoming.resolve();
    if (superseded) await releaseNext.promise;
    else await release.promise;
    await route.continue();
  });
  const releaseGroup = Promise.withResolvers();
  await page.route("**/api/group", async route => {
    await releaseGroup.promise;
    await route.continue();
  });
  const snapshot = response => response.ok() && response.url().endsWith("/api/mcp/view") &&
    response.request().postDataJSON()?.action === "snapshot";
  const initial = page.waitForResponse(snapshot, { timeout: 16_000 });
  const registered = page.waitForResponse("**/api/group", { timeout: 18_000 });
  let restored;
  try {
    await page.reload();
    await incoming.promise;
    await initial;
    releaseGroup.resolve();
    await registered;
    await page.waitForResponse(snapshot, { timeout: 10_000 });
    restored = (await read()).selected;
    // 갱신 요청이 먼저 시작된 목록 요청을 대체해도 해당 탭의 선택을 유지합니다.
    superseded = true;
    const next = page.waitForRequest("**/api/tasks", { timeout: 10_000 });
    await json(join(folder, "worldmap-task.json"), task);
    await next;
    release.resolve();
    await page.waitForResponse(snapshot, { timeout: 10_000 });
    assert.equal((await read()).selected?.repositoryId, "server");
  } finally {
    releaseGroup.resolve();
    release.resolve();
    releaseNext.resolve();
    await page.unrouteAll({ behavior: "wait" });
  }
  assert.equal(restored?.repositoryId, "server");
  assert.equal(restored.phaseId, "phase-2");
  assert.equal(restored.planVersion, versions[1]);
  await page.getByRole("heading", { name: task.phases[1].title, exact: true }).waitFor();
  await page.getByRole("tab", { name: "진행 중 작업" }).click();
  assert.equal(await mixed.last().getAttribute("aria-pressed"), "true");
  assert.equal((await read()).selected.repositoryId, "server");
  phases[1].workspaces = ["photos"];
  await json(join(folder, task.phases[1].file), phases[1]);
  const common = await until(read, result => result?.selected?.scope === "task", "위치가 사라지면 상위 작업으로 복귀");
  assert.equal(common.selected.repositoryId, undefined);
  assert.equal(common.selected.phaseId, undefined);
  assert.equal(common.selected.task.id, task.id);
});

test("연결된 탭에서 서버가 꺼지면 오른쪽 아래에 다시 여는 방법을 안내한다", { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const client = new Client({ name: "world-map-connection-message", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: [command, "mcp", "--project", f.project, "--approval", "codex"] }));
  t.after(() => client.close());
  const page = await browser.newPage();
  const request = { requestId: uuid() };
  const open = async () => (await client.callTool({ name: "open_world_map", arguments: request })).structuredContent;
  const launch = await open();
  assert.equal(launch.status, "awaiting_tab");
  await page.goto(launch.url);
  const connected = await until(open, result => result?.status === "connected", "Codex 연결 확인");
  await page.waitForURL("**/#wmView=" + connected.viewId);

  const panel = page.getByRole("region", { name: "World Map MCP 실행" });
  assert.equal(await panel.isVisible(), false);
  await f.stop();
  const alert = panel.getByRole("alert");
  await alert.waitFor({ timeout: 10_000 });
  assert.equal(await alert.textContent(), "World Map 서버에 연결할 수 없습니다. Codex에서 World Map을 다시 열어 주세요.");

  assert.equal(await f.start(), f.url);
  await panel.waitFor({ state: "hidden", timeout: 10_000 });
});

test("명시한 후속 단계는 선행 병합 SHA를 원격에서 확인하고 승인한 Worktree 기준을 고정한다", { timeout: 65_000 }, async t => {
  const f = await fixture(t, true);
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  let page = await browser.newPage();
  let current;
  async function connect() {
    const client = new Client({ name: "world-map-dependent-worktree", version: "1" });
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [command, "mcp", "--project", f.project, "--approval", "codex"] }));
    t.after(() => client.close());
    current = client;
    const open = { requestId: uuid() };
    const launch = (await client.callTool({ name: "open_world_map", arguments: open })).structuredContent;
    assert.equal(launch.status, "awaiting_tab");
    await page.goto(launch.url);
    const bound = await until(async () => (await client.callTool({ name: "open_world_map", arguments: open })).structuredContent,
      value => value?.status === "connected", "Codex 연결 확인");
    return (name, args = {}) => client.callTool({ name, arguments: { connectionId: bound.connectionId, ...args } });
  }
  let call = await connect();
  const ok = async (name, args) => {
    const res = await call(name, args);
    assert.notEqual(res.isError, true, JSON.stringify(res));
    return res.structuredContent;
  };
  const plan = draft(f.base);
  const ref = number => ({ repository: repositoryName, number });
  plan.task.phases[1].dependsOn = ["phase-1"];
  plan.task.jointChecks = [{ id: "check", title: "사진 응답 확인", phaseIds: ["phase-1", "phase-2"],
    tests: [{ name: "응답 대조", steps: "두 단계에서 사진을 전송합니다.", expected: "응답이 일치합니다." }] }];
  plan.task.phases.push({ id: "phase-3", title: "3단계 충돌 검증", file: "worldmap-plan-third.json", dependsOn: ["phase-1"] });
  plan.phases[0].changes = [{ id: "foundation", reason: "선행 변경", pullRequests: [ref(41), ref(42)] }];
  plan.phases.push({ id: "phase-3", summary: "기존 Worktree 보존", changes: [{ id: "old", reason: "별도 작업", pullRequests: [ref(45)] }] });
  const created = await ok("create_task_plan", { ...plan, selectionRevision: 0 });
  const before = await ok("read_task", { taskId: plan.task.id });
  await page.getByRole("tab", { name: "진행 중 작업" }).click();
  const row = page.locator("details.task-folder").filter({ hasText: plan.task.title });
  const firstPhase = row.getByRole("button", { name: /^1단계/ });
  await row.waitFor();
  if (!await firstPhase.isVisible()) await row.locator(":scope > summary").click();
  await firstPhase.click();
  const selection = await until(async () => (await call("read_selected_task")).structuredContent?.selected,
    result => result?.phaseId === "phase-1", "별도 브라우저 단계 선택 확인");
  assert.equal(selection.repositoryId, "photos");
  assert.deepEqual(selection.jointChecks, plan.task.jointChecks);
  assert.deepEqual(before.jointChecks, selection.jointChecks);
  const request = { taskId: plan.task.id, phaseId: "phase-2" };
  const fetches = async () => (await readFile(f.preparationTrace, "utf8")).trim().split("\n").filter(Boolean).length;
  const phasePath = id => join(created.taskFolder, "worldmap-phase-" + createHash("sha256").update(id).digest("hex"), "photos");

  const first = await ok("read_task", { taskId: plan.task.id, phaseId: "phase-1" });
  assert.equal(first.status, "ready", JSON.stringify(first));
  assert.equal(first.worktrees[0].baseCommit, f.base);
  assert.equal((await ok("read_task", request)).status, "waiting");
  assert.equal(await exists(phasePath("phase-2")), false);
  assert.equal(await fetches(), 0);

  const catalog = await openTaskCatalog(f.project, f.config, [], () => {}, undefined, { observePullReviews: false });
  const previous = await catalog.completion(before.task.key, plan.task.id, "phase-1");
  const next = await catalog.completion(before.task.key, plan.task.id, "phase-2");
  await catalog.close();
  const tree = git(f.repo, "rev-parse", "HEAD^{tree}");
  function commit(parent, name) {
    const sha = git(f.repo, "-c", "commit.gpgsign=false", "commit-tree", tree, "-p", parent, "-m", name);
    git(f.repo, "push", "-q", f.remote, sha + ":refs/heads/" + name);
    return sha;
  }
  const firstHead = commit(f.base, "first-pr");
  const secondHead = commit(f.base, "second-pr");
  const firstMerge = commit(f.base, "first-squash");
  const secondMerge = commit(firstMerge, "second-squash");
  const published = commit(secondMerge, "published-main");
  const later = commit(published, "later-main");
  const scope = JSON.stringify("phase-1");
  const pullKey = ({ repository, number }) => JSON.stringify([repository, number]);
  const receipts = [
    { ...ref(41), base: "main", head: firstHead, merge: firstMerge },
    { ...ref(42), base: "main", head: secondHead, merge: secondMerge },
  ];
  const key = finishKey(plan.task.id);
  const folder = await prepareFinishFolder(f.config, key);
  const record = {
    id: plan.task.id, task: { key: before.task.key, title: plan.task.title }, request: uuid(), attempt: uuid(),
    version: before.planVersion, state: "waiting", required: 3, map: {},
    scopes: { [scope]: { plan: previous.planVersion, completion: previous.completionVersion, approvedVersion: previous.approvalVersion,
      pulls: previous.references.map(pullKey) } },
    approvals: Object.fromEntries(receipts.map(pull =>
      [pullKey(pull), { head: pull.head, branch: pull.base, completion: previous.completionVersion }])),
    pulls: receipts.slice(0, 1),
  };
  const save = () => writeFinishFile(join(folder, "state.json"), record);
  await save();
  git(f.remote, "update-ref", "refs/heads/main", firstMerge);
  assert.equal((await ok("read_task", request)).status, "waiting");
  assert.equal(await exists(phasePath("phase-2")), false);
  assert.equal(await fetches(), 0);

  record.pulls = receipts;
  await save();
  const wrongBranch = await ok("read_task", request);
  assert.equal(wrongBranch.status, "blocked", JSON.stringify(wrongBranch));
  assert.match(wrongBranch.reason, /대상 브랜치/);
  assert.equal(await exists(phasePath("phase-2")), false);
  git(f.remote, "update-ref", "refs/heads/main", published);
  const candidate = await ok("read_task", request);
  assert.equal(candidate.status, "ready", JSON.stringify(candidate));
  assert.equal(candidate.worktrees[0].baseCommit, published);
  assert.equal(candidate.worktrees[0].repository, repositoryName);
  assert.equal(candidate.worktrees[0].baseBranch, "main");
  const status = operation => ok("get_operation_status", { operationId: operation.operationId });
  const wait = operation => until(() => status(operation), result => result.status !== "running", "단계 준비 결과");
  const approve = (selected, requestId = uuid()) => ok("prepare_task", { ...selected.prepareTarget, requestId });

  git(f.remote, "update-ref", "refs/heads/main", firstMerge);
  const rejected = await wait(await approve(candidate));
  assert.equal(rejected.status, "failed", JSON.stringify(rejected));
  assert.equal(await exists(phasePath("phase-2")), false);
  git(f.remote, "update-ref", "refs/heads/main", published);
  const beforeRace = await ok("read_task", request);
  const hold = join(dirname(f.preparationTrace), "preparation-hold");
  const entered = join(dirname(f.preparationTrace), "preparation-entered");
  const firstPhaseFile = join(created.taskFolder, "worldmap-plan-first.json");
  const originalPlan = await readFile(firstPhaseFile);
  let racing;
  await writeFile(hold, "");
  try {
    racing = await approve(beforeRace);
    await until(() => exists(entered), Boolean, "승인 후 원격 조회에 진입");
    const edited = JSON.parse(originalPlan);
    edited.changes[0].pullRequests = [ref(41), ref(46)];
    await json(firstPhaseFile, edited);
  } finally {
    await rm(hold, { force: true });
  }
  const changedDuringFetch = await wait(racing);
  assert.equal(changedDuringFetch.status, "failed");
  assert.match(changedDuringFetch.error, /선행 PR 병합 또는 원격 대상이 바뀌었습니다/);
  assert.equal(await exists(phasePath("phase-2")), false);
  assert.equal(await exists(join(f.config, "workspace-preparation", candidate.planVersion + ".bases.json")), false);
  await writeFile(firstPhaseFile, originalPlan);

  const baseline = await fetches();
  const requestStart = performance.now();
  const confirmed = await ok("read_task", request);
  const readMs = performance.now() - requestStart;
  git(f.remote, "update-ref", "refs/heads/main", later);
  let unlock;
  let acquired;
  const held = new Promise(resolve => { unlock = resolve; });
  const signal = new Promise(resolve => { acquired = resolve; });
  const lock = withFinishLock(f.config, key, async () => { acquired(); await held; });
  await signal;
  const requestId = uuid();
  let operation;
  try {
    operation = await approve(confirmed, requestId);
    assert.equal((await status(operation)).status, "running");
    assert.equal(await exists(phasePath("phase-2")), false);
    assert.equal(await fetches(), baseline + 1);
  } finally {
    unlock();
    await lock;
  }
  const released = performance.now();
  const ready = await wait(operation);
  const afterLockMs = performance.now() - released;
  assert.equal(ready.status, "succeeded", JSON.stringify(ready));
  assert.equal(ready.result.worktrees[0].baseCommit, published);
  assert.equal(git(phasePath("phase-2"), "rev-parse", "HEAD"), published);
  assert.equal(git(f.repo, "rev-parse", "HEAD"), f.base);
  assert.equal(git(f.repo, "symbolic-ref", "--short", "HEAD"), "main");
  assert.equal(await fetches(), baseline + 2);
  assert.equal((await approve(confirmed, requestId)).operationId, operation.operationId);
  assert.equal(await fetches(), baseline + 2);
  assert.equal(git(f.repo, "worktree", "list", "--porcelain").split("\n").filter(line => line.startsWith("worktree ")).length, 2);
  assert.deepEqual((await ok("read_selected_task")).selected, selection);
  await row.waitFor();
  assert.equal(await page.getByText("작업 공간 준비됨", { exact: true }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "실행 승인", exact: true }).count(), 0);
  t.diagnostic(JSON.stringify({ readMs, afterLockMs, remoteFetches: 2 }));
  assert.equal((await ok("read_task", { taskId: plan.task.id })).phases[0].planVersion, before.phases[0].planVersion);
  assert.equal((await ok("read_task", { taskId: plan.task.id })).implementation[0].baseCommit, f.base);

  const preparation = workspacePreparation(f.config, id => id === "photos" ? f.repo : undefined,
    async (folder, ...args) => git(folder, ...args), verifyWorktree, () => {});
  assert.equal((await preparation.view(next)).workspaces[0].baseCommit, published);
  assert.equal((await preparation.inspectCleanup(next))[0].tip, published);

  const existing = phasePath("phase-3");
  git(f.repo, "worktree", "add", "--quiet", "-b", "older-worktree", "--", existing, f.base);
  await writeFile(join(existing, "main.ts"), "// 미커밋 변경\n");
  await writeFile(join(existing, "note.txt"), "원래 파일\n");
  git(existing, "add", "main.ts");
  const preservedStatus = git(existing, "status", "--porcelain", "--untracked-files=all");
  const conflict = await wait(await approve(await ok("read_task", { taskId: plan.task.id, phaseId: "phase-3" })));
  assert.equal(conflict.status, "failed");
  assert.match(conflict.error, /기존 폴더|기존 작업 공간/);
  assert.equal(git(existing, "branch", "--show-current"), "older-worktree");
  assert.equal(git(existing, "rev-parse", "HEAD"), f.base);
  assert.equal(git(existing, "status", "--porcelain", "--untracked-files=all"), preservedStatus);
  assert.equal(await readFile(join(existing, "note.txt"), "utf8"), "원래 파일\n");

  const beforeRestart = await ok("read_task", request);
  let releaseRestart;
  let acquiredRestart;
  const restartHeld = new Promise(resolve => { releaseRestart = resolve; });
  const restartAcquired = new Promise(resolve => { acquiredRestart = resolve; });
  const restartLock = withFinishLock(f.config, key, async () => { acquiredRestart(); await restartHeld; });
  await restartAcquired;
  let recovering;
  try {
    recovering = await approve(beforeRestart);
    assert.equal((await status(recovering)).status, "running");
    await f.stop("SIGKILL");
    git(f.remote, "update-ref", "refs/heads/main", firstMerge);
  } finally {
    releaseRestart();
    await restartLock;
  }
  await current.close();
  await page.close();
  await f.start();
  const savedViews = join(f.config, "mcp", "views.json");
  const recovered = await until(async () => JSON.parse(await readFile(savedViews, "utf8")).operations
    .find(item => item.operationId === recovering.operationId), item => item?.status === "failed", "원격을 다시 확인한 복구 결과");
  assert.match(recovered.error, /대상 브랜치/);
  assert.equal(git(phasePath("phase-2"), "rev-parse", "HEAD"), published);
  git(f.remote, "update-ref", "refs/heads/main", later);
  page = await browser.newPage();
  call = await connect();
  const diskPin = await ok("read_task", request);
  assert.equal(diskPin.worktrees[0].baseCommit, published);
  const preserved = await wait(await approve(diskPin));
  assert.equal(preserved.status, "succeeded", JSON.stringify(preserved));
  assert.equal(preserved.result.worktrees[0].path, ready.result.worktrees[0].path);
  assert.equal(git(phasePath("phase-2"), "rev-parse", "HEAD"), published);
  assert.equal((await readFile(join(folder, "state.json"), "utf8")).includes(firstMerge), true);

  plan.phases[0].changes[0].pullRequests = [ref(41), ref(46)];
  await json(join(created.taskFolder, "worldmap-plan-first.json"), plan.phases[0]);
  const updated = await openTaskCatalog(f.project, f.config, [], () => {}, undefined, { observePullReviews: false });
  let relinked;
  try {
    relinked = await until(() => updated.completion(before.task.key, plan.task.id, "phase-1").catch(() => undefined),
      Boolean, "새 선행 PR 연결 검토");
  } finally {
    await updated.close();
  }
  record.pulls = [receipts[0], { ...receipts[1], ...ref(46), merge: later }];
  record.scopes[scope] = { plan: relinked.planVersion, completion: relinked.completionVersion, approvedVersion: relinked.approvalVersion,
    pulls: relinked.references.map(pullKey) };
  record.approvals = Object.fromEntries(record.pulls.map(pull =>
    [pullKey(pull), { head: pull.head, branch: pull.base, completion: relinked.completionVersion }]));
  await save();
  const blockedPin = await ok("read_task", request);
  assert.equal(blockedPin.planVersion, diskPin.planVersion);
  assert.equal(blockedPin.status, "blocked");
  assert.match(blockedPin.reason, /승인한 기준 커밋에 현재 계획의 선행 PR 병합이 포함되지 않습니다/);
  assert.equal(git(phasePath("phase-2"), "rev-parse", "HEAD"), published);
});

test("공통 STDIO MCP가 연결한 탭의 2단계 승인으로만 준비하고 같은 탭에 마무리 결과를 표시한다",
  { timeout: 90_000 }, async t => {
    const f = await fixture(t);
    const client = new Client({ name: "world-map-mcp-integration", version: "1" });
    const transport = new StdioClientTransport({ command: process.execPath, args: [command, "mcp", "--project", f.project], stderr: "pipe" });
    await client.connect(transport);
    t.after(() => client.close());
    const actual = (await client.listTools()).tools.map(tool => tool.name);
    assert.deepEqual(actual, ["open_world_map", "add_repository", "read_selected_task", "read_task", "read_task_pr", "read_selected_pr", "create_task_plan",
      "show_code_flow", "prepare_task", "complete_local_task", "cancel_local_task", "finish_pr", "get_operation_status"]);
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
    await b.waitForURL("**/#wmView=" + viewB);
    const second = await ok("open_world_map", reuse);
    assert.equal(second.status, "connected");
    assert.equal(second.viewId, viewB);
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
    await a.route("**/api/mcp/view", route => route.request().postDataJSON()?.action === "release" ? route.abort() : route.continue());
    await a.reload();
    await a.getByRole("heading", { name: "2단계 사진 응답", exact: true }).waitFor();
    await a.unroute("**/api/mcp/view");
    assert.equal(new URL(a.url()).hash, "#wmView=" + bound.viewId);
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
    async function finishInput() {
      const target = await until(() => ok("read_selected_pr", { ...baseCall, pr }),
        value => value.selected?.finishTarget?.pr?.head === head, "통과한 PR과 계획 확인");
      return { ...baseCall, requestId: uuid(), selectionRevision: target.selectionRevision,
        ...target.selected.finishTarget, mergeMethod: "squash" };
    }
    const originalPhase = JSON.parse(await readFile(taskFile, "utf8"));
    const extra = { repository: repositoryName, number: 44 };
    const withExtra = structuredClone(originalPhase);
    withExtra.changes[1].pullRequests.push(extra);
    await json(taskFile, withExtra);
    await until(() => ok("read_selected_task", baseCall), value => value.selected?.linkedPulls.some(ref => ref.number === 44),
      "두 PR이 연결된 계획");
    const firstApproval = await finishInput();
    const priorMapping = await ok("finish_pr", firstApproval);
    withExtra.changes[0].pullRequests.push(extra);
    await json(taskFile, withExtra);
    await a.getByRole("button", { name: "실행 승인" }).click();
    const relinked = await until(() => statuses(priorMapping.operationId), op => ["succeeded", "failed"].includes(op.status), "변경별 PR 연결 변경 차단");
    assert.equal(relinked.status, "failed", JSON.stringify(relinked));
    assert.match(relinked.error, /계획|PR 연결/);
    assert.equal(git(f.remote, "rev-parse", "main"), f.base);
    const renewed = await finishInput();
    assert.notEqual(renewed.completionVersion, firstApproval.completionVersion);

    await json(f.pulls, { 43: { head, checksFail: true } });
    const stoppedBeforeMerge = await ok("finish_pr", renewed);
    await a.getByRole("button", { name: "실행 승인" }).click();
    const failedCheck = await until(() => statuses(stoppedBeforeMerge.operationId), op => op.status === "failed", "병합 전 필수 검사 실패");
    assert.match(failedCheck.error, /필수 검사/);
    assert.equal(git(f.remote, "rev-parse", "main"), f.base);

    withExtra.changes[0].pullRequests.pop();
    await json(taskFile, withExtra);
    await json(f.pulls, { 43: { head } });
    assert.throws(() => execFileSync(process.execPath, [command, "finish-pr", "--task", "mcp-photo", "--phase", "phase-2",
      "--pr", repositoryName + "#43", "--plan-version", renewed.planVersion, "--expected-head", head, "--merge-method", "squash"],
    { cwd: f.project, env: f.env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 8000 }),
    error => /계획이나 연결된 PR/.test(error.stderr));
    assert.equal(git(f.remote, "rev-parse", "main"), f.base);

    await json(taskFile, originalPhase);
    await until(() => ok("read_selected_task", baseCall), value => value.selected?.linkedPulls.length === 1, "다시 승인할 현재 PR 연결");
    await json(f.pulls, { 43: { head } });
    const finish = await finishInput();
    const priorHead = await ok("finish_pr", { ...finish, requestId: uuid() });
    await json(f.pulls, { 43: { head: f.base } });
    await a.getByRole("button", { name: "실행 승인" }).click();
    const outdated = await until(() => statuses(priorHead.operationId), op => op.status === "failed", "변경된 PR 커밋 차단");
    assert.match(outdated.error, /PR|검토/);
    assert.equal(git(f.remote, "rev-parse", "main"), f.base);
    await json(f.pulls, { 43: { head, postMergeViewFailures: 100 } });
    const finishing = await ok("finish_pr", finish);
    assert.equal((await ok("finish_pr", finish)).operationId, finishing.operationId);
    assert.equal(git(f.remote, "rev-parse", "main"), f.base);
    await a.getByRole("button", { name: "실행 승인" }).click();
    const delayed = await until(() => statuses(finishing.operationId), op => op.status === "failed" || op.result?.status === "merge_pending", "병합 직후 조회 일시 실패");
    assert.equal(delayed.status, "running");
    const newer = await prepare(await ok("read_selected_task", baseCall));
    await a.getByRole("button", { name: "거절" }).click();
    await until(() => statuses(newer.operationId), op => op.status === "rejected", "같은 탭의 후속 요청 거절");
    await a.getByText("실행 요청을 거절했습니다.", { exact: true }).waitFor();
    const mergedState = JSON.parse(await readFile(f.pulls, "utf8"));
    assert.equal(mergedState[43].merged, true);
    mergedState[43].postMergeViewFailures = 0;
    await json(f.pulls, mergedState);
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

test("Codex 승인으로 실행하고 승인 카드 없이 연결 탭의 단계와 지도를 갱신한다", { timeout: 90_000 }, async t => {
  const f = await fixture(t);
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const a = await context.newPage();
  const b = await context.newPage();

  async function connect(approvalArgs) {
    const client = new Client({ name: "world-map-approval-integration", version: "1" });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [command, "mcp", "--project", f.project, ...approvalArgs], stderr: "pipe",
    }));
    t.after(() => client.close());
    return (name, args) => client.callTool({ name, arguments: args });
  }
  const codex = await connect(["--approval", "codex"]);
  const peer = await connect(["--approval", "codex"]);
  const shared = await connect([]);
  async function ok(name, args) {
    const response = await codex(name, args);
    assert.notEqual(response.isError, true, JSON.stringify(response));
    return response.structuredContent;
  }

  const open = { requestId: uuid() };
  const launch = await ok("open_world_map", open);
  await a.goto(launch.url);
  await b.goto(f.url);
  const connected = await until(() => ok("open_world_map", open), value => value.status === "connected", "Codex 탭 연결");
  const link = { connectionId: connected.connectionId };
  const views = JSON.parse(await readFile(join(f.config, "mcp", "views.json"), "utf8"));
  const savedLink = views.links.find(entry => entry.id === connected.connectionId);
  assert.equal(savedLink.connected, true);
  assert.equal(savedLink.approvalMode, "codex");
  const modeMismatch = await shared("open_world_map", { ...link, requestId: uuid() });
  assert.equal(modeMismatch.isError, true);
  assert.match(modeMismatch.structuredContent.error, /승인 방식/);
  const created = await ok("create_task_plan", { ...link, selectionRevision: 0, ...draft(f.base) });
  const taskFolder = page => page.locator("details.task-folder").filter({ hasText: "MCP 사진 계획" });
  const phaseRow = page => taskFolder(page).getByRole("button", { name: /^2단계 사진 응답(?: |$)/ });
  for (const page of [a, b]) {
    await page.getByRole("tab", { name: "진행 중 작업" }).click();
    await taskFolder(page).waitFor();
    if (!await phaseRow(page).isVisible()) await taskFolder(page).locator(":scope > summary").click();
  }
  await phaseRow(a).click();
  const selected = await until(() => ok("read_selected_task", link), value => value.selected?.phaseId === "phase-2", "Codex 2단계 선택");
  const spec = { ...link, requestId: uuid(), selectionRevision: selected.selectionRevision, taskId: "mcp-photo",
    phaseId: "phase-2", planVersion: selected.selected.planVersion };
  assert.equal((await shared("prepare_task", spec)).isError, true);
  assert.equal((await codex("prepare_task", { ...spec, approvalMode: "browser" })).isError, true);
  assert.equal((await codex("prepare_task", { ...spec, planVersion: "0".repeat(64) })).isError, true);
  assert.equal(git(f.repo, "worktree", "list", "--porcelain").split("\n").filter(line => line.startsWith("worktree ")).length, 1);
  const prep = await ok("prepare_task", spec);
  assert.equal(prep.status, "running");
  const status = operationId => ok("get_operation_status", { ...link, operationId });
  const ready = await until(() => status(prep.operationId), op => ["succeeded", "failed"].includes(op.status), "Codex 2단계 준비");
  assert.equal(ready.status, "succeeded", JSON.stringify(ready));
  assert.deepEqual(ready.result.worktrees.map(tree => tree.phaseId), ["phase-2"]);
  await phaseRow(a).getByText("작업 공간 준비됨", { exact: true }).waitFor();
  assert.equal(await phaseRow(b).getByText("작업 공간 준비됨", { exact: true }).count(), 0);
  const card = page => page.locator(".mcp-operation-panel");
  assert.equal(await card(a).isVisible(), false);

  async function peerOk(name, args) {
    const response = await peer(name, args);
    assert.notEqual(response.isError, true, JSON.stringify(response));
    return response.structuredContent;
  }
  await b.waitForURL("**/#wmView=*");
  const peerOpen = { requestId: uuid(), reuseViewId: new URLSearchParams(new URL(b.url()).hash.slice(1)).get("wmView") };
  const peerLaunch = await peerOk("open_world_map", peerOpen);
  await b.goto(peerLaunch.url);
  const peerConnected = await until(() => peerOk("open_world_map", peerOpen),
    value => value.status === "connected", "다른 Codex 탭 연결");
  const peerLink = { connectionId: peerConnected.connectionId };
  await phaseRow(b).click();
  const peerSelected = await until(() => peerOk("read_selected_task", peerLink),
    value => value.selected?.phaseId === "phase-2", "다른 탭에서 같은 단계 선택");
  const peerPrep = await peerOk("prepare_task", { ...spec, ...peerLink, requestId: uuid(), selectionRevision: peerSelected.selectionRevision });
  const peerReady = await until(() => peerOk("get_operation_status", { ...peerLink, operationId: peerPrep.operationId }),
    op => ["succeeded", "failed"].includes(op.status), "다른 탭에서 같은 작업 공간 확인");
  assert.equal(peerReady.status, "succeeded", JSON.stringify(peerReady));
  assert.equal(peerReady.result.worktrees[0].path, ready.result.worktrees[0].path);
  await phaseRow(b).getByText("작업 공간 준비됨", { exact: true }).waitFor();

  const worktree = ready.result.worktrees[0].path;
  await writeFile(join(worktree, "codex-result.ts"), "export function result() { return 'Codex'; }\n");
  git(worktree, "add", ".");
  git(worktree, "-c", "commit.gpgsign=false", "commit", "-qm", "Codex result");
  const head = git(worktree, "rev-parse", "HEAD");
  git(worktree, "push", "-q", f.remote, "HEAD:refs/heads/fixture-43");
  await json(f.pulls, { 43: { head } });
  const query = new URLSearchParams({ task: created.key, revision: String((await fetch(f.url + "/api/tasks").then(res => res.json())).revision) });
  const whole = await fetch(f.url + "/api/task?" + query).then(res => res.json());
  const pr = { repository: repositoryName, number: 43 };
  await json(join(created.taskFolder, "worldmap-pr-review.json"), {
    schemaVersion: 3, planVersion: whole.planVersion, issues: [],
    reviews: [{ ...pr, head, base: f.base, baseRef: "main", status: "pass" }],
  });
  const reviewed = await until(() => ok("read_selected_pr", { ...link, pr }),
    value => value.selected?.finishTarget?.pr?.head === head, "Codex PR 검토");
  const finishInput = { ...link, requestId: uuid(), selectionRevision: reviewed.selectionRevision,
    ...reviewed.selected.finishTarget, mergeMethod: "squash" };
  await json(f.pulls, { 43: { head: f.base } });
  assert.equal((await codex("finish_pr", finishInput)).isError, true);
  assert.equal(git(f.remote, "rev-parse", "main"), f.base);
  await json(f.pulls, { 43: { head } });
  const finishing = await ok("finish_pr", finishInput);
  assert.equal(finishing.status, "running");
  const done = await until(() => status(finishing.operationId), op => ["succeeded", "failed"].includes(op.status), "Codex PR 마무리", 25_000);
  assert.equal(done.status, "succeeded", JSON.stringify(done));
  assert.equal(done.result.phaseCompleted, true);
  assert.equal(done.result.mergeCommit, head);
  assert.equal(await exists(worktree), false);
  assert.equal(git(f.remote, "rev-parse", "main"), head);
  await phaseRow(a).getByText("완료", { exact: true }).waitFor();
  assert.equal(await phaseRow(b).getByText("완료", { exact: true }).count(), 0);
  await phaseRow(b).getByText("작업 공간 준비됨", { exact: true }).waitFor({ state: "hidden" });
  assert.equal(await card(a).isVisible(), false);
  assert.equal(await a.locator("#task-completion-summary").isVisible(), false);
  await a.route("**/api/mcp/view", route => route.request().postDataJSON()?.action === "release" ? route.abort() : route.continue());
  await a.reload();
  await a.getByRole("heading", { name: "2단계 사진 응답", exact: true }).waitFor();
  await a.getByRole("tab", { name: "진행 중 작업" }).click();
  await phaseRow(a).getByText("완료", { exact: true }).waitFor();
  assert.equal(new URL(a.url()).hash, "#wmView=" + connected.viewId);
  assert.equal(await card(a).isVisible(), false);
  await a.locator("#show-base-map").click();
  const resultMarker = a.locator("#world-map").getByRole("button", { name: "codex-result.ts", exact: true });
  await resultMarker.hover();
  await resultMarker.getByText("codex-result.ts", { exact: true }).waitFor();
  assert.equal(await card(a).isVisible(), false);

  const phasePath = created.phaseFiles.find(phase => phase.phaseId === "phase-2").path;
  const phasePlan = JSON.parse(await readFile(phasePath, "utf8"));
  for (const change of phasePlan.changes) change.pullRequests = [{ ...pr, number: 44 }];
  await json(phasePath, phasePlan);
  await a.getByRole("tab", { name: "진행 중 작업" }).click();
  await phaseRow(a).getByText("완료", { exact: true }).waitFor({ state: "hidden" });
  assert.equal(await phaseRow(a).getByText("작업 공간 준비됨", { exact: true }).count(), 0);
});

test("단계 병합 근거는 승인 head, 실제 병합 SHA와 등록 브랜치가 모두 일치해야 한다", () => {
  const repository = repositoryName;
  const reference = { repository, number: 43 };
  const phaseId = "phase-2";
  const head = "1".repeat(40);
  const merge = "2".repeat(40);
  const id = JSON.stringify([repository, reference.number]);
  const plan = { id: "one", key: "one", phaseId, planVersion: "plan", completionVersion: "completion", approvalVersion: "approval",
    references: [reference] };
  const record = { id: plan.id, task: { key: plan.key }, approvals: { [id]: { head, branch: "main", completion: "completion" } },
    scopes: { [JSON.stringify(phaseId)]: { plan: "plan", completion: "completion", approvedVersion: "approval", pulls: [id] } },
    pulls: [{ ...reference, base: "main", head, merge }] };
  assert.equal(phaseIntegration(plan, record, () => "main").status, "confirmed");
  assert.equal(phaseIntegration(plan, record, () => "other").status, "waiting");
  assert.equal(phaseIntegration(plan, record, () => undefined).status, "waiting");
  assert.equal(phaseIntegration({ ...plan, approvalVersion: "changed" }, record, () => "main").status, "waiting");
  delete record.pulls[0].merge;
  assert.equal(phaseIntegration(plan, record, () => "main").status, "waiting");
});

test("Codex가 오른쪽 선택 없이 승인한 단계의 필수 PR 병합 근거를 확인한다", { timeout: 90_000 },
  t => namedPullFinish(t, false));
test("World Map은 최신 로컬 Mac 기록으로 원격 CI 없는 단계 PR을 병합한다", {
  timeout: 120_000, skip: process.platform !== "darwin",
}, t => namedPullFinish(t, true));

async function namedPullFinish(t, localMac) {
  const repository = localMac ? "gayoonkim/world-map" : repositoryName;
  const f = await fixture(t, false, repository);
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const client = new Client({ name: "world-map-named-pr", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: [command, "mcp", "--project", f.project, "--approval", "codex"], stderr: "pipe" }));
  t.after(() => client.close());
  const call = (name, args) => client.callTool({ name, arguments: args });
  const open = { requestId: uuid() };
  const launch = (await call("open_world_map", open)).structuredContent;
  await page.goto(launch.url);
  const connected = await until(async () => (await call("open_world_map", open)).structuredContent,
    item => item.status === "connected", "PR 검증용 탭 연결");
  const link = { connectionId: connected.connectionId };
  const ok = async (name, args) => {
    const response = await call(name, { ...link, ...args });
    assert.notEqual(response.isError, true, JSON.stringify(response));
    return response.structuredContent;
  };
  const plan = draft(f.base, repository);
  const ref = number => ({ repository, number });
  plan.phases[0].changes = [{ id: "docs", reason: "다른 단계의 PR", pullRequests: [ref(41)] }];
  plan.phases[1].changes[1].pullRequests = [ref(44)];
  const created = await ok("create_task_plan", { ...plan, selectionRevision: 0 });
  await page.getByRole("tab", { name: "진행 중 작업" }).click();
  const row = page.locator("details.task-folder").filter({ hasText: plan.task.title });
  const phase = n => row.getByRole("button", { name: new RegExp("^" + n + "단계") });
  await row.waitFor();
  if (!await phase(2).isVisible()) await row.locator(":scope > summary").click();
  await phase(2).click();
  const selected = await until(() => ok("read_selected_task"), item => item.selected?.phaseId === "phase-2", "기존 단계 준비 선택");
  const preparation = await ok("prepare_task", { requestId: uuid(), selectionRevision: selected.selectionRevision,
    taskId: plan.task.id, phaseId: "phase-2", planVersion: selected.selected.planVersion });
  const wait = operation => until(() => ok("get_operation_status", { operationId: operation.operationId }),
    item => ["succeeded", "failed"].includes(item.status), "PR 실행 결과", 25_000);
  const prepared = await wait(preparation);
  assert.equal(prepared.status, "succeeded", JSON.stringify(prepared));
  const worktree = prepared.result.worktrees[0].path;
  const peerPage = await browser.newPage();
  const peerOpen = { requestId: uuid() };
  await peerPage.goto((await call("open_world_map", peerOpen)).structuredContent.url);
  const peer = await until(async () => (await call("open_world_map", peerOpen)).structuredContent,
    item => item.status === "connected", "다른 연결 탭 준비");
  const peerLink = { connectionId: peer.connectionId };
  await peerPage.getByRole("tab", { name: "진행 중 작업" }).click();
  const peerRow = peerPage.locator("details.task-folder").filter({ hasText: plan.task.title });
  const peerPhase = peerRow.getByRole("button", { name: /^2단계/ });
  await peerRow.waitFor();
  if (!await peerPhase.isVisible()) await peerRow.locator(":scope > summary").click();
  await peerPhase.click();
  const peerSelected = await until(async () => (await call("read_selected_task", peerLink)).structuredContent,
    item => item.selected?.phaseId === "phase-2", "다른 탭에서 기존 준비");
  const peerOperation = (await call("prepare_task", { ...peerLink, requestId: uuid(), selectionRevision: peerSelected.selectionRevision,
    taskId: plan.task.id, phaseId: "phase-2", planVersion: peerSelected.selected.planVersion })).structuredContent;
  const peerReady = await until(async () => (await call("get_operation_status", { ...peerLink, operationId: peerOperation.operationId })).structuredContent,
    item => ["succeeded", "failed"].includes(item.status), "다른 탭 준비 상태 확인");
  assert.equal(peerReady.status, "succeeded");
  assert.equal(peerReady.result.worktrees[0].path, worktree);
  await peerPhase.getByText("작업 공간 준비됨", { exact: true }).waitFor();
  async function commit(name, branch) {
    await writeFile(join(worktree, name + ".ts"), "export const " + name + " = 1;\n");
    git(worktree, "add", ".");
    git(worktree, "-c", "commit.gpgsign=false", "commit", "-qm", name);
    git(worktree, "push", "-q", f.remote, "HEAD:refs/heads/" + branch);
    return git(worktree, "rev-parse", "HEAD");
  }
  const runVerification = () => execFileSync(process.execPath, [
    command, "verify-pr", "--pr", "43", "--project", f.project, "--worktree", worktree,
  ], { env: f.env, encoding: "utf8", timeout: 30_000 });
  if (localMac) {
    const pkg = { name: "world-map-test-fixture", version: "1.0.0" };
    await json(join(worktree, "package.json"), { ...pkg, scripts: { test: "node --test check.mjs" } });
    await json(join(worktree, "package-lock.json"), { ...pkg, lockfileVersion: 3, packages: { "": pkg } });
    await writeFile(join(worktree, "check.mjs"), 'import test from "node:test";\ntest("committed test", () => {});\n');
  } else if (process.platform === "darwin") {
    assert.throws(runVerification, /World Map 저장소와 main 브랜치/);
  }
  const first = await commit("first", "fixture-43");
  const firstPull = { head: first, postMergeViewFailures: 1, ...(localMac ? { ci: null, noRequiredChecks: true } : {}) };
  if (localMac) {
    await json(f.pulls, { 43: firstPull });
    await writeFile(join(worktree, "check.mjs"), 'throw Error("uncommitted change");\n');
    assert.match(runVerification(), new RegExp(first + " macOS 테스트 1개 통과"));
    git(worktree, "restore", "check.mjs");
  }
  const second = await commit("second", "fixture-44");
  let remote = { 43: firstPull, 44: { head: second, checksFail: true } };
  await json(f.pulls, remote);
  const observed = await ok("read_task", { taskId: plan.task.id });
  const review = (status, head = first) => json(join(created.taskFolder, "worldmap-pr-review.json"), {
    schemaVersion: 3, planVersion: observed.planVersion, issues: [], reviews: [
      { ...ref(43), head, base: f.base, baseRef: "main", status, ...(status === "review" ?
        { reason: "담당자 검토 대기", nextAction: "담당자 승인 확인" } : {}) },
      { ...ref(44), head: second, base: git(f.remote, "rev-parse", "main"), baseRef: "main", status: "pass" },
    ],
  });
  await phase(1).click();
  await until(() => ok("read_selected_task"), item => item.selected?.phaseId === "phase-1", "다른 단계 선택 유지");
  const target = { taskId: plan.task.id, phaseId: "phase-2" };
  const read = number => ok("read_task_pr", { ...target, ...(number === undefined ? {} : { pr: ref(number) }) });
  const wrong = await call("read_task_pr", { ...link, ...target, pr: ref(41) });
  assert.equal(wrong.isError, true);
  assert.equal((await read(43)).pulls[0].status, "review_pending");
  await review("review");
  assert.equal((await read(43)).pulls[0].status, "review_required");
  const readCi = await read(44);
  assert.equal(readCi.pulls[0].status, "ci_failed");
  assert.equal(readCi.pulls[0].finishTarget, null);
  assert.equal(git(f.remote, "rev-parse", "main"), f.base);
  await review("pass");
  const current = (await read(43)).pulls[0];
  const ready = current.finishTarget;
  if (localMac) {
    assert.equal(current.verification, "local_mac");
    assert.equal(current.checks, undefined);
    assert.match(ready.localVerification, /^[a-f0-9]{64}$/);
    assert.equal((await call("finish_pr", { ...link, requestId: uuid(), ...ready,
      localVerification: "0".repeat(64), mergeMethod: "merge" })).isError, true);
    await json(f.pulls, { ...remote, 43: { ...firstPull, checksFail: true } });
    const blocked = await wait(await ok("finish_pr", { requestId: uuid(), ...ready, mergeMethod: "merge" }));
    assert.equal(blocked.status, "failed", JSON.stringify(blocked));
    assert.match(JSON.stringify(blocked), /PR 필수 검사/);
    await json(f.pulls, { ...remote, 43: { ...firstPull, reviewDecision: "CHANGES_REQUESTED" } });
    assert.equal((await call("finish_pr", { ...link, requestId: uuid(), ...ready, mergeMethod: "merge" })).isError, true);
    await json(f.pulls, { ...remote, 43: { ...firstPull, ci: "PENDING" } });
    assert.equal((await call("finish_pr", { ...link, requestId: uuid(), ...ready, mergeMethod: "merge" })).isError, true);
    await json(f.pulls, { ...remote, 43: { ...firstPull, next: second } });
    const changedDuringChecks = await wait(await ok("finish_pr", { requestId: uuid(), ...ready, mergeMethod: "merge" }));
    assert.equal(changedDuringChecks.status, "failed", JSON.stringify(changedDuringChecks));
    assert.match(JSON.stringify(changedDuringChecks), /승인한 커밋 또는 대상 브랜치가 바뀌었습니다/);
  } else {
    await json(f.pulls, { ...remote, 43: { ...firstPull, head: second } });
  }
  assert.equal(ready.pr.head, first);
  assert.equal(ready.target, "phase");
  const stale = async () => call("finish_pr", { ...link, requestId: uuid(), ...ready, mergeMethod: "merge" });
  assert.equal((await stale()).isError, true);
  if (localMac) {
    await review("pass", second);
    const changed = await until(() => read(43), view => view.pulls[0].pr.head === second, "새 head 동기화");
    assert.equal(changed.pulls[0].status, "ci_unverified");
    assert.equal(changed.pulls[0].finishTarget, null);
    const forged = await call("finish_pr", { ...link, requestId: uuid(), ...ready, pr: { ...ready.pr, head: second }, mergeMethod: "merge" });
    assert.equal(forged.isError, true);
    assert.match(JSON.stringify(forged), /유효한 로컬 Mac 검사 기록/);
    await review("pass");
  }
  assert.equal(git(f.remote, "rev-parse", "main"), f.base);
  await json(f.pulls, remote);
  const operation = await ok("finish_pr", { requestId: uuid(), ...ready, mergeMethod: "merge" });
  const pendingMerge = await until(() => ok("get_operation_status", { operationId: operation.operationId }),
    item => item.result?.status === "merge_pending", "새 원격 병합 대기 상태 확인");
  assert.equal(pendingMerge.result.integration.status, "waiting");
  assert.deepEqual(pendingMerge.result.integration.confirmed, []);
  const result = await wait(operation);
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  const calls = (await readFile(f.calls, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.equal(calls.filter(([type, action, id]) => type === "pr" && action === "merge" && id === "43").length, 1);
  if (localMac) assert.ok(calls.some(([type, action, id]) => type === "pr" && action === "checks" && id === "43"));
  assert.equal(calls.filter(([type, action]) => type === "api" && action === "merged-batch").length, 1);
  assert.equal(result.result.integration.status, "waiting");
  assert.equal(result.result.integration.confirmed[0].merge, first);
  assert.equal(result.result.integration.confirmed[0].targetTip, first);
  assert.deepEqual(result.result.integration.pending, [ref(44)]);
  assert.equal(await exists(worktree), true);
  assert.equal((await ok("read_selected_task")).selected.phaseId, "phase-1");

  remote = JSON.parse(await readFile(f.pulls, "utf8"));
  remote[44].checksFail = false;
  await json(f.pulls, remote);
  await review("pass");
  const secondReady = await until(() => read(44), view => Boolean(view.pulls[0].finishTarget), "새 PR 기준과 성공 CI 확인");
  const all = await wait(await ok("finish_pr", { requestId: uuid(), ...secondReady.pulls[0].finishTarget, mergeMethod: "merge" }));
  assert.equal(all.status, "succeeded", JSON.stringify(all));
  assert.equal(all.result.integration.status, "confirmed");
  assert.deepEqual(all.result.integration.confirmed.map(pull => pull.merge), [first, second]);
  const stored = await read();
  assert.equal(stored.integration.status, "confirmed");
  assert.ok(stored.pulls.every(pull => pull.status === "merged" && pull.finishTarget === null));
  assert.equal(git(f.remote, "rev-parse", "main"), second);
  assert.equal((await ok("read_selected_task")).selected.phaseId, "phase-1");
  await phase(2).getByText("작업 공간 준비됨", { exact: true }).waitFor({ state: "hidden" });
  assert.equal(await phase(2).getByText("완료", { exact: true }).count(), 0);
  await peerPhase.getByText("작업 공간 준비됨", { exact: true }).waitFor({ state: "hidden" });
  assert.equal(await peerPhase.getByText("완료", { exact: true }).count(), 0);
  assert.equal(await page.locator(".mcp-operation-panel").isVisible(), false);
}

test("Codex가 이름으로 최신 전체 작업을 읽고 지도 선택과 관계없이 공유 Worktree를 준비한다", { timeout: 60_000 }, async t => {
  const f = await fixture(t);
  await f.stop();
  const secondary = join(f.project, "secondary-repo");
  git(f.project, "clone", "--quiet", f.repo, secondary);
  const registration = join(f.project, ".worldmap", "repository.json");
  const primary = JSON.parse(await readFile(registration, "utf8"));
  await json(registration, { repositories: [primary, { id: "secondary", path: secondary }] });
  await f.start();
  const client = new Client({ name: "world-map-named-task", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [command, "mcp", "--project", f.project, "--approval", "codex"], stderr: "pipe",
  }));
  t.after(() => client.close());
  const call = (name, args) => client.callTool({ name, arguments: args });
  const ok = async (name, args) => {
    const result = await call(name, args);
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return result.structuredContent;
  };
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const open = { requestId: uuid() };
  await page.goto((await ok("open_world_map", open)).url);
  const connected = await until(() => ok("open_world_map", open), result => result.status === "connected", "Codex 탭 연결");
  const link = { connectionId: connected.connectionId };
  const status = operationId => ok("get_operation_status", { ...link, operationId });
  const readTitle = title => ok("read_task", { ...link, title });
  const readId = taskId => ok("read_task", { ...link, taskId });
  const treeCount = () => git(f.repo, "worktree", "list", "--porcelain").split("\n").filter(line => line.startsWith("worktree ")).length;

  async function addPlan(id, title, delivery) {
    const folder = join(f.project, ".worldmap", "tasks", id);
    await mkdir(folder, { recursive: true });
    const { task, phases } = draft(f.base);
    task.id = id;
    task.title = title;
    task.delivery = delivery;
    task.phases[1].dependsOn = ["phase-1"];
    phases[1].changes = [{ id: "photo", reason: "사진 응답 확인" }];
    await Promise.all(task.phases.map(({ file }, i) => json(join(folder, file), phases[i])));
    await json(join(folder, "worldmap-task.json"), task);
    return { folder, task, phases };
  }

  assert.equal((await ok("read_selected_task", link)).selected, null);
  const title = "사진 검색 작업";
  assert.deepEqual(await readTitle(title), { status: "not_found" });
  const shared = await addPlan("named-photo", title, undefined);
  const other = await addPlan("other-photo", "다른 사진 작업", "separate");
  const original = await readTitle(title);
  assert.equal(original.status, "found");
  assert.equal(original.task.id, shared.task.id);
  assert.equal(original.delivery, "shared");
  assert.deepEqual(original.phases.map(({ id, dependsOn }) => [id, dependsOn]), [["phase-1", []], ["phase-2", ["phase-1"]]]);
  assert.equal(original.implementation[0].baseCommit, f.base);
  assert.equal((await ok("read_selected_task", link)).selected, null);
  assert.equal((await call("read_task", { ...link, title, taskId: shared.task.id })).isError, true);

  const duplicate = await addPlan("another-photo", title, "shared");
  const ambiguous = await readTitle(title);
  assert.equal(ambiguous.status, "ambiguous");
  assert.deepEqual(ambiguous.candidates.map(candidate => candidate.id), [duplicate.task.id, shared.task.id]);
  assert.equal(treeCount(), 1);
  await rm(duplicate.folder, { recursive: true });

  const input = { ...link, requestId: uuid(), target: "task", taskId: original.task.id, planVersion: original.planVersion };
  const browserClient = new Client({ name: "world-map-browser-approval", version: "1" });
  await browserClient.connect(new StdioClientTransport({
    command: process.execPath, args: [command, "mcp", "--project", f.project], stderr: "pipe",
  }));
  t.after(() => browserClient.close());
  const browserCall = (name, args) => browserClient.callTool({ name, arguments: args });
  const browserPage = await browser.newPage();
  const browserOpen = { requestId: uuid() };
  await browserPage.goto((await browserCall("open_world_map", browserOpen)).structuredContent.url);
  const browserLink = await until(async () => (await browserCall("open_world_map", browserOpen)).structuredContent,
    value => value.status === "connected", "기본 승인 탭 연결");
  const browserRejected = await browserCall("prepare_task", { ...input, connectionId: browserLink.connectionId });
  assert.equal(browserRejected.isError, true);
  assert.match(browserRejected.structuredContent.error, /Codex 실행 승인/);
  assert.equal(await browserPage.locator(".mcp-operation-panel").isVisible(), false);
  assert.equal((await call("prepare_task", { ...input, selectionRevision: 0 })).isError, true);
  assert.equal((await call("prepare_task", { ...input, phaseId: "phase-1" })).isError, true);
  const separate = await readId(other.task.id);
  assert.equal((await call("prepare_task", { ...input, taskId: separate.task.id, planVersion: separate.planVersion })).isError, true);
  shared.phases[1].summary = "바뀐 계획에서 사진 응답을 확인합니다.";
  await json(join(shared.folder, shared.task.phases[1].file), shared.phases[1]);
  const current = await readTitle(title);
  assert.equal(current.phases[1].summary, shared.phases[1].summary);
  assert.notEqual(current.planVersion, original.planVersion);
  assert.equal((await call("prepare_task", input)).isError, true);
  assert.equal(treeCount(), 1);

  await page.getByRole("tab", { name: "진행 중 작업" }).click();
  const row = page.locator("details.task-folder").filter({ hasText: other.task.title });
  await row.locator(":scope > summary").click();
  await until(() => ok("read_selected_task", link), result => result.selected?.task.id === other.task.id, "다른 지도 작업 선택");
  const dirty = "export const unsaved = true;\n";
  await writeFile(join(f.repo, "main.ts"), dirty);
  const approved = { ...input, requestId: uuid(), planVersion: current.planVersion };
  const accepted = await call("prepare_task", approved);
  const operation = accepted.structuredContent;
  assert.equal(operation.status, "running", JSON.stringify(accepted));
  assert.equal(accepted.content.length, 1);
  const response = await until(() => call("get_operation_status", { ...link, operationId: operation.operationId }),
    ({ structuredContent }) => ["succeeded", "failed"].includes(structuredContent?.status), "공유 Worktree 준비");
  const result = response.structuredContent;
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.deepEqual(JSON.parse(response.content[0].text), result);
  assert.equal(response.content.length, 2);
  assert.match(response.content[1].text, /read_task.*result\.worktrees/);
  assert.match(response.content[1].text, /준비만 요청받았다면.*마치세요/);
  assert.equal(result.result.taskId, shared.task.id);
  assert.equal(result.result.worktrees.length, 1);
  const [tree] = result.result.worktrees;
  assert.equal(tree.path, join(shared.folder, "photos"));
  assert.equal(tree.baseCommit, f.base);
  assert.equal(git(tree.path, "rev-parse", "HEAD"), f.base);
  assert.equal(git(f.repo, "worktree", "list", "--porcelain").includes(tree.path), true);
  assert.equal(await readFile(join(f.repo, "main.ts"), "utf8"), dirty);
  assert.equal((await ok("read_selected_task", link)).selected.task.id, other.task.id);
  assert.equal(await page.locator(".mcp-operation-panel").isVisible(), false);
  assert.equal(await page.getByText("작업 공간 준비됨", { exact: true }).count(), 0);
  assert.equal((await ok("prepare_task", approved)).operationId, operation.operationId);
  const reuse = await ok("prepare_task", { ...approved, requestId: uuid() });
  const reused = await until(() => status(reuse.operationId), value => ["succeeded", "failed"].includes(value.status), "공유 Worktree 재사용");
  assert.equal(reused.status, "succeeded", JSON.stringify(reused));
  assert.equal(reused.result.worktrees[0].path, tree.path);
  assert.equal(treeCount(), 2);

  const partial = await addPlan("multi-photo", "다중 저장소 사진 작업", "shared");
  partial.task.workspaces.push({ id: "secondary", repositoryId: "secondary", path: "secondary" });
  partial.task.implementation.push({ workspace: "secondary", baseCommit: f.base });
  await json(join(partial.folder, "worldmap-task.json"), partial.task);
  const occupied = join(partial.folder, "secondary");
  await mkdir(occupied);
  const note = join(occupied, "기존 파일.txt");
  await writeFile(note, "기존 파일");
  const multiple = await readId(partial.task.id);
  const multiInput = { ...approved, taskId: multiple.task.id, planVersion: multiple.planVersion };
  const attempt = await ok("prepare_task", { ...multiInput, requestId: uuid() });
  const partialResponse = await until(() => call("get_operation_status", { ...link, operationId: attempt.operationId }),
    ({ structuredContent }) => ["succeeded", "failed"].includes(structuredContent?.status), "일부 준비 실패");
  assert.equal(partialResponse.structuredContent.status, "failed");
  assert.equal(partialResponse.content.length, 1);
  assert.equal(await readFile(note, "utf8"), "기존 파일");
  const first = join(partial.folder, "photos");
  const firstBranch = git(first, "branch", "--show-current");
  await rm(occupied, { recursive: true });
  const retry = await ok("prepare_task", { ...multiInput, requestId: uuid() });
  const retried = await until(() => status(retry.operationId), value => ["succeeded", "failed"].includes(value.status), "일부 준비 재시도");
  assert.equal(retried.status, "succeeded", JSON.stringify(retried));
  assert.deepEqual(retried.result.worktrees.map(({ path }) => path), [first, occupied]);
  assert.equal(git(first, "branch", "--show-current"), firstBranch);
});

test("Codex 로컬 완료와 보존 취소는 Git과 계획을 보존하고 진행 중 목록만 갱신한다", { timeout: 85_000 }, async t => {
  const f = await fixture(t);
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const second = await browser.newPage();
  const sha = input => createHash("sha256").update(input).digest("hex");
  const root = join(f.project, ".worldmap", "tasks");
  const records = join(f.project, ".worldmap", "local-task-closure");
  const callFor = async approvalMode => {
    const client = new Client({ name: "world-map-local-closure", version: "1" });
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [command, "mcp", "--project", f.project, ...(approvalMode ? ["--approval", approvalMode] : [])], stderr: "pipe" }));
    t.after(() => client.close());
    return (name, args) => client.callTool({ name, arguments: args });
  };
  const call = await callFor("codex");
  const browserCall = await callFor();
  async function connect(invoke, tab) {
    const args = { requestId: uuid() };
    await tab.goto((await invoke("open_world_map", args)).structuredContent.url);
    const link = await until(async () => (await invoke("open_world_map", args)).structuredContent,
      result => result?.status === "connected", "로컬 종료 탭 연결");
    await tab.getByRole("tab", { name: "진행 중 작업" }).click();
    return { connectionId: link.connectionId };
  }
  const link = await connect(call, page);
  const otherLink = await connect(browserCall, second);
  const ok = async (name, args) => {
    const response = await call(name, { ...link, ...args });
    assert.notEqual(response.isError, true, JSON.stringify(response));
    return response.structuredContent;
  };
  async function add(id, kind) {
    const { task, phases } = draft(f.base);
    task.id = id;
    task.title = "로컬 종료 " + id;
    task.delivery = "shared";
    if (kind === "report" || kind === "empty") { delete task.implementation; task.workspaces = []; }
    if (kind === "report") {
      task.schemaVersion = 3;
      task.review = { problem: "검색 결과 확인이 필요합니다.", change: "사진 검색을 점검합니다.", insight: "검색어에 따라 결과가 다릅니다.",
        acceptance: ["검색어 입력", "일치 결과", "미일치 결과", "검색 기록 확인"] };
      phases[0].changes = [{ id: "query", reason: "검색어를 확인합니다." }];
      for (const phase of phases) {
        phase.insight = "검색 결과를 비교합니다.";
        phase.acceptance = ["검색 확인"];
      }
    }
    if (kind !== "pr") phases[1].changes = [{ id: "photo", reason: "로컬 확인" }];
    const folder = join(root, id);
    await mkdir(folder);
    await json(join(folder, "worldmap-task.json"), task);
    for (const [index, phase] of task.phases.entries()) await json(join(folder, phase.file), phases[index]);
    return { folder, task, phases };
  }
  const read = taskId => ok("read_task", { taskId });
  const input = plan => ({ taskId: plan.task.id, closureVersion: plan.closureVersion, requestId: uuid() });
  const result = operation => until(() => ok("get_operation_status", { operationId: operation.operationId }),
    item => ["succeeded", "failed"].includes(item.status), "종료 결과 확인");
  const prepare = async plan => {
    const operation = await ok("prepare_task", { requestId: uuid(), taskId: plan.task.id, planVersion: plan.planVersion, target: "task" });
    const ready = await result(operation);
    assert.equal(ready.status, "succeeded", JSON.stringify(ready));
    return ready.result.worktrees[0].path;
  };
  const listed = (tab, title) => tab.locator("details.task-folder").filter({ hasText: title });
  const verify = (path, args) => execFileSync("git", ["-C", path, "--no-optional-locks", ...args]);

  const code = await add("verified-code", "code");
  const cancelled = await add("dirty-worktree", "cancel");
  const pending = await add("pending-pr", "pr");
  const report = await add("report-only", "report");
  const empty = await add("no-worktree", "code");
  const untouched = join(empty.folder, "photos");
  await writeFile(untouched, "작업 공간 자리에 있는 기존 파일\n");
  const dirtyPlan = await read(cancelled.task.id);
  const codePlan = await read(code.task.id);
  const initialReportPlan = await read(report.task.id);
  assert.match(initialReportPlan.closureVersion, /^[a-f0-9]{64}$/);
  assert.equal(initialReportPlan.planVersion, undefined);
  const checkout = await prepare(codePlan);
  const dirtyTree = await prepare(dirtyPlan);
  await writeFile(join(checkout, "main.ts"), "export const verified = 42;\n");
  git(checkout, "add", "main.ts");
  git(checkout, "-c", "commit.gpgsign=false", "commit", "-qm", "Verified local result");
  execFileSync(process.execPath, ["-e", "const assert=require('node:assert/strict');const fs=require('node:fs');assert.match(fs.readFileSync('main.ts','utf8'), /verified = 42/);"], { cwd: checkout });
  const commit = git(checkout, "rev-parse", "HEAD");
  const verification = JSON.stringify({ head: commit, checks: [{ name: "로컬 결과 확인", exitCode: 0 }] });
  await writeFile(join(code.folder, "checks.json"), verification);
  const artifact = { kind: "commits", worktrees: [{ path: checkout, commit, verification: { path: "checks.json", sha256: sha(verification) } }] };
  const pendingRejected = await call("complete_local_task", { ...link, ...input(await read(pending.task.id)), result: artifact });
  assert.equal(pendingRejected.isError, true);
  assert.match(pendingRejected.structuredContent.error, /PR 마무리/);
  const denied = await browserCall("cancel_local_task", { ...otherLink, ...input(dirtyPlan) });
  assert.equal(denied.isError, true);
  assert.equal(await exists(records), false);
  await listed(second, cancelled.task.title).waitFor();

  await writeFile(join(checkout, "main.ts"), "export const verified = 43;\n");
  const rejected = await result(await ok("complete_local_task", { ...input(codePlan), result: artifact }));
  assert.equal(rejected.status, "failed");
  assert.match(rejected.error, /검사 뒤 Worktree/);
  assert.equal(await readFile(join(checkout, "main.ts"), "utf8"), "export const verified = 43;\n");
  await writeFile(join(checkout, "main.ts"), "export const verified = 42;\n");
  const completed = await result(await ok("complete_local_task", { ...input(codePlan), result: artifact }));
  assert.equal(completed.status, "succeeded", JSON.stringify(completed));
  assert.equal(completed.result.outcome, "completed");
  assert.equal(git(checkout, "rev-parse", "HEAD"), commit);
  for (const tab of [page, second]) await listed(tab, code.task.title).waitFor({ state: "detached" });

  const reportBody = "사진 검색 결과 확인.\n";
  await writeFile(join(report.folder, "report.md"), reportBody);
  const evidence = { kind: "report", acceptance: report.task.review.acceptance,
    report: { path: "report.md", sha256: sha(reportBody) } };
  await json(join(report.folder, report.task.phases[0].file), { ...report.phases[0], summary: "새 검토 범위" });
  const stale = await call("complete_local_task", { ...link, ...input(initialReportPlan), result: evidence });
  assert.equal(stale.isError, true);
  assert.match(stale.structuredContent.error, /계획이 바뀌었습니다/);
  const reportPlan = await read(report.task.id);
  for (const acceptance of [evidence.acceptance.slice(0, 3), [...evidence.acceptance].reverse()]) {
    const incomplete = await result(await ok("complete_local_task", { ...input(reportPlan), result: { ...evidence, acceptance } }));
    assert.equal(incomplete.status, "failed");
    assert.match(incomplete.error, /완료 기준/);
  }
  const bad = await result(await ok("complete_local_task", { ...input(reportPlan), result: { ...evidence,
    report: { ...evidence.report, sha256: "0".repeat(64) } } }));
  assert.equal(bad.status, "failed");
  assert.equal((await result(await ok("complete_local_task", { ...input(reportPlan), result: evidence }))).status, "succeeded");
  assert.equal(await readFile(join(report.folder, "report.md"), "utf8"), reportBody);

  await writeFile(join(dirtyTree, "main.ts"), "export const staged = 1;\n");
  git(dirtyTree, "add", "main.ts");
  await writeFile(join(dirtyTree, "main.ts"), "export const unstaged = 2;\n");
  await writeFile(join(dirtyTree, "untracked.txt"), "미추적 변경\n");
  const exclude = git(dirtyTree, "rev-parse", "--path-format=absolute", "--git-path", "info/exclude");
  await writeFile(exclude, "ignored.txt\n");
  await writeFile(join(dirtyTree, "ignored.txt"), "무시 파일\n");
  const index = git(dirtyTree, "rev-parse", "--path-format=absolute", "--git-path", "index");
  const treeFiles = [index, join(dirtyTree, "main.ts"), join(dirtyTree, "untracked.txt"), join(dirtyTree, "ignored.txt"),
    join(cancelled.folder, "worldmap-task.json"), join(cancelled.folder, cancelled.task.phases[0].file)];
  const snapshot = async () => ({ files: await Promise.all(treeFiles.map(path => readFile(path))),
    status: verify(dirtyTree, ["status", "--porcelain", "--untracked-files=all", "--ignored"]),
    head: git(dirtyTree, "rev-parse", "HEAD"), branch: git(dirtyTree, "branch", "--show-current") });
  const before = await snapshot();
  const request = input(dirtyPlan);
  const [first, replay] = await Promise.all([ok("cancel_local_task", request), ok("cancel_local_task", request)]);
  assert.equal(first.operationId, replay.operationId);
  const closed = await result(first);
  assert.equal(closed.status, "succeeded", JSON.stringify(closed));
  assert.deepEqual(closed.result.worktrees, [dirtyTree]);
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual(await read(cancelled.task.id), { status: "not_found" });
  for (const tab of [page, second]) {
    await listed(tab, cancelled.task.title).waitFor({ state: "detached" });
    await listed(tab, pending.task.title).waitFor();
    assert.equal(await tab.locator(".mcp-operation-panel").isVisible(), false);
  }
  const emptyResult = await result(await ok("cancel_local_task", input(await read(empty.task.id))));
  assert.equal(emptyResult.status, "succeeded", JSON.stringify(emptyResult));
  assert.deepEqual(emptyResult.result.worktrees, []);
  assert.equal(await exists(join(empty.folder, "worldmap-task.json")), true);
  assert.equal(await readFile(untouched, "utf8"), "작업 공간 자리에 있는 기존 파일\n");
  assert.equal((await readdir(records)).length, 4);

  await f.stop();
  const reopened = await f.start();
  await second.goto(reopened);
  await second.getByRole("tab", { name: "진행 중 작업" }).click();
  await listed(second, pending.task.title).waitFor();
  for (const original of [code, cancelled, report, empty]) {
    assert.equal(await listed(second, original.task.title).count(), 0);
    assert.deepEqual(await read(original.task.id), { status: "not_found" });
  }
  assert.deepEqual(await snapshot(), before);
});

test("로컬 결과 검증 도중 계획이 바뀌면 종료를 기록하지 않는다", async t => {
  const config = await realpath(await mkdtemp(join(tmpdir(), "worldmap-local-closure-")));
  t.after(() => rm(config, { recursive: true, force: true }));
  const original = "검색 결과가 표시됐습니다.\n";
  await writeFile(join(config, "report.md"), original);
  const closureVersion = "1".repeat(64);
  const approval = { taskId: "report", taskKey: "local-report", closureVersion, result: { kind: "report",
    report: { path: "report.md", sha256: createHash("sha256").update(original).digest("hex") }, acceptance: ["결과 표시"] } };
  let reads = 0;
  const catalog = {
    localClosure() {
      return { id: approval.taskId, key: approval.taskKey, folder: config, phaseIds: [], linkedPulls: [],
        acceptance: ["결과 표시"], version: ++reads === 3 ? "2".repeat(64) : closureVersion };
    },
    removeLocallyClosed() { assert.fail("변경된 계획의 작업이 종료됐습니다."); },
  };
  await assert.rejects(closeLocalTask(config, catalog, "complete_local_task", uuid(), approval,
    () => assert.fail("보고서 작업에 Worktree가 없습니다."), async () => false, async () => false), /계획이 바뀌었습니다/);
  assert.deepEqual(await readdir(join(config, "local-task-closure")), []);
  assert.equal(await readFile(join(config, "report.md"), "utf8"), original);
});

test("로컬 완료의 최종 계획 확인 중 Git 상태가 바뀌면 종료를 기록하지 않는다", async t => {
  const config = await realpath(await mkdtemp(join(tmpdir(), "worldmap-local-closure-")));
  t.after(() => rm(config, { recursive: true, force: true }));
  git(config, "init", "-qb", "main");
  const source = "export const before = 1;\n";
  await writeFile(join(config, "local.ts"), source);
  git(config, "add", "local.ts");
  git(config, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "core.hooksPath=/dev/null",
    "-c", "commit.gpgsign=false", "commit", "-qm", "Fixture");
  const commit = git(config, "rev-parse", "HEAD");
  const tree = join(config, "worktree");
  git(config, "worktree", "add", "-qb", "codex/local", tree);
  const record = JSON.stringify({ head: commit, checks: [{ name: "로컬 검사", exitCode: 0 }] });
  await writeFile(join(config, "checks.json"), record);
  const closureVersion = "1".repeat(64);
  const approval = { taskId: "code", taskKey: "local-code", closureVersion, result: { kind: "commits",
    worktrees: [{ path: tree, commit, verification: { path: "checks.json", sha256: createHash("sha256").update(record).digest("hex") } }] } };
  const changed = source + "// 검사 이후 수정\n";
  let reads = 0;
  const catalog = {
    async localClosure() {
      if (++reads === 3) await writeFile(join(tree, "local.ts"), changed);
      return { id: approval.taskId, key: approval.taskKey, folder: config, phaseIds: [], linkedPulls: [],
        version: closureVersion, preparation: { targets: [{ path: "worktree", repositoryId: "test" }] } };
    },
    removeLocallyClosed() {},
  };
  await assert.rejects(closeLocalTask(config, catalog, "complete_local_task", uuid(), approval,
    async () => ({ status: "ready" }), async () => false, async () => true), /검사 뒤 Worktree/);
  assert.deepEqual(await readdir(join(config, "local-task-closure")), []);
  assert.equal(await readFile(join(tree, "local.ts"), "utf8"), changed);
});

test("앱 공통 MCP가 꺼진 프로젝트를 열고 URL 저장소를 같은 지도에 한 번만 추가한다",
  { timeout: 60_000 }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "worldmap-mcp-start-")));
    const temp = join(root, "temp");
    const plain = join(root, "plain");
    const empty = join(root, "empty");
    const plainGitCalls = join(root, "plain-git-calls");
    const source = join(root, "remote");
    const untouched = join(root, "untouched");
    const manualSource = join(root, "manual-source");
    const stale = join(root, "stale");
    let secondary;
    let secondaryExit;
    let warmServer;
    let warmExit;
    let unrelated;
    const bin = join(root, "bin");
    const uses = join(root, "clone-requests");
    const remote = "https://github.com/worldmap-fixture/extra.git";
    const gitBinary = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    await Promise.all([mkdir(temp), mkdir(plain), mkdir(empty), mkdir(source), mkdir(bin), mkdir(untouched), mkdir(stale),
      mkdir(manualSource), writeFile(uses, ""), writeFile(plainGitCalls, "")]);
    await writeFile(join(plain, "plain-project.ts"), "export function localFirstMap() { return currentFolder(); }\nfunction currentFolder() { return true; }\n");
    t.after(async () => {
      for (const [server, exit] of [[secondary, secondaryExit], [warmServer, warmExit]]) {
        if (server?.exitCode === null && server.signalCode === null) {
          server.kill("SIGTERM");
          await exit;
        }
      }
      if (unrelated?.listening) {
        const close = once(unrelated, "close");
        unrelated.close();
        await close;
      }
      for (const project of [temp, plain]) {
        const descriptor = await readFile(join(project, ".worldmap", "mcp", "server.json"), "utf8")
          .then(JSON.parse, () => undefined);
        if (!descriptor?.pid) continue;
        const address = `http://127.0.0.1:${descriptor.port}/`;
        if (await fetch(address, { method: "HEAD" }).then(r => r.headers.has("X-World-Map-Project"), () => false)) {
          process.kill(descriptor.pid, "SIGTERM");
          await until(() => fetch(address, { method: "HEAD" }).then(() => true, () => false), alive => !alive, "검증 서버 종료");
        }
      }
      await rm(root, { recursive: true, force: true });
    });
    for (const [folder, name] of [[temp, "local-first.ts"], [source, "remote-added.ts"], [manualSource, "manual.ts"]]) {
      git(folder, "init", "-qb", "main");
      await writeFile(join(folder, name), "export function worldMapFixture() { return 1; }\n");
      git(folder, "add", ".");
      git(folder, "-c", "user.name=World Map Test", "-c", "user.email=fixture@example.invalid",
        "-c", "commit.gpgsign=false", "commit", "-qm", "Initial");
    }
    await json(join(bin, "fixture.json"), { gitBinary, source, remote, uses, plain, plainGitCalls });
    await writeFile(join(bin, "git"), `#!/usr/bin/env node
const fs = require('node:fs');
const child = require('node:child_process');
const config = require('./fixture.json');
const args = process.argv.slice(2);
if (process.cwd() === config.plain || args.includes(config.plain)) {
  fs.appendFileSync(config.plainGitCalls, JSON.stringify(args) + '\\n');
}
if (args.includes('clone') && args.at(-2) === config.remote) {
  const destination = args.at(-1);
  fs.appendFileSync(config.uses, config.remote + '\\n');
  child.execFileSync(config.gitBinary, ['clone', '--quiet', '--no-local', '--no-checkout', '--', config.source, destination], {
    env: { ...process.env, GIT_ALLOW_PROTOCOL: 'file' },
  });
  child.execFileSync(config.gitBinary, ['-C', destination, 'remote', 'set-url', 'origin', config.remote]);
} else {
  const result = child.spawnSync(config.gitBinary, args, { stdio: 'inherit' });
  process.exitCode = result.status ?? 1;
}
`, { mode: 0o700 });
    const env = { ...process.env, PATH: bin + delimiter + process.env.PATH };
    async function mcp(args) {
      const client = new Client({ name: "world-map-project-start", version: "1" });
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [command, "mcp", ...args], env, stderr: "pipe" }));
      t.after(() => client.close());
      return client;
    }
    const [shared, fixed] = await Promise.all([mcp([]), mcp(["--project", temp])]);
    assert.ok((await shared.listTools()).tools.every(tool => tool.inputSchema.required.includes("projectPath")));
    assert.ok((await fixed.listTools()).tools.every(tool => !tool.inputSchema.required.includes("projectPath")));
    const call = (client, name, args) => client.callTool({ name, arguments: args });
    async function ok(client, name, args) {
      const reply = await call(client, name, args);
      assert.notEqual(reply.isError, true, JSON.stringify(reply));
      return reply.structuredContent;
    }
    assert.equal((await call(shared, "open_world_map", { requestId: uuid() })).isError, true);
    assert.equal((await call(fixed, "open_world_map", { requestId: uuid(), projectPath: plain })).isError, true);
    const open = { projectPath: temp, requestId: uuid() };
    const [launch, parallel] = await Promise.all([
      ok(shared, "open_world_map", open),
      ok(fixed, "open_world_map", { requestId: uuid() }),
    ]);
    assert.equal(new URL(launch.url).origin, new URL(parallel.url).origin);
    assert.equal((await readFile(join(temp, ".worldmap", "repository.json"), "utf8").then(JSON.parse)).path, temp);

    const browser = await chromium.launch({ channel: "chrome" });
    t.after(() => browser.close());
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(launch.url);
    const connected = await until(() => ok(shared, "open_world_map", open), result => result.status === "connected", "서버 자동 실행과 탭 연결");
    assert.equal(connected.connectionId, launch.connectionId);
    await page.waitForURL("**/#wmView=" + connected.viewId);
    const address = page.url();
    const codeGraph = page.getByRole("region", { name: "코드 그래프" });
    await codeGraph.getByRole("button", { name: "local-first.ts", exact: true }).waitFor();
    const target = { projectPath: temp, connectionId: connected.connectionId };
    const misbound = await call(shared, "open_world_map", { ...target, projectPath: untouched, requestId: uuid() });
    assert.equal(misbound.isError, true);
    assert.equal((await call(shared, "open_world_map", { projectPath: untouched })).isError, true);
    assert.equal(await exists(join(untouched, ".worldmap")), false);

    const received = [];
    unrelated = createServer((request, response) => {
      received.push({ method: request.method, authentication: request.headers.authorization });
      response.setHeader("X-World-Map-Project", "unrelated-project");
      response.end();
    });
    unrelated.listen(0, "127.0.0.1");
    await once(unrelated, "listening");
    const staleConfig = join(stale, ".worldmap", "mcp");
    await mkdir(staleConfig, { recursive: true });
    await json(join(staleConfig, "server.json"), { port: unrelated.address().port, secret: "a".repeat(64), pid: process.pid });
    const badPort = await call(shared, "add_repository", { ...target, projectPath: stale, url: remote, requestId: uuid() });
    assert.equal(badPort.isError, true);
    assert.deepEqual(received, [{ method: "HEAD", authentication: undefined }]);
    assert.equal(remoteRepositoryUrl("ssh://ssh-host/team/repo.git").url, "ssh://ssh-host/team/repo.git");

    secondary = spawn(process.execPath, [serverEntry], { cwd: temp, env, stdio: ["ignore", "pipe", "pipe"] });
    secondaryExit = once(secondary, "exit");
    secondary.stderr.resume();
    const secondaryLines = createInterface({ input: secondary.stdout });
    const [secondaryLine] = await once(secondaryLines, "line", { signal: AbortSignal.timeout(10_000) });
    const manualAddress = secondaryLine.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    assert.ok(manualAddress, secondaryLine);
    assert.notEqual(manualAddress, new URL(address).origin);
    const cachedPort = await readFile(join(temp, ".worldmap", "browser-port"), "utf8");
    assert.equal(cachedPort.trim(), new URL(address).port);
    const add = { ...target, requestId: uuid(), url: remote };
    const invalid = await call(shared, "add_repository", { ...add, url: "file:///tmp/another-repository" });
    assert.equal(invalid.isError, true);
    const accepted = await ok(shared, "add_repository", add);
    const again = await ok(shared, "add_repository", add);
    assert.equal(again.operationId, accepted.operationId);
    const status = operationId => ok(shared, "get_operation_status", { ...target, operationId });
    const first = await until(() => status(accepted.operationId), operation => operation.status !== "running", "원격 저장소 첫 지도", 20_000);
    assert.equal(first.status, "succeeded", JSON.stringify(first));
    assert.equal(first.result.existing, false);
    assert.ok(first.result.path.startsWith(join(temp, ".worldmap", "repositories") + "/"));
    await codeGraph.getByRole("button", { name: "remote-added.ts", exact: true }).waitFor();
    assert.ok(await codeGraph.getByRole("button", { name: "local-first.ts", exact: true }).isVisible());
    await page.getByText("저장소를 지도에 추가했습니다.", { exact: true }).waitFor();
    assert.equal(page.url(), address);
    assert.equal(context.pages().length, 1);

    const duplicate = await ok(shared, "add_repository", { ...add, requestId: uuid(), url: remote.replace("/extra.git", "/Extra") });
    const reused = await until(() => status(duplicate.operationId), operation => operation.status !== "running", "같은 URL 재사용");
    assert.equal(reused.status, "succeeded", JSON.stringify(reused));
    assert.equal(reused.result.repositoryId, first.result.repositoryId);
    assert.equal(reused.result.reused, true);
    assert.equal(await readFile(uses, "utf8"), remote + "\n");
    assert.equal((await readFile(join(temp, ".worldmap", "repository.json"), "utf8").then(JSON.parse)).repositories.length, 2);
    const manual = await fetch(manualAddress + "/api/repository", { method: "POST",
      headers: { Origin: manualAddress, "Content-Type": "application/json" }, body: JSON.stringify({ path: manualSource }) });
    assert.equal(manual.status, 201);
    const registration = await readFile(join(temp, ".worldmap", "repository.json"), "utf8").then(JSON.parse);
    assert.deepEqual(new Set(registration.repositories.map(entry => entry.path)), new Set([temp, first.result.path, manualSource]));

    const plainRequest = { requestId: uuid(), projectPath: plain };
    const [plainOpen, repeatedOpen] = await Promise.all([
      ok(shared, "open_world_map", plainRequest), ok(shared, "open_world_map", plainRequest),
    ]);
    assert.equal(repeatedOpen.connectionId, plainOpen.connectionId);
    assert.notEqual(new URL(plainOpen.url).origin, new URL(launch.url).origin);
    const plainPage = await context.newPage();
    await plainPage.goto(plainOpen.url);
    const plainBound = await until(() => ok(shared, "open_world_map", plainRequest),
      result => result.status === "connected", "일반 폴더의 지도 탭 연결");
    await plainPage.waitForURL("**/#wmView=" + plainBound.viewId);
    const plainGraph = plainPage.getByRole("region", { name: "코드 그래프" });
    await plainGraph.getByRole("button", { name: "plain-project.ts", exact: true }).waitFor({ timeout: 8_000 });
    const group = await fetch(new URL("/api/group", plainOpen.url)).then(response => response.json());
    assert.equal(group.repositories[0].repository.path, plain);
    assert.ok(group.repositories[0].publication);
    assert.ok(group.repositories[0].graph.relations.some(relation => relation.kind === "calls" && relation.path === "plain-project.ts"));
    assert.equal(await exists(join(plain, ".git")), false);
    assert.equal(await readFile(plainGitCalls, "utf8"), "");

    const plainTarget = { projectPath: plain, connectionId: plainBound.connectionId };
    const plainTask = draft("a".repeat(40));
    plainTask.task.workspaces[0].repositoryId = group.repositories[0].repository.id;
    plainTask.phases[1].changes = [{ id: "plain-source", reason: "일반 폴더 작업 공간 확인" }];
    const noSelection = await ok(shared, "read_selected_task", plainTarget);
    const created = await ok(shared, "create_task_plan", { ...plainTarget, selectionRevision: noSelection.selectionRevision, ...plainTask });
    await plainPage.getByRole("tab", { name: "진행 중 작업" }).click();
    const taskFolder = plainPage.locator("details.task-folder").filter({ hasText: plainTask.task.title });
    const phase = taskFolder.getByRole("button", { name: plainTask.task.phases[1].title, exact: true });
    await taskFolder.waitFor();
    if (!await phase.isVisible()) await taskFolder.locator(":scope > summary").click();
    await phase.click();
    const selected = await until(() => ok(shared, "read_selected_task", plainTarget),
      result => result.selected?.phaseId === "phase-2", "일반 폴더의 2단계 선택");
    const preparation = await ok(shared, "prepare_task", { ...plainTarget, requestId: uuid(),
      selectionRevision: selected.selectionRevision, taskId: plainTask.task.id, phaseId: "phase-2", planVersion: selected.selected.planVersion });
    assert.equal(await readFile(plainGitCalls, "utf8"), "");
    await plainPage.getByRole("button", { name: "실행 승인" }).click();
    const denied = await until(() => ok(shared, "get_operation_status", { ...plainTarget, operationId: preparation.operationId }),
      result => result.status === "failed", "승인 뒤 Git 저장소 확인");
    assert.match(denied.error, /기준 커밋과 작업 공간 경로/);
    const gitCalls = (await readFile(plainGitCalls, "utf8")).trim().split("\n").map(JSON.parse);
    assert.ok(gitCalls.some(args => args.includes("rev-parse") && args.includes("--show-toplevel")));
    assert.equal(gitCalls.some(args => args.includes("worktree") && args.includes("add")), false);
    assert.equal(await exists(join(created.taskFolder, plainTask.task.workspaces[0].path)), false);
    assert.equal(await exists(join(plain, ".git")), false);

    warmServer = spawn(process.execPath, [serverEntry], { cwd: empty, env, stdio: ["ignore", "pipe", "pipe"] });
    warmExit = once(warmServer, "exit");
    warmServer.stderr.resume();
    const warmLines = createInterface({ input: warmServer.stdout });
    const [warmLine] = await once(warmLines, "line", { signal: AbortSignal.timeout(10_000) });
    const warmAddress = warmLine.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    assert.ok(warmAddress, warmLine);
    const readEmpty = () => fetch(warmAddress + "/api/group").then(response => response.json());
    assert.deepEqual((await readEmpty()).repositories, []);
    const warmOpen = await ok(shared, "open_world_map", { requestId: uuid(), projectPath: empty });
    assert.equal(new URL(warmOpen.url).origin, warmAddress);
    const emptyGroup = await until(readEmpty, data => data.repositories[0]?.repository.status === "ready", "빈 프로젝트 첫 지도");
    assert.deepEqual(emptyGroup.repositories[0].graph.nodes, []);
    const warmPage = await context.newPage();
    await warmPage.goto(warmOpen.url);
    await writeFile(join(empty, "first-added.js"), "export function firstAdded() { return 2; }\n");
    await warmPage.getByRole("region", { name: "코드 그래프" })
      .getByRole("button", { name: "first-added.js", exact: true }).waitFor({ timeout: 8_000 });
    assert.equal(await exists(join(empty, ".git")), false);
    t.diagnostic("Git 초기화와 Git 명령 없이 일반 폴더의 TypeScript 파일 표시, 실행 중인 빈 폴더에 저장한 JavaScript 파일의 자동 표시를 확인했습니다.");
    const wrongProject = await call(shared, "read_selected_task", { ...target, projectPath: plain });
    assert.equal(wrongProject.isError, true);

    const descriptorPath = join(temp, ".worldmap", "mcp", "server.json");
    const initial = await readFile(descriptorPath, "utf8").then(JSON.parse);
    const projectId = createHash("sha256").update(temp).digest("hex");
    assert.ok(initial.run);
    try {
      for (const stale of [{ run: uuid() }, { run: undefined }, { run: undefined, pid: undefined }]) {
        await writeFinishFile(descriptorPath, { ...initial, ...stale, secret: "0".repeat(64) });
        assert.equal(await readyServer(temp, projectId), undefined);
      }
    } finally {
      await writeFinishFile(descriptorPath, initial);
    }
    assert.equal((await readyServer(temp, projectId))?.pid, initial.pid);
    process.kill(initial.pid, "SIGTERM");
    await until(() => {
      try { process.kill(initial.pid, 0); return true; }
      catch (error) {
        if (error.code !== "ESRCH") throw error;
        return false;
      }
    }, running => !running, "검증 프로젝트 서버 종료");
    const badReuse = await call(shared, "open_world_map", {
      projectPath: temp, requestId: uuid(), reuseViewId: connected.viewId,
    });
    assert.equal(badReuse.isError, true);
    assert.equal((await readFile(descriptorPath, "utf8").then(JSON.parse)).pid, initial.pid);
    const resumed = await ok(shared, "open_world_map", { ...target, requestId: uuid() });
    assert.equal(resumed.url, address);
    assert.notEqual((await readFile(descriptorPath, "utf8").then(JSON.parse)).pid, initial.pid);
  });
