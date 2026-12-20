import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium } from "playwright-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { taskThreadFileName } from "../dist/tasks.js";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../scripts/world-map.mjs", import.meta.url));
const finish = new URL("../dist/finish-pr.js", import.meta.url).href;
const serverEntry = fileURLToPath(new URL("../dist/server.js", import.meta.url));
const driver = fileURLToPath(new URL("./support/finish-pr-github.mjs", import.meta.url));
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
const exists = path => access(path).then(() => true, () => false);
const json = async (path, data) => writeFile(path, JSON.stringify(data));

async function until(read, match, message, timeout = 12000) {
  const end = Date.now() + timeout;
  let value;
  do {
    value = await read();
    if (match(value)) return value;
    await pause(65);
  } while (Date.now() < end);
  assert.fail(message + " " + JSON.stringify(value));
}

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(process.env.WORLDMAP_FINISH_TEST_ROOT ?? tmpdir(), "worldmap-finish-pr-")));
  const project = join(root, "map");
  const config = join(project, ".worldmap");
  const task = join(config, "tasks", "photo-work");
  const repository = join(root, "repo");
  const worktree = join(task, "photos");
  const bare = join(root, "remote.git");
  const bin = join(root, "bin");
  const pulls = join(root, "pulls.json");
  const calls = join(root, "calls");
  const review = join(task, "worldmap-pr-review.json");
  const name = "worldmap-fixture/photos";
  const remote = "https://github.com/" + name + ".git";
  await Promise.all([mkdir(task, { recursive: true }), mkdir(repository), mkdir(bin), writeFile(calls, "")]);
  git(repository, "init", "-q", "-b", "main");
  git(repository, "config", "user.name", "World Map Test");
  git(repository, "config", "user.email", "test@example.invalid");
  await writeFile(join(repository, "Photo.swift"), "func initialPhoto() -> Int { return 0 }\n");
  git(repository, "add", "Photo.swift");
  git(repository, "commit", "-qm", "Initial");
  const base = git(repository, "rev-parse", "HEAD");
  git(root, "clone", "--bare", "--quiet", repository, bare);
  git(repository, "remote", "add", "origin", remote);
  git(repository, "config", "url." + bare + ".insteadOf", remote);
  await json(join(config, "repository.json"), { id: "photos", path: repository, remote: { repository: name, branch: "main" } });
  await json(join(task, "worldmap-task.json"), {
    schemaVersion: 2, id: "photo", title: "사진 업로드 마무리",
    workspaces: [{ id: "photos", repositoryId: "photos", path: "photos" }],
    implementation: [{ workspace: "photos", baseCommit: base }],
    phases: [{ id: "upload", title: "업로드 처리", file: "worldmap-plan-upload.json" }],
    review: { change: "업로드 흐름 추가", approach: { technology: "Swift", method: "로컬 PR", reason: "격리 검증" },
      examples: ["공유 worktree"], acceptance: ["두 PR 병합과 정리"] },
  });
  await json(join(task, "worldmap-plan-upload.json"), { id: "upload", summary: "공유 작업 공간",
    changes: [42, 43].map(number => ({ id: "photo-" + number, reason: "업로드 흐름", pullRequests: [{ repository: name, number }] })) });
  await writeFile(join(bin, "gh"), "#!/bin/sh\nexec \"$TEST_NODE\" \"$TEST_DRIVER\" \"$@\"\n", { mode: 0o700 });
  const env = { ...process.env, PATH: bin + delimiter + process.env.PATH, TEST_NODE: process.execPath,
    TEST_DRIVER: driver, TEST_PULLS: pulls, TEST_CALLS: calls, TEST_REMOTE: bare };
  let server, stopped;
  let url;
  async function start() {
    server = spawn(process.execPath, [serverEntry], { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] });
    stopped = once(server, "exit");
    const output = createInterface({ input: server.stdout });
    let errors = "";
    server.stderr.on("data", data => { errors += data; });
    url = await Promise.race([
      once(output, "line", { signal: AbortSignal.timeout(10000) }).then(([line]) => line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]),
      stopped.then(() => assert.fail(errors)),
    ]);
    assert.ok(url, errors);
  }
  async function stop() {
    if (server?.exitCode === null && server.signalCode === null) {
      server.kill("SIGTERM");
      await stopped;
    }
  }
  t.after(async () => {
    await stop();
    if (process.env.WORLDMAP_FINISH_TEST_ROOT) t.diagnostic(root);
    else await rm(root, { recursive: true, force: true });
  });
  await start();
  const setup = "/api/task-preparation?task=photo-work&id=photo";
  const { planVersion } = await fetch(url + setup).then(response => response.json());
  const prepared = await fetch(url + setup, { method: "POST", headers: { Origin: url, "Content-Type": "application/json" },
    body: JSON.stringify({ planVersion }) });
  assert.equal(prepared.status, 202);
  await until(() => fetch(url + setup).then(response => response.json()), value => value.status === "ready", "worktree 준비");

  const states = {};
  for (const number of [42, 43]) {
    await writeFile(join(worktree, "Photo" + number + ".swift"), "func finishedPhoto" + number + "() -> Int { return 1 }\n");
    git(worktree, "add", ".");
    git(worktree, "commit", "-qm", "Photo " + number);
    states[number] = { head: git(worktree, "rev-parse", "HEAD") };
    git(worktree, "push", "-q", bare, "HEAD:refs/heads/fixture-" + number);
  }
  const head1 = states[42].head, head2 = states[43].head;
  await json(pulls, states);
  const approve = base => json(review, { schemaVersion: 2, planVersion, reviews: [42, 43].map(number => ({
    repository: name, number, head: states[number].head, base, baseRef: "main", status: "pass",
  })) });
  await approve(base);
  const command = (number, head = states[number].head, wait, interruptAt) => {
    const args = ["--project", project, "--task", "photo", "--pr", name + "#" + number,
      "--plan-version", planVersion, "--expected-head", head, "--merge-method", "squash"];
    const hook = interruptAt ? [
      'import fs from "node:fs/promises"; import { syncBuiltinESMExports } from "node:module";',
      interruptAt === "files" ?
        'const rename = fs.rename; fs.rename = async (src, dst) => { await rename(src, dst); if (dst.includes("/remote-completion/") && JSON.parse(await fs.readFile(dst, "utf8")).state === "files") process.kill(process.pid, "SIGTERM"); };' :
      interruptAt === "phase" ?
        'const unlink = fs.unlink; fs.unlink = async (path) => { await unlink(path); if (path.endsWith("/worldmap-plan-upload.json")) process.kill(process.pid, "SIGTERM"); };' :
        'const rename = fs.rename; fs.rename = async (src, dst) => { await rename(src, dst); if (dst.endsWith("/state.json") && JSON.parse(await fs.readFile(dst, "utf8")).state === "completed") process.kill(process.pid, "SIGTERM"); };',
      'syncBuiltinESMExports();',
    ].join(" ") : "";
    const argv = wait === undefined ? [cli, "finish-pr", ...args] : [
      "--input-type=module", "-e", hook + " const { finishPr } = await import(" + JSON.stringify(finish) +
      "); await finishPr(process.argv.slice(1), " + wait + ");", "--", ...args,
    ];
    return exec(process.execPath, argv, { cwd: project, env, timeout: 30000 }).then(result => JSON.parse(result.stdout));
  };
  return { project, config, task, worktree, bare, calls, states, pulls, head1, head2, approve,
    start, stop, command, url: () => url };
}

async function writeHistory(task) {
  const references = [undefined, "upload"].map((phaseId, index) => ({
    phaseId, name: taskThreadFileName("photo", phaseId),
    text: JSON.stringify({ threadId: `00000000-0000-4000-8000-00000000000${index}` }) + "\n",
  }));
  for (const reference of references) await writeFile(join(task, reference.name), reference.text);
  return references;
}

async function checkHistory(task, references) {
  for (const reference of references) {
    assert.equal(await readFile(join(task, reference.name), "utf8"), reference.text);
  }
}

test("finish-pr이 기본 World Map에서 공유 PR 두 개를 마무리하고 임시 기록을 지운다", { timeout: 55000 }, async t => {
  const f = await fixture(t);
  const history = await writeHistory(f.task);
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(f.url());
  await page.getByRole("tab", { name: "진행 중 작업" }).click({ timeout: 6000 });
  f.states[42].noRequiredChecks = true;
  await json(f.pulls, f.states);
  const first = await f.command(42);
  assert.deepEqual(first, { status: "pending", merged: 1, required: 2 });
  assert.equal(git(f.bare, "rev-parse", "main"), f.head1);
  await access(f.worktree);
  await page.getByText("1/2 병합", { exact: true }).waitFor({ timeout: 8000 });
  await assert.rejects(f.command(43), error => error.stderr.includes("기준 브랜치"));
  assert.equal(git(f.bare, "rev-parse", "main"), f.head1);
  await f.approve(f.head1);
  const second = await f.command(43);
  assert.deepEqual(second, { status: "completed", merged: 2, required: 2 });
  await page.getByText("완료한 작업: 사진 업로드 마무리", { exact: true }).waitFor({ timeout: 8000 });
  assert.equal(git(f.bare, "rev-parse", "main"), f.head2);
  assert.equal(await exists(f.worktree), false);
  assert.equal(await exists(join(f.task, "worldmap-task.json")), false);
  assert.equal(await exists(join(f.task, "worldmap-plan-upload.json")), false);
  assert.deepEqual(await readdir(join(f.config, "finish-pr")), []);
  await checkHistory(f.task, history);
  if (process.env.WORLDMAP_FINISH_SCREENSHOT) {
    await page.screenshot({ path: process.env.WORLDMAP_FINISH_SCREENSHOT });
  }
});

test("검사 후 head가 바뀌면 finish-pr이 병합을 중지한다", { timeout: 25000 }, async t => {
  const f = await fixture(t);
  f.states[42].next = f.head2;
  await json(f.pulls, f.states);
  await assert.rejects(f.command(42), error => error.stderr.includes("승인한 커밋"));
  assert.equal(await exists(f.worktree), true);
  assert.equal((await readFile(f.calls, "utf8")).includes('"merge"'), false);
});

test("병합 직후 종료와 지도 서버 중단 뒤 finish-pr이 병합을 반복하지 않고 이어간다", { timeout: 45000 }, async t => {
  const f = await fixture(t);
  f.states[42].interrupt = true;
  await json(f.pulls, f.states);
  await assert.rejects(f.command(42), error => error.signal === "SIGTERM");
  assert.equal(git(f.bare, "rev-parse", "main"), f.head1);
  assert.equal((await f.command(42)).merged, 1);
  await f.approve(f.head1);
  await f.stop();
  assert.equal((await f.command(43, f.head2, 250)).status, "pending");
  await access(f.worktree);
  await access(join(f.task, "worldmap-task.json"));
  await f.start();
  assert.equal((await f.command(43)).status, "completed");
  assert.equal(await exists(f.worktree), false);
  const mergeCalls = (await readFile(f.calls, "utf8")).trim().split("\n").map(JSON.parse).filter(([, action]) => action === "merge");
  assert.deepEqual(mergeCalls.map(([, , number]) => number), ["42", "43"]);
});

test("계획 삭제와 완료 반영 사이에 종료된 실행을 같은 호출로 마무리한다", { timeout: 40000 }, async t => {
  const f = await fixture(t);
  assert.equal((await f.command(42)).status, "pending");
  await f.approve(f.head1);
  await assert.rejects(f.command(43, f.head2, 8000, "ack"), error => error.signal === "SIGTERM");
  assert.equal(await exists(f.worktree), false);
  assert.equal(await exists(join(f.task, "worldmap-task.json")), false);
  assert.equal((await readdir(join(f.config, "finish-pr"))).length, 1);
  assert.equal((await f.command(43)).status, "completed");
  assert.deepEqual(await readdir(join(f.config, "finish-pr")), []);
  const merges = (await readFile(f.calls, "utf8")).trim().split("\n").map(JSON.parse).filter(([, action]) => action === "merge");
  assert.equal(merges.length, 2);
});

test("미커밋 파일이 저장된 worktree를 보존하고 정리만 재개한다", { timeout: 40000 }, async t => {
  const f = await fixture(t);
  assert.equal((await f.command(42)).status, "pending");
  await f.approve(f.head1);
  const local = join(f.worktree, "local-notes.txt");
  await writeFile(local, "보존할 로컬 파일\n");
  const delayed = await f.command(43, f.head2, 8000);
  assert.equal(delayed.status, "pending");
  assert.equal(delayed.merged, 2);
  assert.match(delayed.reason, /미커밋/);
  assert.equal(await readFile(local, "utf8"), "보존할 로컬 파일\n");
  await access(join(f.task, "worldmap-task.json"));
  await rm(local);
  assert.equal((await f.command(43)).status, "completed");
});

test("같은 PR 마무리를 동시에 호출해도 한 번만 병합한다", { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const outcomes = await Promise.allSettled([f.command(42), f.command(42)]);
  assert.ok(outcomes.some(x => x.status === "fulfilled" && x.value.merged === 1));
  for (const outcome of outcomes) {
    if (outcome.status === "rejected") assert.match(outcome.reason.stderr, /같은 작업에서/);
  }
  const merges = (await readFile(f.calls, "utf8")).trim().split("\n").map(JSON.parse).filter(([, action]) => action === "merge");
  assert.equal(merges.length, 1);
  await access(f.worktree);
});


test("세부 계획만 삭제된 중단 지점에서도 검증한 정리를 재개한다", { timeout: 40000 }, async t => {
  const f = await fixture(t);
  assert.equal((await f.command(42)).status, "pending");
  await f.approve(f.head1);
  await assert.rejects(f.command(43, f.head2, 8000, "phase"), error => error.signal === "SIGTERM");
  assert.equal(await exists(f.worktree), false);
  assert.equal(await exists(join(f.task, "worldmap-plan-upload.json")), false);
  await access(join(f.task, "worldmap-task.json"));
  assert.equal((await f.command(43)).status, "completed");
  assert.equal(await exists(join(f.task, "worldmap-task.json")), false);
  assert.deepEqual(await readdir(join(f.config, "finish-pr")), []);
});


test("필수 검사 실패를 검사 항목이 없는 PR로 처리하지 않는다", { timeout: 25000 }, async t => {
  const f = await fixture(t);
  f.states[42].checksFail = true;
  await json(f.pulls, f.states);
  await assert.rejects(f.command(42), error => error.stderr.includes("필수 검사의 통과"));
  assert.equal((await readFile(f.calls, "utf8")).includes('"merge"'), false);
  await access(f.worktree);
});


test("검토 뒤 계획이 바뀌면 이전 계획 버전으로 PR을 병합하지 않는다", { timeout: 25000 }, async t => {
  const f = await fixture(t);
  const file = join(f.task, "worldmap-plan-upload.json");
  const plan = JSON.parse(await readFile(file, "utf8"));
  await json(file, { ...plan, summary: "승인 뒤 바뀐 공유 작업" });
  await assert.rejects(f.command(42), error => error.stderr.includes("계획이나 연결된 PR이 바뀌었습니다"));
  assert.equal((await readFile(f.calls, "utf8")).includes('"merge"'), false);
  await access(f.worktree);
});

async function interruptedCleanup(f) {
  const history = await writeHistory(f.task);
  assert.equal((await f.command(42)).status, "pending");
  await f.approve(f.head1);
  await assert.rejects(f.command(43, f.head2, 8000, "files"), error => error.signal === "SIGTERM");
  const finishDirectory = join(f.config, "finish-pr");
  const [key] = await readdir(finishDirectory);
  const recovery = join(finishDirectory, key, "remote-completion");
  const [filename] = await readdir(recovery);
  const recordPath = join(recovery, filename);
  const record = JSON.parse(await readFile(recordPath, "utf8"));
  assert.equal(record.state, "files");
  assert.ok(record.removal.files.some(({ name }) => name === "worldmap-task.json"));
  for (const { name, phaseId, text } of history) {
    record.removal.files.unshift({ name, phaseId, digest: createHash("sha256").update(text).digest("hex") });
  }
  await json(recordPath, record);
  await checkHistory(f.task, history);
  await access(join(f.task, "worldmap-task.json"));

  return { history, finishDirectory, record, filename };
}

test("이전 PR 마무리 기록을 이어가도 상위와 단계의 대화 참조를 보존한다", { timeout: 40000 }, async t => {
  const f = await fixture(t);
  const { history, finishDirectory } = await interruptedCleanup(f);
  assert.equal((await f.command(43)).status, "completed");
  await checkHistory(f.task, history);
  assert.equal(await exists(join(f.task, "worldmap-task.json")), false);
  assert.equal(await exists(join(f.task, "worldmap-plan-upload.json")), false);
  assert.equal(await exists(f.worktree), false);
  assert.deepEqual(await readdir(finishDirectory), []);
  const merges = (await readFile(f.calls, "utf8")).trim().split("\n").map(JSON.parse).filter(([, action]) => action === "merge");
  assert.deepEqual(merges.map(([, , number]) => number), ["42", "43"]);
});

test("Codex에서 명시적으로 승인한 이전 자체 대화의 PR 정리만 재개한다", { timeout: 55000 }, async t => {
  const f = await fixture(t);
  const { history, finishDirectory, record, filename } = await interruptedCleanup(f);
  await f.stop();
  const legacy = join(f.config, "remote-completion");
  await mkdir(legacy);
  const saved = join(legacy, filename);
  await json(saved, record);
  // 이전 자체 대화에서는 같은 정리 자료를 프로젝트의 공용 기록 아래 저장했다.
  await rm(finishDirectory, { recursive: true });
  await f.start();
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());

  async function open(approval) {
    const page = await browser.newPage();
    const client = new Client({ name: "pr-cleanup-verification", version: "1.0.0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, "mcp",
      ...(approval === "codex" ? ["--approval", "codex"] : [])], cwd: f.project }));
    t.after(() => client.close());
    const names = (await client.listTools()).tools.map(tool => tool.name);
    assert.equal(names.includes("resume_pr_cleanup"), approval === "codex");
    const requestId = randomUUID();
    const start = await client.callTool({ name: "open_world_map", arguments: { projectPath: f.project, requestId } });
    assert.equal(start.isError, false);
    const { url, connectionId } = start.structuredContent;
    await page.goto(url);
    const call = (name, input) => client.callTool({ name, arguments: { projectPath: f.project, connectionId, ...(name === "open_world_map" ? { requestId } : {}), ...input } });
    await until(() => client.callTool({ name: "open_world_map", arguments: { projectPath: f.project, requestId } }),
      result => result.structuredContent?.status === "connected", "내장 지도 연결");
    return { call, page };
  }

  const browserConnection = await open("browser");
  assert.equal((await browserConnection.call("read_pr_cleanup", { taskId: "photo" })).isError, true);
  const { call, page } = await open("codex");
  await page.getByRole("tab", { name: "진행 중 작업" }).click();
  await page.getByText("사진 업로드 마무리", { exact: true }).waitFor();
  assert.equal((await call("read_selected_task", {})).structuredContent.selected, null);
  const read = await call("read_pr_cleanup", { taskId: "photo" });
  assert.equal(read.isError, false);
  assert.equal(read.structuredContent.status, "ready");
  const { resumeTarget } = read.structuredContent;
  assert.deepEqual(read.structuredContent.scopes[0].merged.map(item => item.commit), [f.head1, f.head2]);
  const mismatched = await call("resume_pr_cleanup", { ...resumeTarget, requestId: randomUUID(), cleanupVersion: "0".repeat(64) });
  assert.equal(mismatched.isError, true);
  await access(join(f.task, "worldmap-task.json"));
  await checkHistory(f.task, history);
  const reviewPath = join(f.task, "worldmap-pr-review.json");
  const review = JSON.parse(await readFile(reviewPath, "utf8"));
  const updatedReview = { ...review, schemaVersion: 3, issues: [{ id: "pending-photo-review",
    observation: "사진 정리 조건을 확인해야 합니다.", question: "이 기록을 정리해도 될까요?",
    pulls: [review.reviews[0]], evidence: [{ kind: "artifact", path: "evidence/pending.json" }] }] };
  await json(reviewPath, updatedReview);
  const blocked = await call("resume_pr_cleanup", { ...resumeTarget, requestId: randomUUID() });
  assert.equal(blocked.isError, false);
  const held = await until(() => call("get_operation_status", { operationId: blocked.structuredContent.operationId }),
    result => result.structuredContent?.status === "failed", "미해결 검토에 따른 정리 보류");
  assert.match(held.structuredContent.error, /미해결 PR 쟁점/);
  await access(join(f.task, "worldmap-task.json"));
  await checkHistory(f.task, history);
  await json(reviewPath, { ...updatedReview, issues: [] });
  const retried = await call("read_pr_cleanup", { taskId: "photo" });
  assert.equal(retried.structuredContent.status, "ready");
  const arguments_ = { ...retried.structuredContent.resumeTarget, requestId: randomUUID() };
  const start = await call("resume_pr_cleanup", arguments_);
  assert.equal(start.isError, false);
  const { operationId } = start.structuredContent;
  const status = await until(() => call("get_operation_status", { operationId }),
    result => ["succeeded", "failed"].includes(result.structuredContent?.status), "이전 PR 정리 재개");
  assert.equal(status.structuredContent.status, "succeeded", JSON.stringify(status.structuredContent));
  assert.equal(status.structuredContent.result.taskCompleted, true);
  assert.equal((await call("resume_pr_cleanup", arguments_)).structuredContent.operationId, operationId);
  await page.getByText("사진 업로드 마무리", { exact: true }).waitFor({ state: "hidden" });
  assert.equal(await page.getByRole("button", { name: "승인", exact: true }).count(), 0);
  await checkHistory(f.task, history);
  assert.equal((await readFile(saved, "utf8").then(JSON.parse)).state, "completed");
  assert.equal(await exists(f.worktree), false);
  const merges = (await readFile(f.calls, "utf8")).trim().split("\n").map(JSON.parse).filter(([, action]) => action === "merge");
  assert.deepEqual(merges.map(([, , number]) => number), ["42", "43"]);
});
