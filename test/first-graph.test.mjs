import assert from "node:assert/strict";
import { execFileSync, fork, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, statfs, symlink, unlink, writeFile } from "node:fs/promises";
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
import { RepositoryOverview } from "../dist/map-overview.js";
import { extractHttpFacts } from "../dist/http.js";
import { parsePhasePlan, parseTaskPlan, phaseOrder } from "../dist/plan.js";
import { createTaskPlan, openTaskCatalogAt } from "../dist/tasks.js";
import { issueCriteria } from "../dist/pr-review.js";
import { analyzeSwift, collectSwiftFacts, readSwiftDeclaration, resolveSwiftGraph } from "../dist/swift.js";
import { readGraph, readPublishedSource, writeGraph } from "../dist/database.js";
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
const pullCli = fileURLToPath(new URL("./support/remote-pull-cli.mjs", import.meta.url));

async function installPullCli(root, logging = "none") {
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  await writeFile(join(root, "bin", "gh"), "#!/bin/sh\nexec " + [process.execPath, pullCli, logging].map(quote).join(" ") +
    ' "$@"\n', { mode: 0o700 });
}

const gitEnvironment = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

function addRepository(url, path) {
  return execFileSync("npm", ["run", "--silent", "repo:add", "--", url, path], { encoding: "utf8", timeout: 12_000 });
}

async function showTasks(page) {
  await page.getByRole("tab", { name: "진행 중 작업" }).click();
}

function taskFolders(page, title) {
  return page.locator("#task-list .task-folder").filter({ has: page.getByText(title, { exact: true }) });
}

async function openTask(page, title) {
  const folder = taskFolders(page, title).first();
  const label = folder.locator(":scope > summary");
  await label.waitFor();
  await label.click();
}

async function trackPageTools(page) {
  await page.addInitScript(() => {
    window.testTools = new Map();
    Object.defineProperty(document, "modelContext", { value: { registerTool(tool) { window.testTools.set(tool.name, tool); } } });
  });
  return async (name, input = {}) => {
    await page.waitForFunction(name => window.testTools?.has(name), name);
    return page.evaluate(([name, input]) => window.testTools.get(name).execute(input), [name, input]);
  };
}

test("Codex 탭 도구가 새 계획과 선택한 단계, PR, 코드 흐름을 같은 탭에 연결한다", { timeout: 36_000 }, async t => {
  const { root, project, repository, after } = await makeFixture(t);
  const git = (...args) => execFileSync("git", ["-C", repository, ...args], { env: gitEnvironment, encoding: "utf8" }).trim();
  git("add", ".");
  git("-c", "user.name=World Map Test", "-c", "user.email=worldmap@example.invalid", "commit", "--quiet", "--no-gpg-sign", "-m", "검증 기준");
  const base = git("rev-parse", "HEAD");
  git("remote", "add", "origin", "https://github.com/team/fixture.git");
  const fixtureBin = join(root, "bin");
  await mkdir(fixtureBin);
  const pull = { number: 12, title: "접수 알림 검토", state: "OPEN", draft: false, headRefOid: base,
    baseSha: base, baseRefName: "main", url: "https://github.com/team/fixture/pull/12" };
  await writeFile(join(root, "pulls.json"), JSON.stringify({ 12: pull }));
  await installPullCli(root);
  const tasks = join(root, "tasks");
  await mkdir(tasks);
  const config = join(project, ".worldmap");
  await mkdir(config);
  await writeFile(join(config, "repository.json"), JSON.stringify({ id: "repo", path: repository }));
  const server = await startServer(project, {
    PATH: fixtureBin + ":" + process.env.PATH, WORLDMAP_PULL_FIXTURE_ROOT: root,
  }, ["--tasks-dir", tasks]);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8_000);
  const call = await trackPageTools(page);
  const decoded = response => JSON.parse(response.content[0].text);
  await page.goto(server.url);
  await showTasks(page);
  await page.getByText("진행 중 작업이 없습니다.").waitFor();
  assert.equal(await page.locator("#chat-toggle, #chat, #chat-form").count(), 0);
  await page.waitForFunction(() => window.testTools?.has("create_task_plan"));
  assert.equal(decoded(await call("read_selected_task")).selected, null);

  const { task, phase } = photoPlan();
  task.workspaces[0].repositoryId = "repo";
  task.implementation = [{ workspace: "app", baseCommit: base }];
  task.phases.push({ id: "receipt", title: "접수 알림", file: "worldmap-plan-receipt.json", dependsOn: [phase.id] });
  const receipt = {
    id: "receipt", summary: "src/photo.ts에서 접수 응답을 확인합니다.",
    changes: [{ id: "notify", reason: "202 응답에서만 알림을 표시합니다.", pullRequests: [{ repository: "team/fixture", number: 12 }] }],
    tests: [{ name: "접수 알림", steps: "202 응답을 반환합니다.", expected: "알림을 한 번 표시합니다." }],
  };
  const input = { task, phases: [phase, receipt] };
  const invalid = structuredClone(input);
  invalid.task.phases[1].dependsOn = ["missing"];
  assert.equal((await call("create_task_plan", invalid)).isError, true);
  assert.deepEqual(await readdir(tasks), []);
  const wrongProject = await page.request.post(server.url + "/api/tasks", {
    headers: { Origin: server.url, "X-World-Map-Project": "another-project" }, data: input,
  });
  assert.equal(wrongProject.status(), 409);
  assert.deepEqual(await readdir(tasks), []);

  const results = (await Promise.all([call("create_task_plan", input), call("create_task_plan", input)])).map(decoded);
  assert.deepEqual(results.map(result => result.created).sort(), [false, true]);
  const [{ key }] = results;
  assert.equal(results[1].key, key);
  await page.locator("#task-list").getByText(task.title, { exact: true }).waitFor();
  assert.deepEqual((await readdir(tasks)).filter(name => !name.startsWith(".")), [key]);
  assert.deepEqual(JSON.parse(await readFile(join(tasks, key, "worldmap-task.json"))), task);
  assert.deepEqual(JSON.parse(await readFile(join(tasks, key, "worldmap-plan-receipt.json"))), receipt);
  const changed = { ...input, task: { ...task, title: "다른 계획" } };
  assert.equal((await call("create_task_plan", changed)).isError, true);
  assert.deepEqual(JSON.parse(await readFile(join(tasks, key, "worldmap-task.json"))), task);
  await openTask(page, task.title);
  const commonScope = decoded(await call("read_selected_task")).selected;
  assert.equal(commonScope.scope, "task");
  assert.equal(commonScope.task.id, task.id);
  await page.locator("#task-list").getByText("접수 알림", { exact: true }).click();
  const receiptScope = decoded(await call("read_selected_task")).selected;
  assert.equal(receiptScope.scope, "phase");
  assert.equal(receiptScope.phaseId, receipt.id);
  assert.equal(receiptScope.phase.summary, receipt.summary);
  assert.deepEqual(receiptScope.phase.tests, receipt.tests);

  const reason = "접수 응답과 전송 실패의 표시를 구분해야 합니다.";
  await writeFile(join(tasks, key, "worldmap-pr-review.json"), JSON.stringify({ schemaVersion: 2,
    planVersion: commonScope.planVersion, reviews: [{ repository: "team/fixture", number: 12, head: base, base, baseRef: "main",
      status: "hold", reason, nextAction: "202 접수 알림을 확인합니다." }] }));
  await openTask(page, task.title);
  await page.getByRole("tab", { name: "PR 검토" }).click();
  await page.getByRole("heading", { name: pull.title }).click();
  const pullScope = decoded(await call("read_selected_pr")).selected;
  assert.equal(pullScope.task.id, task.id);
  assert.equal(pullScope.review.number, pull.number);
  assert.equal(pullScope.review.reason, reason);

  const from = { repository: "repo", path: callerPath, symbol: callerDeclaration, line: callerLine };
  const to = { repository: "repo", path: targetPath, symbol: policyDeclaration, line: targetLine };
  const title = "사진 업로드에서 크기 제한 검사로 이동";
  const flow = decoded(await call("show_code_flow", { title, start: from, segments: [{ kind: "call", from, to }] }));
  assert.equal(flow.title, title);
  assert.equal(flow.connections, 1);
  await page.getByRole("heading", { name: title, exact: true }).waitFor();
  assert.equal(decoded(await call("read_selected_task")).selected, null);
  assert.equal(decoded(await call("read_selected_pr")).selected, null);
});

async function approveTaskPlan(page, route, origin, planVersion) {
  const approved = await page.request.post(route, { headers: { Origin: origin }, data: { planVersion } });
  assert.equal(approved.status(), 202);
  const deadline = performance.now() + 8_000;
  while (performance.now() < deadline) {
    const response = await page.request.get(route);
    assert.equal(response.status(), 200);
    const result = await response.json();
    if (result.status === "ready") return;
    assert.notEqual(result.status, "failed", result.error);
    await wait(50);
  }
  assert.fail("작업 공간 준비 완료를 확인하지 못했습니다.");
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

async function clickMovingFolder(page, folder) {
  const dot = folder.locator(".map-dot");
  await dot.waitFor();
  const path = await folder.getAttribute("data-path");
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const bounds = await dot.boundingBox();
  await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await page.locator("#map-folder-path [aria-current]").getByText(basename(path), { exact: true }).waitFor();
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

function callEvidenceSources() {
  return new Map([
    ["Controllers/Sender.swift", [
      "protocol Uploading { func send() }",
      "enum gateway { static func send() {} }",
      "class Sender {",
      "    let gateway: any Uploading",
      ...Array.from({ length: 15 }, (_, index) => `    func helper${index}() {}`),
      "    func confirm() { schedule { [weak self] in self?.retry() } }",
      "    func retry() {",
      "        Task {",
      "            self.replay()",
      "            guard await self.probe() else { return }",
      "        }",
      "    }",
      "}", "",
    ].join("\n")],
    ["Controllers/Sender+Media.swift", [
      "extension Sender {",
      "    func replay() {",
      "        self",
      "            .probe()",
      "        gateway",
      "            .send()",
      "        hidden()",
      "        let unused = { self.probe() }",
      "        overloaded(value: 1)",
      "        let nestedUnused = { schedule { self.probe() } }",
      "        schedule { [value = self.cached()] in print(value) }",
      "    }",
      "    func probe() async -> Bool {",
      "        if let source = try? await loadSource() { return source.isReady }",
      "        return false",
      "    }",
      "    func overloaded(value: Int) {}",
      "    func overloaded(value: String) {}",
      "    func cached() -> Int { 0 }",
      "}", "",
    ].join("\n")],
    ["Controllers/Sender+Private.swift", "extension Sender { private func hidden() {} }\n"],
    ["Controllers/Inheritance.swift", [
      "class Parent {",
      "    func deliver(_ count: Int) {",
      '        print("Parent.deliver(Int)")',
      "    }",
      "}",
      "",
      "class Child: Parent {",
      "    func deliver(_ text: String) {",
      '        print("Child.deliver(String)")',
      "    }",
      "}",
      "",
      "extension Child {",
      "    func run() {",
      "        self.deliver(1)",
      "    }",
      "}",
      "",
      "Child().run()", "",
    ].join("\n")],
  ]);
}

test("Swift 호출은 상위 타입의 오버로드를 함께 보고 미확정 호출의 원문 줄을 남긴다", async t => {
  const { project } = await makeWorkspace(t);
  const original = callEvidenceSources().get("Controllers/Inheritance.swift");
  await writeFile(join(project, "Inheritance.swift"), original);
  await writeFile(join(project, "Delivery.swift"), `
class DeliveryBase {
    func prepare(id: Int) {}
    private func submit(_ id: Int) {}
    func finish(_ id: Int) {}
}
class DeliveryMiddle: DeliveryBase {}
`);
  await writeFile(join(project, "Queue.swift"), `class Queue: DeliveryMiddle {
    func prepare(label: String) {}
    func submit(_ title: String) {}
    func finish(_ title: String) {}
    func send() {
        prepare(id: 1)
        submit("photo")
        finish(1)
    }
}
typealias DeliveryAlias = DeliveryBase
class AliasedQueue: DeliveryAlias {
    func finish(_ title: String) {}
    func sendAliased() {
        finish(1)
    }
}
`);

  const graph = await analyzeSwift(project);
  const callsFrom = caller => graph.relations.filter(edge => edge.from === caller.id && edge.kind === "calls");
  const unresolvedFrom = caller => graph.unresolvedSites.filter(site => site.caller === caller.id);
  const run = graph.nodes.find(node => node.label === "run()");
  assert.deepEqual(callsFrom(run), []);
  assert.deepEqual(unresolvedFrom(run), [{ caller: run.id, path: "Inheritance.swift", line: 15, label: "self.deliver" }]);
  const send = graph.nodes.find(node => node.label === "send()");
  const inherited = graph.nodes.find(node => node.label === "prepare(id:)" && node.path === "Delivery.swift");
  const own = graph.nodes.find(node => node.label === "submit(_:)" && node.path === "Queue.swift");
  assert.deepEqual(callsFrom(send), [
    { from: send.id, to: inherited.id, kind: "calls", path: "Queue.swift", line: 6 },
    { from: send.id, to: own.id, kind: "calls", path: "Queue.swift", line: 7 },
  ]);
  assert.deepEqual(unresolvedFrom(send), [{ caller: send.id, path: "Queue.swift", line: 8, label: "finish" }]);
  const sendAliased = graph.nodes.find(node => node.label === "sendAliased()");
  assert.deepEqual(callsFrom(sendAliased), []);
  assert.deepEqual(unresolvedFrom(sendAliased), [{ caller: sendAliased.id, path: "Queue.swift", line: 15, label: "finish" }]);
});

test("Swift 상속 호출은 프로토콜과 타입 별칭 확장, 파일 범위의 오버로드가 있어도 근거 줄을 보존한다", async t => {
  const { project } = await makeWorkspace(t);
  const variants = [
    [
      "protocol Delivering {}",
      "extension Delivering { func deliver(_ number: Int) {} }",
      "class Parent { func deliver(_ text: String) {} }",
      "class Child: Parent, Delivering {}",
    ],
    [
      "protocol Delivering {}",
      "extension Delivering { func deliver(_ number: Int) {} }",
      "class Child: Delivering { func deliver(_ text: String) {} }",
    ],
    [
      "class Parent { func deliver(_ text: String) {} }",
      "class Child: Parent {}",
      "typealias Renamed = Child",
      "extension Renamed { func deliver(_ number: Int) {} }",
    ],
    [
      "class Parent {}",
      "private extension Parent { func deliver(_ number: Int) {} }",
      "class Child: Parent { func deliver(_ text: String) {} }",
    ],
    [
      "protocol Delivering {}",
      "protocol Derived: Delivering {}",
      "extension Delivering { func deliver(_ number: Int) {} }",
      "class Parent { func deliver(_ text: String) {} }",
      "extension Parent: Derived {}",
      "class Child: Parent {}",
    ],
  ];
  for (const [index, declarations] of variants.entries()) {
    const directory = join(project, String(index));
    await mkdir(directory);
    await writeFile(join(directory, "Declarations.swift"), [
      ...declarations,
      "extension Child {",
      "    func run() {",
      "        self.deliver(1)",
      "    }",
      "}", "",
    ].join("\n"));
    const graph = await analyzeSwift(directory);
    const caller = graph.nodes.find(node => node.label === "run()");
    assert.deepEqual(graph.relations.filter(edge => edge.from === caller.id && edge.kind === "calls"), [], declarations.join("\n"));
    assert.deepEqual(graph.unresolvedSites.filter(site => site.caller === caller.id),
      [{ caller: caller.id, path: "Declarations.swift", line: declarations.length + 3, label: "self.deliver" }]);
  }
});

test("Swift는 상속된 static과 class 오버로드를 확인하고 특성 문자열을 수식어로 보지 않는다", async t => {
  const { project } = await makeWorkspace(t);
  await writeFile(join(project, "TypeMethods.swift"), `class Parent { func resend(_ text: String) {} }
private extension Parent { static func deliver(_ text: String) {} }
class Child: Parent {
    class func deliver(_ count: Int) {}
    class func available() {}
    @available(*, deprecated, message: "static private")
    func resend(_ count: Int) {}
}
extension Child {
    func run() {
        Child.deliver(1)
        Child.available()
        self.resend(1)
    }
}
`);
  const graph = await analyzeSwift(project);
  const caller = graph.nodes.find(node => node.label === "run()");
  const available = graph.nodes.find(node => node.label === "available()");
  assert.deepEqual(graph.relations.filter(edge => edge.from === caller.id && edge.kind === "calls"),
    [{ from: caller.id, to: available.id, kind: "calls", path: "TypeMethods.swift", line: 12 }]);
  assert.deepEqual(graph.unresolvedSites.filter(site => site.caller === caller.id),
    [{ caller: caller.id, path: "TypeMethods.swift", line: 11, label: "Child.deliver" },
      { caller: caller.id, path: "TypeMethods.swift", line: 13, label: "self.resend" }]);
});

test("Swift 확장과 클로저는 소유 타입이 확인된 호출만 연결하고 이전 게시본에 원문 근거를 추가한다", { timeout: 20_000 }, async t => {
  const { project } = await makeWorkspace(t);
  const sources = callEvidenceSources();
  const files = new Map();
  for (const [path, text] of sources) {
    const filename = join(project, path);
    await mkdir(dirname(filename), { recursive: true });
    await writeFile(filename, text);
    files.set(path, filename);
  }
  const { snapshot } = await collectSwiftFacts(project, { files, rulePaths: [] });
  const graph = resolveSwiftGraph(snapshot);
  const replay = graph.nodes.find(node => node.kind === "function" && node.label === "replay()");
  const probe = graph.nodes.find(node => node.kind === "function" && node.label === "probe()");
  const retry = graph.nodes.find(node => node.kind === "function" && node.label === "retry()");
  assert.ok(replay && probe && retry);
  assert.deepEqual(graph.relations.filter(edge => edge.from === replay.id && edge.kind !== "contains"),
    [{ from: replay.id, to: probe.id, kind: "calls", path: replay.path, line: 4 },
      { from: replay.id, to: graph.nodes.find(node => node.label === "cached()").id, kind: "calls", path: replay.path, line: 11 }]);
  assert.deepEqual(graph.unresolvedSites.filter(site => site.caller === replay.id)
    .sort((a, b) => a.line - b.line || a.label.localeCompare(b.label)).map(({ label, line }) => [label, line]),
    [["gateway.send", 6], ["hidden", 7], ["self.probe", 8], ["overloaded", 9], ["schedule", 10],
      ["self.probe", 10], ["print", 11], ["schedule", 11]]);
  assert.ok(graph.relations.some(edge => edge.from === retry.id && edge.to === probe.id && edge.kind === "callback"));
  const original = sources.get(probe.path);
  const exact = await readSwiftDeclaration(original, probe);
  assert.ok(original.includes(exact.text));
  assert.match(exact.text, /try\? await loadSource/);
  assert.ok(sources.get(retry.path).includes((await readSwiftDeclaration(sources.get(retry.path), retry)).text));

  const legacy = { ...snapshot, httpFiles: [], files: snapshot.files.map(file => ({
    ...file, analysisVersion: undefined, nodes: file.nodes.filter(node => node.kind !== "function"),
    declarations: [], calls: [], relations: [], unparsedSites: undefined,
  })) };
  const base = join(project, "before.lbug");
  const db = join(project, "after.lbug");
  await writeGraph(base, resolveSwiftGraph(legacy), legacy);
  const worker = fork(new URL("../dist/analyze.js", import.meta.url), [], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(worker, "exit");
  t.after(() => worker.kill());
  const result = once(worker, "message", { signal: AbortSignal.timeout(12_000) });
  worker.send({ mode: "update", analysisId: "swift-evidence-upgrade", sourcePath: project,
    databasePath: db, baseDatabasePath: base, changedPaths: [] });
  const [analysis] = await result;
  assert.equal(analysis.ok, true, analysis.error);
  assert.equal(analysis.parsedFiles, files.size);
  assert.deepEqual(await exited, [0, null]);
  assert.ok((await readGraph(db)).relations.some(edge => edge.from === replay.id && edge.to === probe.id));
  assert.ok((await readPublishedSource(db, replay.id)).unresolvedSites.some(site => site.label === "gateway.send" && site.line === 6));
});

async function observeCallDrawing(page) {
  await page.addInitScript(() => {
    window.callCurves = [];
    const { clearRect, moveTo, quadraticCurveTo, stroke } = CanvasRenderingContext2D.prototype;
    let origin;
    let curve;
    CanvasRenderingContext2D.prototype.clearRect = function (...args) {
      if (this.canvas.id === "map-edges") window.callCurves = [];
      return clearRect.apply(this, args);
    };
    CanvasRenderingContext2D.prototype.moveTo = function (x, y) {
      origin = { x, y };
      curve = undefined;
      return moveTo.call(this, x, y);
    };
    CanvasRenderingContext2D.prototype.quadraticCurveTo = function (cx, cy, endX, endY) {
      curve = { ...origin, cx, cy, endX, endY };
      return quadraticCurveTo.call(this, cx, cy, endX, endY);
    };
    CanvasRenderingContext2D.prototype.stroke = function (...args) {
      if (this.canvas.id === "map-edges" && curve && ["#7898c7", "#b6d5ff", "#90e9d5"].includes(this.strokeStyle)) {
        window.callCurves.push({ ...curve, dashed: this.getLineDash().length > 0 });
      }
      return stroke.apply(this, args);
    };
  });
}

async function checkReadOnlyLinks(page) {
  const stage = page.locator("#map-stage");
  const map = page.locator("#world-map");
  assert.equal(await page.locator("#map-call-targets, .map-call-target, svg path[tabindex]").count(), 0);
  assert.ok(await page.locator("#map-relations li").count());
  const before = await map.locator('[aria-pressed="true"]').allTextContents();
  const point = await stage.evaluate(element => {
    const rect = element.getBoundingClientRect();
    for (const curve of window.callCurves) {
      for (const t of [.5, .4, .6, .3, .7]) {
        const x = rect.left + (1 - t) ** 2 * curve.x + 2 * t * (1 - t) * curve.cx + t ** 2 * curve.endX;
        const y = rect.top + (1 - t) ** 2 * curve.y + 2 * t * (1 - t) * curve.cy + t ** 2 * curve.endY;
        if (document.elementFromPoint(x, y) === element) return { x, y };
      }
    }
  });
  assert.ok(point, "호출선에서 점이나 이름표와 겹치지 않는 위치를 찾는다.");
  await page.mouse.click(point.x, point.y);
  assert.equal(await page.locator("#node-source").isVisible(), false);
  assert.deepEqual(await map.locator('[aria-pressed="true"]').allTextContents(), before);
  await stage.focus();
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement?.matches("#map-nodes button")), true);
}

test("전체 지도에서 호출선은 관계만 표시하고 점으로 원문과 방문 이력을 확인한다", { timeout: 40_000 }, async t => {
  const { root, project, after } = await makeWorkspace(t);
  const repository = join(root, "Example");
  await mkdir(repository);
  execFileSync("git", ["-C", repository, "init", "--quiet"], { env: gitEnvironment });
  const sources = callEvidenceSources();
  sources.set("Controllers/Recursive.swift", [
    "class Recursive {",
    "    func begin() {",
    "        ping(); ping()",
    "    }",
    "    func ping() {}",
    "    func walk() {",
    "        walk()",
    "        walk()",
    "        walk()",
    "    }",
    "}", "",
  ].join("\n"));
  sources.set("Controllers/Overlap.swift", [
    "class Transfer {",
    "    func prepare() { self.bundle() }",
    "    func bundle() { self.stage() }",
    "    func stage() { self.store() }",
    "    func store() {}",
    "}", "",
  ].join("\n"));
  for (const [path, text] of sources) {
    await mkdir(dirname(join(repository, path)), { recursive: true });
    await writeFile(join(repository, path), text);
  }
  const server = await startServer(project);
  after.push(() => server.stop());
  addRepository(server.url, repository);
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(9_000);
  await observeCallDrawing(page);
  await page.goto(server.url);
  const map = page.getByRole("region", { name: "코드 그래프" });
  const dialog = page.getByRole("dialog", { name: "코드 원문" });
  const mark = dialog.locator(".node-source-review-line");
  const location = dialog.locator("#node-source-location");
  const close = dialog.getByRole("button", { name: "코드 창 닫기" });
  const node = name => map.getByRole("button", { name, exact: true });
  const select = async (name, key = "Enter") => {
    if (await dialog.isVisible()) await close.click();
    await node(name).press(key);
  };

  await node("Controllers").click();
  await select("Inheritance.swift");
  await dialog.getByRole("heading", { name: "Inheritance.swift" }).waitFor();
  assert.equal(await dialog.locator("#node-source-navigation").count(), 0);
  await select("run()");
  await location.getByText(/Inheritance\.swift:14/).waitFor();
  await select("Sender.swift");
  await node("confirm()").waitFor();
  await select("confirm()");
  await location.getByText(/Sender\.swift:/).waitFor();
  assert.equal(await mark.count(), 0);
  await close.click();
  await page.waitForFunction(() => window.callCurves.some(curve => curve.dashed));
  await checkReadOnlyLinks(page);
  await select("retry()", "Space");
  await location.getByText(/Sender\.swift:21/).waitFor();
  assert.equal(await mark.count(), 0);
  await close.click();
  assert.equal(await node("retry()").evaluate(element => element === document.activeElement), true);
  await node("뒤로 가기").click();
  assert.equal(await node("confirm()").getAttribute("aria-pressed"), "true");
  await node("앞으로 가기").click();
  assert.equal(await node("retry()").getAttribute("aria-pressed"), "true");
  await select("replay()");
  await location.getByText(/Sender\+Media\.swift:2/).waitFor();
  await close.click();

  const changed = "\n" + sources.get("Controllers/Sender+Media.swift");
  let requestCaptured;
  let releaseResponse;
  const captured = new Promise(resolve => { requestCaptured = resolve; });
  const release = new Promise(resolve => { releaseResponse = resolve; });
  let held = false;
  await page.route("**/api/node-source?*", async route => {
    if (held) return route.continue();
    held = true;
    const response = await route.fetch();
    requestCaptured();
    await release;
    await route.fulfill({ response });
  });
  try {
    await node("replay()").press("Enter");
    await captured;
    await atomicSave(join(repository, "Controllers/Sender+Media.swift"), changed);
    await location.getByText(/Sender\+Media\.swift:3/).waitFor();
  } finally {
    releaseResponse();
    await page.unrouteAll({ behavior: "wait" });
  }
  assert.match(await location.textContent(), /Sender\+Media\.swift:3/);
  assert.equal(await mark.count(), 0);
  await select("Recursive.swift");
  await select("walk()");
  await close.click();
  await page.waitForFunction(() => document.querySelectorAll("#map-relations li").length >= 3);
  assert.equal(await map.locator("#map-relations li").filter({ hasText: "walk() → walk()" }).count(), 3);
  await select("Recursive.swift");
  await select("begin()");
  await close.click();
  assert.equal(await map.locator("#map-relations li").filter({ hasText: "begin() → ping()" }).count(), 1);
  await select("Overlap.swift");
  await close.click();
  const graphNodes = map.locator("#map-nodes");
  // Reproduce a short, crowded chain while leaving edge drawing and pointer dispatch to the real map.
  const placement = await graphNodes.evaluate(layer => {
    const transform = new DOMMatrix(getComputedStyle(layer).transform);
    const rightSide = layer.clientWidth / 2;
    return [["prepare", 240, 410], ["bundle", 270, 362], ["stage", 254, 410], ["store", 243, 355]]
      .map(([name, x, y]) => {
        const left = (rightSide + x - transform.e) / transform.a;
        const top = (y - transform.f) / transform.d;
        return '#map-nodes [title^="' + name + '() / Controllers/Overlap.swift:"] { position: absolute !important; left: ' + left +
          'px !important; top: ' + top + 'px !important; }';
      }).join("\n");
  });
  const fixtureStyle = new URL("/fixture-call-positions.css", server.url).href;
  await page.route(fixtureStyle, route => route.fulfill({ contentType: "text/css", body: placement }));
  await page.addStyleTag({ url: fixtureStyle });
  await map.getByRole("button", { name: "축소", exact: true }).click();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.waitForFunction(() => window.callCurves.length >= 3);
  await checkReadOnlyLinks(page);
  const selectedLabel = graphNodes.locator('[aria-pressed=true] .map-label');
  assert.equal(await selectedLabel.evaluate(label => getComputedStyle(label).boxShadow), "none");
  assert.equal(await page.getByRole("searchbox", { name: "기능 검색" }).inputValue(), "");
});

test("Swift URLSession은 확인한 메서드와 경로를 소속 함수에 연결하고 구형 지도 근거를 보완한다", async () => {
  const file = "PhotoSender.swift";
  const text = [
    "import Foundation", "struct PhotoSender {",
    "  func send(_ bytes: Data) async throws -> Data {",
    '    guard let url = URL(string: "https://photos.example.invalid/images") else { throw URLError(.badURL) }',
    "    var request = URLRequest(url: url)", '    request.httpMethod = "POST"',
    '    request.setValue("image/jpeg", forHTTPHeaderField: "Content-Type")',
    "    return try await URLSession.shared.upload(for: request, from: bytes).0", "  }",
    "  func status() async throws -> Data {",
    '    let endpoint = URL(string: "https://photos.example.invalid/status?client=swift")!',
    "    let (data, _) = try await Foundation.URLSession.shared.data(from: endpoint)", "    return data", "  }",
    "  func unknownMethod(_ method: String) async throws -> Data {",
    '    var request = URLRequest(url: URL(string: "https://photos.example.invalid/images")!)',
    "    request.httpMethod = method", "    return try await URLSession.shared.data(for: request).0", "  }",
    "  func rewritten(_ condition: Bool) async throws -> Data {",
    '    var request = URLRequest(url: URL(string: "https://photos.example.invalid/images")!)',
    '    if condition { request.httpMethod = "POST" }',
    "    return try await URLSession.shared.data(for: request).0", "  }",
    "  func dynamicURL(_ endpoint: URL) async throws -> Data {",
    "    return try await URLSession.shared.data(from: endpoint).0", "  }",
    "  func shadowed(_ URLSession: FakeSession) async throws -> Data {",
    '    return try await URLSession.shared.data(from: URL(string: "https://photos.example.invalid/status")!).0', "  }",
    "  func escapedShadow(_ `URLSession`: FakeSession) async throws -> Data {",
    '    return try await URLSession.shared.data(from: URL(string: "https://photos.example.invalid/status")!).0', "  }",
    "  func inoutRequest() async throws -> Data {",
    '    var request = URLRequest(url: URL(string: "https://photos.example.invalid/images")!)',
    "    rewrite(&request)", "    return try await URLSession.shared.data(for: request).0", "  }",
    "  func escapedPath() async throws -> Data {",
    '    return try await URLSession.shared.data(from: URL(string: "https://photos.example.invalid/a/../status")!).0',
    "  }", "}",
  ].join("\n");
  let reads = 0;
  const sources = { files: new Map([[file, file]]), rulePaths: [], read: async () => { reads++; return text; } };
  const current = await collectSwiftFacts("", sources);
  const facts = current.snapshot.files[0];
  assert.equal(facts.syntaxIssues, 0);
  assert.deepEqual(facts.http.map(({ kind, method, path, file, line, anchor }) => [
    kind, method, path, file, line, facts.nodes.find(node => node.id === anchor.node)?.label, anchor.operation,
  ]), [
    ["request", "POST", "/images", file, 8, "send(_:)", "URLSession.shared.upload"],
    ["request", "GET", "/status", file, 12, "status()", "URLSession.shared.data"],
  ]);
  const legacy = { ...current.snapshot, files: [{ ...facts, http: undefined }] };
  const upgraded = await collectSwiftFacts("", sources, { previous: legacy, changedPaths: [] });
  assert.equal(upgraded.parsedFiles, 1);
  assert.deepEqual(upgraded.snapshot.files[0].http, facts.http);
  const reused = await collectSwiftFacts("", sources, { previous: upgraded.snapshot, changedPaths: [] });
  assert.equal(reused.parsedFiles, 0);
  assert.equal(reads, 2);
});

test("Swift do 본문의 요청과 반환 콜백을 검증하고 모호한 관계는 제외한다", async () => {
  const file = "PhotoSender.swift";
  const text = `import Foundation
enum Delivery {
  case failed(retry: () async -> Void)
}
struct PhotoSender {
  func send() async {
    do {
      var request = URLRequest(url: URL(string: "https://photos.example.invalid/messages")!)
      request.httpMethod = "POST"
      let (body, _) = try await URLSession.shared.data(for: request)
      _ = body
    } catch {}
  }
  func sharedRequest(_ method: String) async throws {
    var request = URLRequest(url: URL(string: "https://photos.example.invalid/ambiguous")!)
    do { request.httpMethod = method }
    let (body, _) = try await URLSession.shared.data(for: request)
    _ = body
  }
  func failure() -> Delivery {
    return .failed(retry: { await retry() })
  }
  func failureShadowed() -> Delivery {
    return .failed(retry: {
      let retry = {}
      retry()
    })
  }
  func invokesImmediately(_ callback: () async -> Void) -> Delivery { fatalError() }
  func forwarding() -> Delivery {
    return invokesImmediately({ await retry() })
  }
  func retry() async { await send() }
}`;
  const sources = { files: new Map([[file, file]]), rulePaths: [], read: async () => text };
  const { snapshot } = await collectSwiftFacts("", sources);
  const graph = resolveSwiftGraph(snapshot);
  const names = new Map(graph.nodes.map(node => [node.id, node.label]));
  assert.equal(graph.syntaxIssues, 0);
  assert.deepEqual(graph.http.map(({ method, path, anchor, line }) => [method, path, names.get(anchor.node), line]), [
    ["POST", "/messages", "send()", 10],
  ]);
  assert.deepEqual(graph.relations.filter(edge => edge.kind === "callback").map(edge => [names.get(edge.from), names.get(edge.to)]), [
    ["failure()", "retry()"],
  ]);
  assert.equal(graph.relations.some(edge => edge.kind === "calls" && names.get(edge.from) === "failure()"), false);
  const unchanged = await collectSwiftFacts("", sources, { previous: snapshot, changedPaths: [] });
  assert.equal(unchanged.parsedFiles, 0);
  assert.deepEqual(resolveSwiftGraph(unchanged.snapshot), graph);
});

test("Swift HTTP 연결은 같은 모듈의 이름 가림을 증분 분석과 캐시 복원에서 반영한다", async () => {
  const main = "PhotoSender.swift";
  const shadow = "MockSession.swift";
  const sender = [
    "import Foundation", "struct PhotoSender {",
    "  func localOrNetwork() async throws -> Data {",
    '    return try await URLSession.shared.data(from: URL(string: "https://photos.example.invalid/status")!).0',
    "  }", "  func explicitNetwork() async throws -> Data {",
    '    return try await Foundation.URLSession.shared.data(from: Foundation.URL(string: "https://photos.example.invalid/details")!).0',
    "  }", "}",
  ].join("\n");
  const sources = new Map([[main, sender]]);
  const inputs = () => ({
    files: new Map([...sources.keys()].map(name => [name, name])),
    rulePaths: [],
    read: async name => sources.get(name),
  });
  const paths = snapshot => resolveSwiftGraph(snapshot).http.map(fact => fact.path);
  const initial = await collectSwiftFacts("", inputs());
  assert.deepEqual(paths(initial.snapshot), ["/status", "/details"]);
  const legacy = { ...initial.snapshot, files: initial.snapshot.files.map(file => ({ ...file, foundationShadows: undefined,
    http: file.http.map(({ requiredNames, ...fact }) => fact) })) };
  assert.deepEqual(paths(legacy), []);
  const upgraded = await collectSwiftFacts("", inputs(), { previous: legacy, changedPaths: [] });
  assert.equal(upgraded.parsedFiles, 1);
  assert.deepEqual(paths(upgraded.snapshot), ["/status", "/details"]);

  const fixture = "struct StubSession { static let shared = StubSession() }";
  for (const declaration of [
    "typealias URLSession = StubSession",
    "extension PhotoSender { typealias URLSession = StubSession }",
    "class SessionOwner { typealias URLSession = StubSession }",
    "private(set) var URLSession = StubSession()",
    "typealias `URLSession` = StubSession",
  ]) {
    sources.set(shadow, fixture + "\n" + declaration);
    const updated = await collectSwiftFacts("", inputs(), { previous: upgraded.snapshot, changedPaths: [shadow] });
    assert.equal(updated.parsedFiles, 1);
    assert.deepEqual(paths(updated.snapshot), ["/details"]);
    const fresh = await collectSwiftFacts("", inputs());
    assert.deepEqual(paths(fresh.snapshot), paths(updated.snapshot));
    const restored = await collectSwiftFacts("", inputs(), { previous: updated.snapshot, changedPaths: [] });
    assert.equal(restored.parsedFiles, 0);
    assert.deepEqual(paths(restored.snapshot), ["/details"]);
    sources.delete(shadow);
    const removed = await collectSwiftFacts("", inputs(), { previous: updated.snapshot, changedPaths: [shadow] });
    assert.equal(removed.parsedFiles, 0);
    assert.deepEqual(paths(removed.snapshot), ["/status", "/details"]);
  }
  sources.set(shadow, fixture + "\nprivate typealias URLSession = StubSession");
  const filePrivate = await collectSwiftFacts("", inputs(), { previous: upgraded.snapshot, changedPaths: [shadow] });
  assert.deepEqual(paths(filePrivate.snapshot), ["/status", "/details"]);
  sources.set(shadow, [
    "import Foundation", "typealias SessionAlias = Foundation.URLSession", "extension SessionAlias {",
    "  func data(from url: URL) async throws -> (Data, URLResponse) { fatalError() }", "}",
  ].join("\n"));
  const overloaded = await collectSwiftFacts("", inputs(), { previous: filePrivate.snapshot, changedPaths: [shadow] });
  assert.equal(overloaded.parsedFiles, 1);
  assert.deepEqual(paths(overloaded.snapshot), []);

  const scopedImport = "import struct TestDoubles.URLSession\n";
  sources.set(shadow, scopedImport);
  const importElsewhere = await collectSwiftFacts("", inputs(), { previous: initial.snapshot, changedPaths: [shadow] });
  assert.deepEqual(paths(importElsewhere.snapshot), ["/status", "/details"]);
  sources.set(main, scopedImport + sender);
  const importHere = await collectSwiftFacts("", inputs(), { previous: importElsewhere.snapshot, changedPaths: [main] });
  assert.deepEqual(paths(importHere.snapshot), ["/details"]);
});

test("제품 실행 명령이 현재 Git 저장소의 첫 그래프와 브라우저 주소를 준비한다", { timeout: 20_000 }, async (t) => {
  const fixture = await makeFixture(t);
  const commands = join(fixture.root, "commands");
  const openedPath = join(commands, "opened");
  await mkdir(commands);
  for (const openCommand of ["open", "xdg-open", "rundll32.exe"]) await writeFile(join(commands, openCommand), '#!/bin/sh\nprintf "%s" "$1" > "$WORLDMAP_TEST_BROWSER_URL"\n', { mode: 0o755 });
  const command = fileURLToPath(new URL("../scripts/world-map.mjs", import.meta.url));
  const server = await startServer(fixture.repository, {
    PATH: `${commands}:${process.env.PATH}`, WORLDMAP_TEST_BROWSER_URL: openedPath,
  }, [], command);
  fixture.after.push(() => server.stop());

  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    const response = await fetch(`${server.url}/api/graph`, { signal: AbortSignal.timeout(3_000) });
    assert.ok(response.ok);
    const { graph } = await response.json();
    if (graph?.nodes?.length) {
      inspectCall(graph);
      assert.equal((await fetch(server.url)).status, 200);
      for (const route of ["/api/chat", "/api/task-completion", "/chat-browser.js", "/chat-flow.js"]) {
        assert.equal((await fetch(server.url + route)).status, 404, route);
      }
      for (const route of ["/api/chat", "/api/chat-connection", "/api/task-completion"]) {
        const response = await fetch(server.url + route, { method: "POST",
          headers: { Origin: server.url, "Content-Type": "application/json" }, body: "{}" });
        assert.equal(response.status, 404, route);
      }
      await server.stop();
      await assert.rejects(access(openedPath), { code: "ENOENT" });
      return;
    }
    await wait(80);
  }
  assert.fail("저장소의 그래프와 브라우저 주소가 준비되지 않았습니다.");
});

function testReview(change) {
  return { change, approach: { technology: "Swift", method: "기존 검사 함수를 호출합니다.", reason: "기존 로직을 재사용합니다." },
    examples: ["사진을 고르면 용량을 확인합니다."], acceptance: ["한도를 넘으면 업로드를 시작하지 않습니다."] };
}

function scopedPlan() {
  const phases = [
    {
      id: "stop", summary: "새 기기에서 로그인하면 이전 기기의 사진 전송을 중단합니다.",
      workspaces: ["app"],
      changes: [{ id: "PhotoUpload.swift", reason: "이전 기기에서 전송 중인 사진을 멈추고 다시 로그인하도록 안내합니다." }],
      approach: { technology: "Swift", method: "로그인 만료 알림을 받으면 진행 중인 전송을 취소하고 로그인 화면을 엽니다.",
        reason: "사용자가 전송이 멈춘 이유를 알고 다시 로그인할 수 있습니다." },
      tests: [{ name: "전송 중단", steps: "사진 전송 중에 로그인 만료 알림을 보냅니다.", expected: "전송이 중단되고 로그인 화면이 열립니다." }],
    },
    {
      id: "reject", summary: "서버는 이전 기기의 게시 요청을 거절합니다.",
      workspaces: ["server"],
      changes: [{ id: "publish.ts", reason: "이전 기기에서 보낸 사진은 앨범에 게시되지 않습니다." }],
      approach: { technology: "TypeScript", method: "게시 직전에 현재 로그인한 기기와 요청을 보낸 기기를 대조합니다.",
        reason: "전송 중단 알림보다 게시 요청이 먼저 도착해도 이전 기기의 사진이 올라가지 않습니다." },
      tests: [{ name: "게시 거절", steps: "이전 기기의 로그인 정보로 게시를 요청합니다.", expected: "게시를 거절하고 앨범을 그대로 유지합니다." }],
    },
  ];
  const task = {
    schemaVersion: 2, id: "photo-login", title: "새 기기 로그인 후 사진 전송 처리",
    workspaces: [{ id: "app", repositoryId: "photo-app", path: "app" },
      { id: "server", repositoryId: "photo-server", path: "server" }],
    phases: [{ id: "stop", title: "이전 기기의 사진 전송 중단", file: "worldmap-plan-stop.json" },
      { id: "reject", title: "이전 기기의 사진 게시 거절", file: "worldmap-plan-reject.json" }],
    review: {
      ...testReview("새 기기에서 로그인해도 이전 기기에서 전송하던 사진이 게시되지 않도록 합니다."),
      approach: { technology: "Swift, TypeScript", method: "앱에서 전송을 중단하고 서버에서 게시 직전에 로그인 상태를 확인합니다.",
        reason: "기기 간 알림이 늦게 도착해도 이전 기기에서 사진을 게시할 수 없습니다." },
      examples: ["첫 기기에서 사진을 보내는 동안 두 번째 기기에서 로그인합니다."],
      acceptance: ["첫 기기의 전송이 중단되고 앨범에 새 사진이 추가되지 않습니다."],
    },
    jointChecks: [{ id: "switch", title: "전송 중 새 기기에서 로그인", phaseIds: ["stop", "reject"],
      tests: [{ name: "두 기기의 전송과 게시 결과", steps: "첫 기기에서 사진을 보내는 동안 두 번째 기기에서 로그인하고 앨범을 엽니다.",
        expected: "첫 기기에는 다시 로그인하라는 안내가 표시되고 두 번째 기기의 앨범에는 새 사진이 없습니다." }] }],
  };
  return { task, phases };
}

function readingPlan() {
  const { task, phases } = scopedPlan();
  task.schemaVersion = 3;
  task.review = {
    problem: "다른 기기에서 로그인해도 이전 기기의 사진이 앨범에 올라올 수 있습니다.",
    change: task.review.change,
    insight: "알림이 늦게 도착해도 게시 직전에 로그인 상태를 확인하면 사진이 올라오지 않습니다.",
    acceptance: ["첫 기기의 전송이 멈춥니다.", "로그인 화면이 열립니다.", "새 사진이 올라오지 않습니다.",
      "안내가 늦어도 게시를 거절합니다.", "다시 로그인하면 전송할 수 있습니다."],
  };
  task.implementation = task.workspaces.map(space => ({ workspace: space.id, baseCommit: "a".repeat(40) }));
  task.phases[1].dependsOn = ["stop"];
  for (const [index, phase] of phases.entries()) {
    phase.insight = phase.approach.reason;
    delete phase.approach;
    phase.acceptance = task.review.acceptance.slice(0, 3 + index);
  }
  return { task, phases };
}

test("버전 3은 공통 설명과 각 단계의 기준을 저장 전에 검사하고 실제 변경만 검토에 반영한다", async t => {
  const { project: root, after } = await makeWorkspace(t);
  const { task, phases } = readingPlan();
  const repositories = new Set(task.workspaces.map(space => space.repositoryId));
  const save = (common, parts = phases) => createTaskPlan(root, common, parts, repositories);
  for (const [field, value] of [["problem", undefined], ["change", ""], ["insight", " "], ["acceptance", []],
    ["acceptance", ["정상", "  "]]]) {
    await assert.rejects(save({ ...task, review: { ...task.review, [field]: value } }), /문제|변경|관점|완료 기준/);
  }
  for (const change of [{ insight: undefined }, { acceptance: undefined }, { acceptance: [" "] }, { changes: [] },
    { workspaces: undefined }, { workspaces: ["app", "app"] }, { workspaces: ["app", "server"] }, { workspaces: ["unknown"] }]) {
    await assert.rejects(save(task, [{ ...phases[0], ...change }, phases[1]]), /세부 계획/);
  }
  await assert.rejects(save(task, [phases[0], { ...phases[1], changes: [{ id: "publish", reason: " " }] }]),
    /세부 계획 reject의 변경\[0\]\.reason/);
  const legacy = scopedPlan();
  await assert.rejects(save(legacy.task), /schemaVersion 3/);
  await assert.rejects(save(task, legacy.phases), /개발자 관점/);
  await assert.rejects(save({ ...task, schemaVersion: 4 }), /schemaVersion/);
  await assert.rejects(save({ ...task, phases: [{ ...task.phases[0], dependsOn: ["reject"] }, task.phases[1]] }), /순환/);
  await assert.rejects(save({ ...task, jointChecks: [{ ...task.jointChecks[0], phaseIds: ["missing"] }] }), /공동 검증/);
  assert.deepEqual(await readdir(root), []);

  task.phases.push({ id: "retry", title: "다시 전송", file: "worldmap-plan-retry.json" });
  phases.push({ ...phases[0], id: "retry", acceptance: ["전송을 재개합니다."], approach: legacy.phases[0].approach });
  const { key } = await save(task);
  assert.equal((await save(task)).created, false);
  await assert.rejects(save({ ...task, title: "충돌" }), error => error.status === 409);
  const catalog = await openTaskCatalogAt(root, () => {}, undefined, { observePullReviews: false });
  after.unshift(() => catalog.close());
  const read = () => catalog.lookupTask({ taskId: task.id });
  const before = await read();
  const preview = catalog.preview(key, catalog.list().revision);
  assert.equal(before.schemaVersion, 3);
  assert.deepEqual(preview.review, before.review);
  assert.deepEqual(preview.phases.map(p => p.acceptance), phases.map(p => p.acceptance));
  assert.deepEqual(before.phases.map(p => p.insight), phases.map(p => p.insight));
  assert.equal(before.phases[2].approach.reason, legacy.phases[0].approach.reason);
  const path = join(root, key, task.phases[0].file);
  phases[0].acceptance[0] = "전송을 중단하고 임시 파일을 지웁니다.";
  await atomicSave(path, JSON.stringify(phases[0]));
  const changed = await read();
  assert.notEqual(changed.planVersion, before.planVersion);
  assert.notEqual(changed.closureVersion, before.closureVersion);
  assert.deepEqual(changed.phases.map((p, i) => p.planVersion === before.phases[i].planVersion), [false, false, true]);
  phases[0].changes[0].pullRequests = [{ repository: "team/photo", number: 12 }];
  await atomicSave(path, JSON.stringify(phases[0]));
  const linked = await read();
  assert.equal(linked.planVersion, changed.planVersion);
  assert.deepEqual(linked.linkedPulls, phases[0].changes[0].pullRequests);
  assert.deepEqual(linked.phases.map(p => p.planVersion), changed.phases.map(p => p.planVersion));
  assert.notEqual(linked.closureVersion, changed.closureVersion);
});

test("저장소별 계획과 공동 검증은 저장 전 참조를 검사하고 연결된 단계의 승인 범위에만 반영한다", async t => {
  const { project: root, after } = await makeWorkspace(t);
  const { task, phases } = scopedPlan();
  const repositories = new Set(task.workspaces.map(space => space.repositoryId));
  task.implementation = task.workspaces.map(space => ({ workspace: space.id, baseCommit: "a".repeat(40) }));
  task.phases.push({ id: "next", title: "전송 재개", file: "worldmap-plan-next.json", dependsOn: ["stop"] });
  phases.push({ ...phases[0], id: "next" });
  task.jointChecks[0].phaseIds = ["stop"];
  const save = (common, parts = phases) => createTaskPlan(root, common, parts, repositories);
  const group = task.jointChecks[0];
  for (const jointChecks of [[group, group], ...[{ phaseIds: [] }, { phaseIds: ["missing"] }, { phaseIds: ["stop", "stop"] },
    { tests: [] }, { tests: [{ ...group.tests[0], expected: "" }] }].map(change => [{ ...group, ...change }])]) {
    await assert.rejects(save({ ...task, jointChecks }), /공동 검증|중복|기대 결과/);
  }
  for (const change of [{ workspaces: undefined }, { workspaces: ["app", "server"] }, { workspaces: ["missing"] }, { approach: undefined }]) {
    await assert.rejects(save(task, [{ ...phases[0], ...change }, ...phases.slice(1)]), /세부 계획 stop/);
  }
  await assert.rejects(save({ ...task, phases: [{ ...task.phases[0], dependsOn: ["next"] }, ...task.phases.slice(1)] }), /순환/);
  await assert.rejects(save(task, [phases[0], phases[0], phases[2]]), /한 번씩/);
  assert.deepEqual(await readdir(root), []);
  const { key, created } = await save(task);
  assert.equal(created, true);
  assert.equal((await save(task)).created, false);
  const catalog = await openTaskCatalogAt(root, () => {}, undefined, { observePullReviews: false });
  after.unshift(() => catalog.close());
  const list = catalog.list();
  const preview = catalog.preview(key, list.revision);
  const before = await catalog.lookupTask({ title: task.title });
  assert.deepEqual(list.tasks[0].phases.map(p => p.repositoryIds), [["photo-app"], ["photo-server"], ["photo-app"]]);
  assert.deepEqual(preview.phases.map(p => p.repositoryIds), before.phases.map(p => p.repositoryIds));
  assert.deepEqual(preview.jointChecks, before.jointChecks);
  assert.deepEqual((await catalog.preparation(key, task.id)).targets.map(p => p.id), ["app", "server"]);
  const folder = join(root, key);
  const common = join(folder, "worldmap-task.json");
  const original = await readFile(common, "utf8");
  assert.deepEqual(JSON.parse(original), task);
  group.tests[0].expected = "첫 기기에서 전송을 멈춥니다.";
  await atomicSave(common, JSON.stringify(task));
  const changed = await catalog.lookupTask({ taskId: task.id });
  assert.notEqual(changed.planVersion, before.planVersion);
  assert.deepEqual(changed.phases.map((p, i) => p.planVersion === before.phases[i].planVersion), [false, true, false]);
  phases[0].changes[0].pullRequests = [{ repository: "team/photo", number: 12 }];
  await atomicSave(join(folder, task.phases[0].file), JSON.stringify(phases[0]));
  const linked = await catalog.lookupTask({ taskId: task.id });
  assert.equal(linked.planVersion, changed.planVersion);
  assert.deepEqual(linked.phases.map(p => p.planVersion), changed.phases.map(p => p.planVersion));
  task.delivery = "separate";
  task.implementation.pop();
  await atomicSave(common, JSON.stringify(task));
  await assert.rejects(catalog.preparation(key, task.id, "reject"), /작업 공간|수정 대상/);
});

test("기존 계획의 재등록은 원문을 유지하고 단계 오류 중 사라진 PR 검토 기록은 보류한다", async t => {
  const { project: root, after } = await makeWorkspace(t);
  const { task, phases } = scopedPlan();
  const repositories = new Set(task.workspaces.map(space => space.repositoryId));
  delete phases[0].approach;
  delete phases[0].workspaces;
  task.implementation = [{ workspace: "app", baseCommit: "a".repeat(40) }];
  const key = "previous";
  const folder = join(root, key);
  const phaseFile = join(folder, task.phases[0].file);
  const report = join(folder, "worldmap-pr-review.json");
  await mkdir(folder);
  await writeFile(join(folder, "worldmap-task.json"), JSON.stringify(task));
  for (const [i, phase] of phases.entries()) await writeFile(join(folder, task.phases[i].file), JSON.stringify(phase));
  assert.equal((await createTaskPlan(root, task, phases, repositories)).created, false);
  await writeFile(report, JSON.stringify({ schemaVersion: 3, planVersion: "a".repeat(64), issues: [], reviews: [] }));
  const events = new EventEmitter();
  const catalog = await openTaskCatalogAt(root, () => events.emit("changed"), undefined, { observePullReviews: false });
  after.unshift(() => catalog.close());
  const until = async predicate => {
    const signal = AbortSignal.timeout(5000);
    while (!predicate(catalog.list().tasks[0])) await once(events, "changed", { signal });
  };
  const initial = catalog.list();
  assert.equal(initial.tasks[0].phases[0].unassigned, true);
  await atomicSave(phaseFile, JSON.stringify({ ...phases[0], workspaces: ["missing"] }));
  await until(item => item.error?.includes("missing"));
  assert.deepEqual(catalog.list().tasks[0].phases, initial.tasks[0].phases);
  assert.equal(catalog.taskContext(key, task.id), undefined);
  const restarted = await openTaskCatalogAt(root, () => {}, undefined, { observePullReviews: false });
  after.unshift(() => restarted.close());
  const [invalid] = restarted.list().tasks;
  assert.equal(invalid.id, task.id);
  assert.deepEqual(invalid.phases.map(phase => phase.id), task.phases.map(phase => phase.id));
  assert.equal(restarted.taskContext(key, task.id), undefined);
  assert.match(restarted.preview(key, restarted.list().revision).error, /missing/);
  await unlink(report);
  await atomicSave(phaseFile, JSON.stringify(phases[0]));
  await until(item => !item.error);
  const result = await catalog.completionReview(key, task.id);
  assert.equal(result.state, "v3");
  assert.match(result.error, /PR 검토 기록/);
});

async function scopedWorkspace(t) {
  const { root, project, after } = await makeWorkspace(t);
  const config = join(project, ".worldmap");
  const tasks = join(root, "tasks");
  const { task, phases } = scopedPlan();
  await mkdir(config);
  await mkdir(tasks);
  const repositories = task.workspaces.map(({ repositoryId: id }) => ({ id, path: join(root, id) }));
  for (const { path } of repositories) {
    await mkdir(path);
    execFileSync("git", ["init", "--quiet", path], { env: gitEnvironment });
    await writeFile(join(path, "photo.ts"), "export function upload() {}\n");
  }
  await writeFile(join(config, "repository.json"), JSON.stringify({ repositories }));
  const server = await startServer(project, undefined, ["--tasks-dir", tasks]);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  page.setDefaultTimeout(8_000);
  const call = await trackPageTools(page);
  await page.goto(server.url);
  await showTasks(page);
  const read = async () => JSON.parse((await call("read_selected_task")).content[0].text).selected;
  return { task, phases, tasks, page, call, read };
}

test("새 작업 계획에서 저장소별 역할과 단계의 완료 기준을 읽고 펼침과 복구를 확인한다", { timeout: 35_000 }, async t => {
  const { page, call, read, tasks } = await scopedWorkspace(t);
  const { task, phases } = readingPlan();
  phases[1].insight += " <b>게시 직전</b>";
  const input = { task, phases };
  const save = async data => {
    const result = await call("create_task_plan", data);
    assert.equal(result.isError, false, JSON.stringify(result));
    return JSON.parse(result.content[0].text);
  };
  assert.equal((await call("create_task_plan", { task, phases: [phases[0], { ...phases[1], acceptance: [] }] })).isError, true);
  assert.deepEqual(await readdir(tasks), []);
  const { key } = await save(input);
  assert.equal((await save(input)).created, false);
  const work = page.getByRole("tabpanel", { name: "작업 계획" });
  const folders = taskFolders(page, task.title);
  const criteria = work.getByRole("region", { name: "완료 기준" });
  const toggle = criteria.getByRole("button");
  const visible = () => criteria.getByRole("listitem").allTextContents();
  const files = [join(tasks, key, "worldmap-task.json"), ...task.phases.map(p => join(tasks, key, p.file))];
  const snapshot = () => Promise.all(files.map(path => readFile(path, "utf8")));
  const saved = await snapshot();
  for (const [i, phase] of phases.entries()) {
    const folder = folders.nth(i);
    await folder.locator("summary").click();
    await work.getByText(task.review.problem, { exact: true }).waitFor();
    assert.deepEqual(await work.getByRole("heading", { level: 2 }).allTextContents(),
      ["해결할 문제", "어떻게 달라지나요?", "개발자 관점", "완료 기준"]);
    assert.deepEqual(await work.locator("dt").allTextContents(), ["photo-app", "photo-server"]);
    assert.deepEqual(await work.locator("dd").allTextContents(), phases.map(p => p.changes[0].reason));
    const common = await read();
    assert.equal(common.schemaVersion, 3);
    assert.deepEqual(common.review.acceptance, task.review.acceptance);
    assert.deepEqual(common.phases.map(p => p.acceptance), phases.map(p => p.acceptance));
    assert.deepEqual(await visible(), task.review.acceptance.slice(0, 3));
    assert.equal(await toggle.innerText(), "나머지 기준 2개 보기");
    await toggle.press("Enter");
    assert.deepEqual(await visible(), task.review.acceptance);
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    assert.deepEqual(await read(), common);
    assert.deepEqual(await snapshot(), saved);
    await folder.getByRole("button", { name: task.phases[i].title }).click();
    await work.getByText(phase.insight, { exact: true }).waitFor();
    assert.equal(await work.locator("b").count(), 0);
    assert.deepEqual(await visible(), phase.acceptance.slice(0, 3));
    const selected = await read();
    assert.deepEqual(selected.phase.acceptance, phase.acceptance);
    assert.equal(selected.repositoryId, task.workspaces[i].repositoryId);
    if (i === 0) assert.equal(await toggle.count(), 0);
    else {
      assert.equal(await toggle.innerText(), "나머지 기준 1개 보기");
      await toggle.click();
      assert.deepEqual(await visible(), phase.acceptance);
      await toggle.press("Space");
      assert.deepEqual(await visible(), phase.acceptance.slice(0, 3));
    }
    assert.equal(await work.getByRole("button", { name: /공동 검증/ }).count(), 0);
    await page.getByRole("tab", { name: "테스트 계획" }).click();
    const tests = page.getByRole("tabpanel", { name: "테스트 계획" });
    const local = tests.getByRole("region", { name: "이 단계의 테스트" });
    const shared = tests.getByRole("region", { name: "공동 검증", exact: true });
    await local.getByText(phase.tests[0].steps, { exact: true }).waitFor();
    await shared.getByText(task.jointChecks[0].tests[0].expected, { exact: true }).waitFor();
    assert.match(await shared.innerText(), /photo-app, photo-server/);
    assert.equal(await tests.getByRole("button", { name: /공동 검증/ }).count(), 0);
    assert.equal(await page.getByRole("tab", { name: "공동 검증" }).count(), 0);
    assert.deepEqual(await read(), selected);
    assert.deepEqual(await snapshot(), saved);
  }
  await page.getByRole("tab", { name: "작업 계획" }).click();
  await toggle.click();
  await atomicSave(files[2], JSON.stringify({ ...phases[1], acceptance: ["  "] }));
  await page.getByText(/마지막 유효 미리보기.*완료 기준/).waitFor();
  assert.deepEqual(await visible(), phases[1].acceptance);
  const next = { ...phases[1], insight: "게시 요청 전에 로그인 상태를 확인합니다." };
  await atomicSave(files[2], JSON.stringify(next));
  await work.getByText(next.insight, { exact: true }).waitFor();
  assert.deepEqual(await visible(), phases[1].acceptance);
  await page.setViewportSize({ width: 710, height: 720 });
  assert.ok(await work.evaluate(panel => panel.scrollWidth <= panel.clientWidth));
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
});

test("참고 저장소가 있어도 실제 담당 저장소의 역할을 한 번씩 표시한다", { timeout: 25_000 }, async t => {
  const { page, call } = await scopedWorkspace(t);
  const { task, phases } = readingPlan();
  task.implementation.pop();
  phases[1].workspaces = ["app"];
  phases[1].changes.push({ id: "notice", reason: phases[0].changes[0].reason });
  const result = await call("create_task_plan", { task, phases });
  assert.equal(result.isError, false, JSON.stringify(result));
  await openTask(page, task.title);
  const roles = page.locator("#task-review-roles");
  await roles.waitFor();
  assert.deepEqual(await roles.locator("dt").allTextContents(), ["photo-app"]);
  assert.deepEqual(await roles.locator("dd").allTextContents(), phases.map(p => p.changes[0].reason));
});

test("한 저장소의 새 계획은 명시한 기술 제약과 한 개의 완료 기준을 함께 보여준다", { timeout: 25_000 }, async t => {
  const { page, call } = await scopedWorkspace(t);
  const { task, phases } = readingPlan();
  task.workspaces.length = task.implementation.length = task.phases.length = phases.length = 1;
  delete task.jointChecks;
  task.review.acceptance.length = 1;
  task.review.approach = scopedPlan().task.review.approach;
  const result = await call("create_task_plan", { task, phases });
  assert.equal(result.isError, false, JSON.stringify(result));
  await openTask(page, task.title);
  const work = page.getByRole("tabpanel", { name: "작업 계획" });
  await work.getByText(task.review.approach.method, { exact: true }).waitFor();
  assert.equal(await work.locator("dt").count(), 0);
  assert.equal(await work.getByRole("region", { name: "완료 기준" }).getByRole("listitem").count(), 1);
  assert.equal(await work.getByRole("button", { name: /나머지 기준/ }).count(), 0);
});

test("두 저장소의 세부 테스트에 연결된 공동 검증만 표시하고 마지막 유효한 내용을 유지한다", { timeout: 35_000 }, async t => {
  const { task, phases, tasks, page, read, call } = await scopedWorkspace(t);
  const group = task.jointChecks[0];
  task.jointChecks.unshift({ id: "before", title: "전송 전 로그인 확인", phaseIds: ["stop"],
    tests: [{ name: "로그인 만료", steps: "로그인이 만료된 뒤 사진을 선택합니다.", expected: "전송을 시작하지 않습니다." }] });
  const created = JSON.parse((await call("create_task_plan", { task, phases })).content[0].text);
  const folders = taskFolders(page, task.title);
  const work = page.getByRole("tabpanel", { name: "작업 계획" });
  const tests = page.getByRole("tabpanel", { name: "테스트 계획" });
  const jointTab = page.getByRole("tab", { name: "공동 검증" });
  const joint = page.getByRole("tabpanel", { name: "공동 검증" });
  const local = tests.getByRole("region", { name: "이 단계의 테스트" });
  const shared = tests.getByRole("region", { name: "공동 검증", exact: true });
  for (const [index, phase] of phases.entries()) {
    const folder = folders.nth(index);
    await folder.locator("summary").click();
    await work.getByText(task.review.change, { exact: true }).waitFor();
    assert.deepEqual(await folder.locator(".task-row-title").allTextContents(), [task.phases[index].title]);
    const common = await read();
    assert.equal(common.task.id, task.id);
    assert.equal(common.phaseId, undefined);
    assert.deepEqual(common.jointChecks, task.jointChecks);
    await jointTab.click();
    assert.equal(await joint.locator("details").count(), 2);
    await joint.getByText(group.title, { exact: true }).click();
    await joint.getByText(group.tests[0].expected, { exact: true }).waitFor();
    await folder.getByRole("button", { name: task.phases[index].title }).click();
    assert.equal(await jointTab.count(), 0);
    const selected = await read();
    assert.equal(selected.repositoryId, task.workspaces[index].repositoryId);
    assert.deepEqual(selected.jointChecks, task.jointChecks.filter(check => check.phaseIds.includes(phase.id)));
    const content = await work.innerText();
    for (const text of [phase.summary, phase.changes[0].reason, phase.approach.method, phase.approach.reason]) {
      assert.ok(content.includes(text));
    }
    assert.ok(!content.includes(phase.changes[0].id) && !content.includes(phases[1 - index].summary));
    assert.equal(await work.getByRole("button", { name: /공동 검증/ }).count(), 0);
    await page.getByRole("tab", { name: "테스트 계획" }).click();
    await tests.getByText(phase.tests[0].expected, { exact: true }).waitFor();
    assert.equal(await tests.getByText(phases[1 - index].tests[0].expected).count(), 0);
    assert.deepEqual(await local.getByRole("article").getByRole("heading").allTextContents(), phase.tests.map(test => test.name));
    assert.deepEqual(await shared.getByRole("heading", { level: 4 }).allTextContents(), selected.jointChecks.map(check => check.title));
    assert.deepEqual(await shared.getByRole("article").getByRole("heading").allTextContents(),
      selected.jointChecks.flatMap(check => check.tests.map(test => test.name)));
    assert.equal(await shared.getByText(group.tests[0].expected, { exact: true }).count(), 1);
    assert.equal(await shared.getByText("photo-app, photo-server", { exact: true }).count(), 1);
    assert.equal(await tests.getByRole("button", { name: /공동 검증/ }).count(), 0);
    assert.deepEqual(await read(), selected);
  }
  const common = join(tasks, created.key, "worldmap-task.json");
  const selected = await read();
  await atomicSave(common, JSON.stringify({ ...task, jointChecks: [{ ...group, phaseIds: ["missing"] }] }));
  await page.getByText(/마지막 유효 미리보기를 표시합니다.*missing/).waitFor();
  assert.ok(await shared.getByText(group.tests[0].expected, { exact: true }).isVisible());
  assert.ok(await local.getByText(phases[1].tests[0].expected, { exact: true }).isVisible());
  await atomicSave(common, JSON.stringify({ ...task, jointChecks: [{ ...group, phaseIds: ["stop"] }] }));
  await shared.waitFor({ state: "hidden" });
  assert.equal((await read()).phaseId, "reject");
  assert.equal((await read()).repositoryId, selected.repositoryId);
  assert.ok(await tests.isVisible());
  assert.ok(await local.isVisible());
  const stage = join(tasks, created.key, task.phases[1].file);
  await atomicSave(stage, JSON.stringify({ ...phases[1], tests: [] }));
  await tests.getByText("이 단계에 등록된 테스트 계획이 없습니다.").waitFor();
  await atomicSave(common, JSON.stringify(task));
  await shared.getByText(group.tests[0].expected, { exact: true }).waitFor();
  assert.equal(await local.count(), 0);
  assert.equal(await tests.getByText("이 단계에 등록된 테스트 계획이 없습니다.").isVisible(), false);
  assert.equal(await shared.getByRole("article").count(), 1);
  assert.deepEqual((await read()).jointChecks, selected.jointChecks);
  await page.setViewportSize({ width: 390, height: 820 });
  assert.ok(await tests.evaluate(panel => panel.scrollWidth <= panel.clientWidth));
});

test("기존 공동 단계는 양쪽 목록에 제목만 표시하고 등록 해제된 저장소의 계획도 보존한다", { timeout: 30_000 }, async t => {
  const { task, phases, tasks, page, read } = await scopedWorkspace(t);
  const folder = join(tasks, "previous");
  await mkdir(folder);
  delete task.jointChecks;
  task.workspaces.push({ id: "old", repositoryId: "removed", path: "old" });
  task.phases.push({ id: "mixed", title: "기기 간 전송 결과 비교", file: "worldmap-plan-mixed.json" },
    { id: "old", title: "이전 기기의 기록 확인", file: "worldmap-plan-old.json" });
  phases.push({ ...phases[0], id: "mixed", workspaces: ["app", "server"] }, { ...phases[1], id: "old", workspaces: ["old"] });
  const common = join(folder, "worldmap-task.json");
  for (const [i, phase] of phases.entries()) await writeFile(join(folder, task.phases[i].file), JSON.stringify(phase));
  await writeFile(common, JSON.stringify(task));
  const rows = page.locator("#task-list .task-folder");
  await rows.nth(2).waitFor();
  const list = id => page.locator(`#task-list details[data-repository="${id}"] .task-folder`);
  for (const [id, titles] of [["photo-app", [0, 2]], ["photo-server", [1, 2]], ["", [3]]]) {
    const group = list(id);
    await group.locator("summary").click();
    assert.deepEqual(await group.getByRole("button").allTextContents(), titles.map(index => task.phases[index].title));
    assert.equal((await read()).scope, "task");
  }
  const mixed = rows.getByRole("button", { name: task.phases[2].title, exact: true });
  await mixed.last().press("Enter");
  const selected = await read();
  assert.equal(selected.repositoryId, "photo-server");
  assert.deepEqual(selected.phase.repositoryIds, ["photo-app", "photo-server"]);
  assert.equal(selected.phase.unassigned, true);
  await atomicSave(common, JSON.stringify({ ...task, title: task.title + " 확인" }));
  await page.locator("#task-title").filter({ hasText: task.title + " 확인" }).waitFor();
  assert.deepEqual(await mixed.evaluateAll(buttons => buttons.map(row => row.getAttribute("aria-pressed"))), ["false", "true"]);
  assert.equal((await read()).phaseId, "mixed");
  await list("").getByRole("button", { name: task.phases[3].title }).click();
  assert.deepEqual((await read()).phase.repositoryIds, ["removed"]);
  assert.deepEqual(JSON.parse(await readFile(join(folder, task.phases[2].file))), phases[2]);
});

function photoPlan() {
  const phase = {
    id: "limit", summary: "업로드 전에 사진 크기를 검사합니다.",
    changes: [{ id: "insert-limit", reason: "크기 기준을 넘은 사진 전송을 막습니다." }],
  };
  const task = {
    schemaVersion: 2, id: "photo-size", title: "사진 크기 검사",
    workspaces: [{ id: "app", repositoryId: "검증용 앱", path: "code/app" }],
    review: testReview(phase.summary),
    phases: [{ id: "limit", title: "크기 검사 추가", file: "worldmap-plan-limit.json" }],
  };
  return { task, phase };
}

test("세부 계획의 변경에 실제 PR 여러 개를 연결할 수 있고 미연결 계획도 읽는다", () => {
  const { task, phase } = photoPlan();
  const draft = parsePhasePlan(phase, phase.id);
  assert.equal(draft.changes[0].pullRequests, undefined);
  assert.deepEqual(parsePhasePlan({ ...phase, workspaces: ["app", "backend"] }, phase.id).workspaces, ["app", "backend"]);
  for (const workspaces of [[], ["app", "app"]]) {
    assert.throws(() => parsePhasePlan({ ...phase, workspaces }, phase.id), /작업 공간을 하나 이상 지정하고 중복/);
  }
  const withPullRequests = pullRequests => parsePhasePlan({
    ...phase, changes: [{ ...phase.changes[0], pullRequests }],
  }, phase.id);
  const references = [{ repository: "apple/swift-algorithms", number: 202 }, { repository: "apple/swift-algorithms", number: 224 }];
  const linked = withPullRequests(references);
  assert.deepEqual(linked.changes[0].pullRequests, references);
  assert.deepEqual(withPullRequests([]).changes[0].pullRequests, []);
  assert.equal(parseTaskPlan(task).review.change, phase.summary);
  assert.throws(() => withPullRequests(references[0]), /pullRequests.*목록/);
  assert.throws(() => withPullRequests([{ repository: "https://github.com/apple/swift-algorithms", number: 202 }]), /owner\/repo/);
  assert.throws(() => withPullRequests([{ repository: "apple/..", number: 202 }]), /owner\/repo/);
  for (const number of [0, -1, 1.5, "202"]) {
    assert.throws(() => withPullRequests([{ repository: "apple/swift-algorithms", number }]), /number/);
  }
});

test("설명형 계획의 선행 관계와 버전 및 작업 폴더 경계를 검사한다", () => {
  const { task } = photoPlan();
  const send = { id: "send", title: "전송", file: "worldmap-plan-send.json", dependsOn: ["limit"] };
  const input = { ...task, phases: [send, ...task.phases] };
  assert.deepEqual(phaseOrder(parseTaskPlan(input), "send").map(({ id }) => id), ["limit", "send"]);
  const cyclic = { ...input, phases: [send, { ...task.phases[0], dependsOn: ["send"] }] };
  assert.throws(() => phaseOrder(parseTaskPlan(cyclic), "send"), /순환/);
  assert.throws(() => parseTaskPlan({ ...task, phases: [{ ...send, file: "../worldmap-plan-send.json" }] }), /같은 작업 폴더/);
  assert.throws(() => parseTaskPlan({ ...task, schemaVersion: 1 }), /설명형 schemaVersion 2/);
});

test("Chrome MCP에서 앱과 서버 흐름, 실패와 재전송, 원문 및 전체 지도 복귀를 확인한다",
  { timeout: 45_000 }, async t => {
    const { root, project, after } = await makeWorkspace(t);
    const client = join(root, "photo-client"), backend = join(root, "photo-backend");
    const other = join(root, "other-code");
    const config = join(project, ".worldmap");
    const tasks = join(root, "tasks");
    const taskFolder = join(tasks, "photo");
    await Promise.all([config, taskFolder, join(client, "src"), join(client, "transport"), join(backend, "src"), other]
      .map(path => mkdir(path, { recursive: true })));
    for (const path of [client, backend, other]) execFileSync("git", ["init", "--quiet", path], { env: gitEnvironment });
    const clientSource = [
      "export function attachPhoto(photo: string) {", "  return sendPhoto(photo);", "}",
      "function sendPhoto(photo: string, failed = false) {", "  if (failed) return handleFailure(photo);",
      '  return fetch("/images", { method: "POST", body: photo });', "}",
      "function handleFailure(photo: string) {", "  return retryPhoto(photo);", "}",
      "function retryPhoto(photo: string) {", "  return sendPhoto(photo);", "}", "export function unrelated() {}",
    ].join("\n");
    const backendSource = [
      'import express from "express";', "const app = express();",
      "function receivePhoto(req, res) { res.sendStatus(202); }", 'app.post("/images", receivePhoto);',
    ].join("\n");
    const { task, phase } = photoPlan();
    task.workspaces[0].repositoryId = "photo-client";
    const backendFile = join(backend, "src", "routes.ts");
    await Promise.all([
      writeFile(join(client, "src", "photo.ts"), clientSource),
      writeFile(join(client, "src", "unused.ts"), "export function unused() {}\n"),
      writeFile(join(client, "transport", "upload.ts"), "export function upload() {}\n"),
      writeFile(backendFile, backendSource),
      writeFile(join(backend, "src", "photo.ts"), clientSource),
      writeFile(join(other, "Other.swift"), "struct Other { func run() {} }\n"),
      writeFile(join(config, "repository.json"), JSON.stringify({ repositories: [
        { id: "photo-client", path: client }, { id: "photo-backend", path: backend },
        { id: "other-code", path: other },
      ] })),
      writeFile(join(config, "tasks-folder.json"), JSON.stringify({ path: tasks })),
      writeFile(join(taskFolder, "worldmap-task.json"), JSON.stringify(task)),
      writeFile(join(taskFolder, "worldmap-plan-limit.json"), JSON.stringify(phase)),
    ]);
    const server = await startServer(project);
    after.push(() => server.stop());
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    after.unshift(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1280, height: 850 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(8_000);
    const call = await trackPageTools(page);
    await observeCallDrawing(page);
    const map = page.waitForResponse(async response => response.url().endsWith("/api/group") && response.ok() &&
      (await response.json()).repositories.filter(entry => entry.publication).length === 3);
    await page.goto(server.url);
    await map;
    const caption = page.locator("#map-flow-caption");
    const points = page.locator("#map-nodes .map-point");
    const relations = page.locator("#map-relations li");
    const source = page.locator("#node-source");
    const title = name => caption.getByRole("heading", { name, exact: true });
    const labels = async () => (await points.allTextContents()).sort();
    const expectSource = async (name, path, text) => {
      await page.locator("#map-nodes").getByRole("button", { name, exact: true }).click();
      await page.waitForFunction(snippet => document.getElementById("node-source-code").textContent.includes(snippet), text);
      assert.match(await page.locator("#node-source-location").innerText(), path);
    };
    const clientLocation = (symbol, line) => ({ repository: "photo-client", path: "src/photo.ts", symbol, line });
    const serverLocation = (symbol, line) => ({ repository: "photo-backend", path: "src/routes.ts", symbol, line });
    const attach = clientLocation("attachPhoto", 1), send = clientLocation("sendPhoto", 4);
    const failure = clientLocation("handleFailure", 8), retry = clientLocation("retryPhoto", 11);
    const receive = serverLocation("receivePhoto", 3);
    const flowName = "사진 전송과 재전송";
    const mapScale = () => page.locator("#map-nodes").evaluate(el => new DOMMatrix(el.style.transform).a);
    const initialScale = await mapScale();
    await page.locator("#zoom-map-in").click();
    await page.waitForFunction(scale => Math.abs(new DOMMatrix(document.querySelector("#map-nodes").style.transform).a -
      scale * 1.3) < .00001, initialScale);
    const overviewScale = await mapScale();
    const showFlow = () => call("show_code_flow", { title: flowName, start: attach, segments: [
      { kind: "call", from: attach, to: send },
      { kind: "request", from: send, to: receive, request: clientLocation("fetch", 6), route: serverLocation("app.post", 4) },
      { kind: "response", from: receive, to: send, requestSegment: 1, label: "202 Accepted" },
      { kind: "call", from: send, to: failure, label: "전송 실패" },
      { kind: "call", from: failure, to: retry, label: "재전송" },
      { kind: "call", from: retry, to: send, label: "기존 전송 재사용" },
    ] });
    assert.equal((await showFlow()).isError, false);
    await title(flowName).waitFor();
    assert.deepEqual(await labels(), ["attachPhoto", "handleFailure", "receivePhoto", "retryPhoto", "sendPhoto"]);
    assert.deepEqual(await relations.allTextContents(), [
      "photo-client / attachPhoto → photo-client / sendPhoto",
      "photo-client / sendPhoto → photo-backend / receivePhoto (POST /images)",
      "photo-backend / receivePhoto → photo-client / sendPhoto (202 Accepted)",
      "photo-client / sendPhoto → photo-client / handleFailure (전송 실패)",
      "photo-client / handleFailure → photo-client / retryPhoto (재전송)",
      "photo-client / retryPhoto → photo-client / sendPhoto (기존 전송 재사용)",
    ]);
    await page.waitForFunction(() => window.callCurves.length > 0);
    await checkReadOnlyLinks(page);
    const flowScale = await page.locator("#map-nodes").evaluate(el => new DOMMatrix(el.style.transform).a);
    await expectSource("sendPhoto", /photo-client \/ src\/photo\.ts:4/, 'fetch("/images"');
    await page.getByRole("button", { name: "코드 창 닫기" }).press("Escape");
    assert.equal(await page.locator("#map-nodes").evaluate(el => new DOMMatrix(el.style.transform).a), flowScale);
    await expectSource("receivePhoto", /photo-backend \/ src\/routes\.ts:3/, "res.sendStatus(202)");
    await showTasks(page);
    await openTask(page, task.title);
    await caption.waitFor({ state: "hidden" });
    await page.locator("#show-base-map").click();
    await title("사진 전송과 재전송").waitFor();
    const selected = page.locator('#map-nodes [aria-pressed="true"]');
    const expectOverview = async () => {
      await caption.waitFor({ state: "hidden" });
      assert.equal(await source.isVisible(), false);
      assert.equal(await page.locator("#map-folder-path").isVisible(), false);
      assert.equal(await selected.count(), 0);
      assert.deepEqual(await page.locator("#map-nodes h2").allTextContents(), ["photo-client", "photo-backend", "other-code"]);
      assert.deepEqual(await labels(), ["Other.swift", "src", "src", "transport"]);
    };
    assert.equal(await selected.innerText(), "receivePhoto");
    assert.equal(await source.isVisible(), false);

    await page.getByRole("button", { name: "전체 지도 보기" }).press("Enter");
    await expectOverview();
    await page.waitForTimeout(450);
    assert.equal(await mapScale(), overviewScale);
    const offset = () => page.locator("#map-nodes").evaluate(el => new DOMMatrix(el.style.transform).e);
    const previousX = await offset();
    await page.keyboard.press("ArrowRight");
    assert.ok(Math.abs(await offset() - previousX + 50) < .001);
    await page.locator("#reset-map-view").click();
    await page.getByRole("region", { name: "photo-client", exact: true })
      .getByRole("button", { name: "src", exact: true }).click();
    await expectSource("photo.ts", /photo-client \/ src\/photo\.ts:1/, "attachPhoto");
    await page.getByRole("button", { name: "코드 창 닫기" }).press("Escape");
    await page.getByRole("navigation", { name: "지도 폴더 경로" }).getByRole("button", { name: "전체 지도", exact: true }).click();
    await expectSource("Other.swift", /other-code \/ Other\.swift:1/, "struct Other");
    await page.getByRole("button", { name: "코드 창 닫기" }).press("Escape");
    await page.getByRole("button", { name: "뒤로 가기" }).click();
    assert.deepEqual(await labels(), ["Other.swift", "src", "src", "transport"]);
    await page.getByRole("button", { name: "뒤로 가기" }).click();
    assert.equal(await selected.innerText(), "photo.ts");
    assert.equal((await showFlow()).isError, false);
    await title(flowName).waitFor();
    assert.equal(await page.getByRole("button", { name: "앞으로 가기" }).isDisabled(), true);
    await page.getByRole("button", { name: "전체 지도 보기" }).click();
    await expectOverview();
    await page.getByRole("button", { name: "뒤로 가기" }).click();
    assert.equal(await selected.innerText(), "photo.ts");
    await page.getByRole("button", { name: "앞으로 가기" }).click();
    await expectOverview();
    assert.equal((await showFlow()).isError, false);
    await title(flowName).waitFor();
    await expectSource("receivePhoto", /photo-backend \/ src\/routes\.ts:3/, "res.sendStatus(202)");
    await page.keyboard.press("Escape");
    const tree = page.locator('[data-search-repository="photo-client"]').locator("..");
    await page.getByRole("tab", { name: "파일 탐색기" }).click();
    await tree.locator('summary[aria-label="photo-client 목록"]').click();
    await tree.locator('summary[aria-label="src 목록"]').click();
    await tree.getByRole("button", { name: "photo.ts", exact: true }).click();
    await source.locator("#node-source-code").getByText("unrelated", { exact: true }).waitFor();
    await writeFile(backendFile, backendSource.replaceAll("receivePhoto", "receiveNew"));
    await page.locator("#map-flow-boundary").waitFor();
    assert.equal(await source.isVisible(), true);
    assert.equal(await source.locator("#node-source-code").textContent(), clientSource);
    assert.deepEqual(await labels(), ["attachPhoto", "handleFailure", "retryPhoto", "sendPhoto"]);
    await page.reload();
    await page.getByRole("region", { name: "photo-backend", exact: true })
      .getByRole("button", { name: "src", exact: true }).click();
    await page.locator("#map-nodes").getByRole("button", { name: "routes.ts" }).waitFor();
    assert.equal(await caption.isVisible(), false);
    const hierarchyName = "사진 선택부터 전송까지";
    const showHierarchy = (fileReference = false) => call("show_code_flow", {
      title: hierarchyName, layout: "hierarchy", start: attach,
      segments: [{ kind: "call", from: attach, to: send, label: "지도에서 숨길 연결 설명" }],
      references: [
        { repository: "photo-client", path: "transport/upload.ts", symbol: "upload", line: 1 },
        ...(fileReference ? [{ repository: "photo-client", path: "src/photo.ts" }] : []),
      ],
    });
    const marker = name => page.locator("#map-nodes").getByRole("button", { name, exact: true });
    for (const width of [1280, 520]) {
      await page.setViewportSize({ width, height: 850 });
      assert.equal((await showHierarchy()).isError, false);
      await title(hierarchyName).waitFor();
      assert.deepEqual(await labels(), ["src", "transport"]);
      assert.equal(await marker("src").getAttribute("data-flow-focus"), "true");
      await marker("src").click();
      assert.deepEqual(await labels(), ["photo.ts"]);
      assert.equal(await marker("photo.ts").getAttribute("aria-expanded"), "false");
      await marker("photo.ts").click();
      assert.equal(await marker("photo.ts").getAttribute("aria-expanded"), "true");
      assert.equal(await source.isVisible(), false);
      assert.deepEqual(await labels(), ["attachPhoto", "photo.ts", "sendPhoto"]);
      assert.deepEqual(await relations.allTextContents(), ["photo-client / attachPhoto → photo-client / sendPhoto"]);
      await expectSource("attachPhoto", /photo-client \/ src\/photo\.ts:1/, "sendPhoto");
      await page.getByRole("button", { name: "코드 창 닫기" }).press("Escape");
      await marker("photo.ts").click();
      assert.deepEqual(await labels(), ["photo.ts"]);
      await page.getByRole("button", { name: "흐름 지도", exact: true }).click();
      await marker("transport").click();
      await marker("upload.ts").click();
      assert.deepEqual(await labels(), ["upload", "upload.ts"]);
      assert.deepEqual(await relations.allTextContents(), []);
      await page.getByRole("button", { name: "전체 지도 보기" }).click();
      await expectOverview();
    }

    const backendAttach = { ...attach, repository: "photo-backend" };
    const showShared = (start, reference) => call("show_code_flow", {
      title: hierarchyName, layout: "hierarchy", start, references: [reference],
    });
    const focus = page.locator('#map-nodes [data-flow-focus="true"]');
    assert.equal((await showShared(attach, backendAttach)).isError, false);
    assert.equal(await focus.locator("xpath=ancestor::section[1]").getAttribute("data-repository"), "photo-client");
    assert.equal((await showShared(backendAttach, attach)).isError, false);
    assert.equal(await focus.locator("xpath=ancestor::section[1]").getAttribute("data-repository"), "photo-backend");

    const exitFlow = page.getByRole("button", { name: "전체 지도 보기", exact: true });
    await exitFlow.click();
    await expectOverview();
    await page.setViewportSize({ width: 1280, height: 850 });
    const explorer = page.getByRole("tabpanel", { name: "파일 탐색기" });
    const backendName = explorer.getByRole("button", { name: "photo-backend", exact: true });
    const backendToggle = explorer.locator('summary[aria-label="photo-backend 목록"]');
    const backendFiles = backendName.locator("..");
    const searchScope = page.locator("#map-search-scope");
    const sidebarState = () => page.locator("#sidebar").evaluate(node => ({
      scroll: node.scrollTop,
      open: Array.from(node.querySelectorAll("#directory-list details[open]"), item => item.dataset.path),
    }));
    await explorer.getByRole("button", { name: "photo-client", exact: true }).click();
    assert.equal((await showHierarchy()).isError, false);
    await backendToggle.click();
    await backendToggle.press("Space");
    assert.equal(await backendFiles.getByText("src", { exact: true }).isVisible(), false);
    await backendToggle.press("Enter");
    assert.equal(await backendFiles.getByText("src", { exact: true }).isVisible(), true);
    assert.equal(await searchScope.innerText(), "photo-client");
    assert.equal(await caption.isVisible(), true);
    await backendFiles.getByRole("button", { name: "src", exact: true }).click();
    assert.equal(await caption.isVisible(), false);
    assert.equal(await searchScope.innerText(), "photo-backend");
    assert.deepEqual(await labels(), ["photo.ts", "routes.ts"]);
    assert.equal((await showHierarchy()).isError, false);
    await backendName.press("Enter");
    assert.equal(await caption.isVisible(), false);
    assert.deepEqual(await labels(), ["src"]);
    assert.equal(await page.locator("#map-folder-path [aria-current]").innerText(), "photo-backend");
    assert.equal(await backendFiles.getByText("src", { exact: true }).isVisible(), true);
    await page.locator("#map-folder-path button").first().click();
    await expectOverview();
    await explorer.locator('summary[aria-label="photo-client 목록"]').click();
    const clientFiles = explorer.getByRole("button", { name: "photo-client", exact: true }).locator("..");
    await clientFiles.locator('summary[aria-label="src 목록"]').click();
    await backendFiles.locator('summary[aria-label="src 목록"]').click();
    const clientFile = clientFiles.getByRole("button", { name: "photo.ts", exact: true });
    const closeSource = page.getByRole("button", { name: "코드 창 닫기" });
    for (const show of [() => showHierarchy(true), showHierarchy, showFlow]) {
      assert.equal((await show()).isError, false);
      if (show === showFlow) {
        await marker("sendPhoto").click();
        await closeSource.press("Escape");
        assert.equal(await selected.innerText(), "sendPhoto");
      }
      await clientFile.click();
      await page.locator("#node-source-code").getByText("unrelated", { exact: true }).waitFor();
      assert.equal(await caption.isVisible(), true);
      assert.equal(await searchScope.innerText(), "photo-client");
      assert.equal(await page.locator("#node-source-code").textContent(), clientSource);
      await closeSource.click();
      assert.equal(await caption.isVisible(), true);
      if (show === showFlow) assert.equal(await selected.innerText(), "sendPhoto");
      assert.ok((await labels()).includes("sendPhoto"));
      assert.ok((await relations.allTextContents()).some(row => row.includes("attachPhoto → photo-client / sendPhoto")));
      await exitFlow.click();
      await expectOverview();
    }
    for (const [list, name, repository] of [[clientFiles, "unused.ts", "photo-client"], [backendFiles, "photo.ts", "photo-backend"]]) {
      assert.equal((await showHierarchy()).isError, false);
      await list.getByRole("button", { name, exact: true }).click();
      await page.locator("#node-source-code .token.keyword").first().waitFor();
      assert.equal(await caption.isVisible(), false);
      assert.equal(await searchScope.innerText(), repository);
      assert.equal(await page.locator("#map-nodes").getAttribute("data-spatial-folder"), "");
      assert.equal(await selected.innerText(), name);
      assert.equal(await page.locator("#map-folder-path [aria-current]").innerText(), "src");
      assert.deepEqual(await page.locator("#map-nodes .map-cluster").evaluateAll(items => items.map(item => item.dataset.repository)), [repository]);
      await closeSource.press("Escape");
      assert.equal(await selected.count(), 0);
      assert.equal(await page.locator("#map-folder-path [aria-current]").innerText(), "src");
      await page.locator("#map-folder-path button").first().click();
    }
    const initialSidebar = await sidebarState();
    await expectSource("Other.swift", /other-code \/ Other\.swift:1/, "struct Other");
    await page.getByRole("button", { name: "코드 창 닫기" }).press("Escape");
    assert.deepEqual(await sidebarState(), initialSidebar);
    await page.locator('[data-search-repository="photo-client"]').click();
    const search = page.getByRole("searchbox", { name: "기능 검색" });
    await search.fill("attachPhoto");
    const request = page.waitForRequest(req => new URL(req.url()).pathname === "/api/search");
    await search.press("Enter");
    assert.equal(new URL((await request).url()).searchParams.get("repository"), "photo-client");
    await page.locator("#map-search-results button").filter({ hasText: /^attachPhoto/ }).click();
    await page.getByRole("button", { name: "코드 창 닫기" }).press("Escape");
    await search.fill("");
    await search.press("Escape");
    assert.equal(await selected.innerText(), "attachPhoto");
    assert.equal((await showHierarchy()).isError, false);
    await marker("src").click();
    await marker("photo.ts").click();
    await exitFlow.click();
    await expectOverview();
    const clientName = explorer.getByRole("button", { name: "photo-client", exact: true });
    await clientName.focus();
    await writeFile(join(client, "src", "added.ts"), "export function added() {}\n");
    await clientFiles.getByRole("button", { name: "added.ts", exact: true }).waitFor();
    await page.keyboard.press("Enter");
    assert.equal(await page.locator("#map-folder-path [aria-current]").innerText(), "photo-client");
    const published = page.waitForResponse(async response => response.url().endsWith("/api/group") && response.ok() &&
      (await response.json()).repositories.some(entry => entry.repository.id === "photo-backend" &&
        entry.graph?.nodes.some(node => node.label === "receivePhoto")));
    await atomicSave(backendFile, backendSource);
    await published;
    assert.equal((await showFlow()).isError, false);
    await marker("receivePhoto").waitFor();
    await backendFiles.getByRole("button", { name: "routes.ts", exact: true }).click();
    await page.locator("#node-source-code").getByText("receivePhoto", { exact: true }).first().waitFor();
    await atomicSave(backendFile, backendSource.replaceAll("receivePhoto", "receiveNew"));
    await page.locator("#map-flow-boundary").waitFor();
    await source.waitFor({ state: "hidden" });
    assert.equal(await caption.isVisible(), true);
    assert.ok((await labels()).includes("sendPhoto"));
    t.diagnostic(`Chrome ${browser.version()}에서 앱과 서버의 원문, 흐름 지도 복귀, 1280px 및 520px에서 폴더와 파일 확장을 확인했습니다.`);
  });

async function connectionApi(url) {
  const headers = { "x-world-map-project": (await fetch(url)).headers.get("x-world-map-project") };
  const api = async (body, status = 200) => {
    const response = await fetch(url + "/api/connections", body ? {
      method: "POST", headers: { ...headers, origin: url, "content-type": "application/json" },
      body: JSON.stringify(body),
    } : { headers });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  };
  const endpoint = async (entry, label, fragment) => {
    const node = entry.graph.nodes.find(node => node.label === label);
    const query = new URLSearchParams({ repository: entry.repository.id, node: node.id, publication: entry.publication });
    const source = await (await fetch(url + "/api/node-source?" + query)).json();
    const lines = source.text.split("\n");
    const offset = lines.findIndex(line => line.includes(fragment));
    assert.ok(offset >= 0);
    return { repository: entry.repository.id, node: node.id, path: node.path, publication: entry.publication,
      line: source.line + offset, lines: 1, digest: createHash("sha256").update(lines[offset]).digest("hex") };
  };
  return { api, endpoint };
}

test("Chrome에서 Swift 앱과 백엔드의 HTTP 흐름 및 원문을 열고 중복 라우트는 연결하지 않는다",
  { timeout: 35_000 }, async t => {
    const { root, project, after } = await makeWorkspace(t);
    const config = join(project, ".worldmap");
    const repositories = ["photo-swift", "photo-backend", "photo-alternate"].map(id => ({ id, path: join(root, id) }));
    const [app, backend, alternate] = repositories;
    await mkdir(config);
    for (const { path } of repositories) {
      await mkdir(join(path, "src"), { recursive: true });
      execFileSync("git", ["init", "--quiet", path], { env: gitEnvironment });
    }
    const swift = [
      "import Foundation", "struct PhotoSender {",
      "  func attachPhoto(_ photo: Data) async throws -> Data {",
      "    return try await sendPhoto(photo)", "  }",
      "  func sendPhoto(_ photo: Data) async throws -> Data {",
      '    guard let endpoint = URL(string: "https://photos.example.invalid/images") else { throw URLError(.badURL) }',
      "    var request = URLRequest(url: endpoint)", '    request.httpMethod = "POST"',
      '    request.setValue("image/jpeg", forHTTPHeaderField: "Content-Type")',
      "    return try await URLSession.shared.upload(for: request, from: photo).0", "  }", "}",
    ].join("\n");
    const route = [
      'import express from "express";', "const app = express();",
      "function receivePhoto(req, res) { res.sendStatus(202); }", 'app.post("/images", receivePhoto);',
    ].join("\n");
    const alternateFile = join(alternate.path, "src", "routes.ts");
    await Promise.all([
      writeFile(join(config, "repository.json"), JSON.stringify({ repositories })),
      writeFile(join(app.path, "src", "PhotoSender.swift"), swift),
      writeFile(join(backend.path, "src", "routes.ts"), route),
      writeFile(alternateFile, route.replace("/images", "/other")),
    ]);
    const server = await startServer(project);
    after.push(() => server.stop());
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    after.unshift(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1280, height: 850 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(8_000);
    const call = await trackPageTools(page);
    const published = page.waitForResponse(async response => response.url().endsWith("/api/group") && response.ok() &&
      (await response.json()).repositories.filter(entry => entry.publication).length === repositories.length);
    await page.goto(server.url);
    const group = await (await published).json();
    assert.deepEqual(group.connections, [{ from: app.id, to: backend.id, method: "POST", path: "/images", ambiguous: false }]);
    const swiftLocation = (symbol, line) => ({ repository: app.id, path: "src/PhotoSender.swift", symbol, line });
    const attach = swiftLocation("attachPhoto(_:)", 3), send = swiftLocation("sendPhoto(_:)", 6);
    const receive = { repository: backend.id, path: "src/routes.ts", symbol: "receivePhoto", line: 3 };
    const showFlow = () => call("show_code_flow", { title: "Swift 사진 첨부와 전송", start: attach, segments: [
      { kind: "call", from: attach, to: send },
      { kind: "request", from: send, to: receive, request: swiftLocation("URLSession.shared.upload", 11),
        route: { ...receive, symbol: "app.post", line: 4 } },
      { kind: "response", from: receive, to: swiftLocation("sendPhoto", 11), requestSegment: 1, label: "202 Accepted" },
    ] });
    const result = await showFlow();
    assert.equal(result.isError, false);
    await page.getByRole("heading", { name: "Swift 사진 첨부와 전송" }).waitFor();
    const relations = page.locator("#map-relations li");
    const expected = [
      "photo-swift / attachPhoto(_:) → photo-swift / sendPhoto(_:)",
      "photo-swift / sendPhoto(_:) → photo-backend / receivePhoto (POST /images)",
      "photo-backend / receivePhoto → photo-swift / sendPhoto(_:) (202 Accepted)",
    ];
    assert.deepEqual(await relations.allTextContents(), expected);
    const markers = page.locator("#map-nodes");
    await markers.getByRole("button", { name: "sendPhoto(_:)", exact: true }).click();
    const source = page.locator("#node-source");
    const read = async (pattern, snippet) => {
      await source.locator("#node-source-body").waitFor();
      assert.match(await source.locator("#node-source-location").innerText(), pattern);
      assert.ok((await source.locator("#node-source-code").innerText()).includes(snippet));
      await page.getByRole("button", { name: "코드 창 닫기" }).click();
    };
    await read(/photo-swift \/ src\/PhotoSender\.swift:6/, "URLSession.shared.upload");
    await markers.getByRole("button", { name: "receivePhoto", exact: true }).click();
    await read(/photo-backend \/ src\/routes\.ts:3/, "res.sendStatus(202)");
    await page.getByRole("button", { name: "전체 지도 보기" }).click();
    const { api, endpoint } = await connectionApi(server.url);
    const from = await endpoint(group.repositories[0], send.symbol, "URLSession.shared.upload");
    const to = await endpoint(group.repositories[1], "routes.ts", "app.post");
    await api({ id: "upload", revision: (await api()).revision, from, to, http: { method: "POST", path: "/images" } });
    await relations.getByText("photo-swift sendPhoto(_:) → photo-backend routes.ts", { exact: true }).waitFor({ state: "attached" });
    assert.equal(await relations.count(), 1);
    assert.equal((await showFlow()).isError, false);
    assert.deepEqual(await relations.allTextContents(), expected);
    assert.equal(await page.locator("#map-flow-boundary").isVisible(), false);
    await writeFile(alternateFile, route);
    await page.locator("#map-flow-boundary").waitFor();
    assert.deepEqual(await relations.allTextContents(), [
      "photo-swift / attachPhoto(_:) → photo-swift / sendPhoto(_:)",
    ]);
    assert.equal(await markers.getByRole("button", { name: "receivePhoto", exact: true }).count(), 0);
    await page.getByRole("button", { name: "전체 지도 보기" }).click();
    await page.locator("#map-flow-caption").waitFor({ state: "hidden" });
    t.diagnostic(`Chrome ${browser.version()}에서 Swift 요청과 응답, 양쪽 원문 및 중복 라우트 보류를 확인했습니다.`);
  });

test("사진 재전송 작업의 구현 방향과 단계별 구현 상세 및 테스트를 Chrome에서 구분한다", { timeout: 25_000 }, async t => {
  const { root, project, repository, after } = await makeFixture(t, "photo-message");
  const tasks = join(root, "tasks");
  const folder = join(tasks, "photo-retry");
  await mkdir(folder, { recursive: true });
  await mkdir(join(project, ".worldmap"));
  await writeFile(join(project, ".worldmap", "repository.json"), JSON.stringify({ id: "photo-message", path: repository }));
  const task = {
    schemaVersion: 2, id: "photo-retry", title: "사진 메시지 전송과 재전송",
    workspaces: [{ id: "photo", repositoryId: "photo-message", path: "code/photo" }],
    phases: [
      { id: "server", title: "서버 메시지 API", file: "worldmap-plan-server.json" },
      { id: "app", title: "앱 재전송", file: "worldmap-plan-app.json", dependsOn: ["server"] },
    ],
    review: {
      problem: "사진을 이미 올린 메시지가 전송에 실패하면, 같은 사진을 다시 올리는 동안 재전송이 늦어집니다.",
      intent: "사진 업로드를 한 번으로 줄입니다.",
      change: "첫 업로드에서 받은 사진 식별자를 보관하고, 재전송에서 기존 사진으로 메시지만 다시 보냅니다.",
      approach: {
        technology: "Swift, Express",
        method: "앱과 서버는 같은 사진 식별자를 사용합니다. 서버가 만료를 알리면 앱은 새 사진 선택을 안내합니다.",
        reason: "유효한 사진은 재사용하고 만료된 사진으로는 전송하지 않습니다.",
      },
      examples: ["사진을 첨부한 메시지의 첫 전송이 실패한 뒤 다시 보냅니다."],
      acceptance: ["사진이 유효하면 한 번만 업로드하고 재전송에 성공합니다.", "사진이 만료되면 새 사진 선택을 안내합니다."],
      tests: [{ name: "단계가 지정되지 않은 기존 검사", steps: "공통 저장본의 검사입니다.", expected: "단계에 배정하기 전까지 보류합니다." }],
    },
  };
  const serverPhase = {
    id: "server", summary: "사진 식별자를 확인한 뒤 메시지를 저장합니다.",
    changes: [{ id: "server-photo", reason: "만료된 사진에는 전용 응답을 반환합니다." }],
    tests: [
      { name: "기존 사진 식별자 연결", steps: "발급된 유효한 사진 식별자로 메시지를 보냅니다.", expected: "기존 사진이 연결된 메시지가 한 건 저장됩니다." },
      { name: "만료된 사진 식별자 응답", steps: "만료된 사진 식별자로 메시지를 보냅니다.", expected: "`PHOTO_EXPIRED`를 반환하고 메시지를 저장하지 않습니다." },
    ],
  };
  const appPhase = {
    id: "app", summary: "실패한 메시지와 사진 식별자를 보관합니다.",
    approach: {
      technology: "`Swift`",
      method: "전송에 실패한 메시지에서 `photoID`를 꺼냅니다.",
      reason: "두 번째 전송에서도 같은 사진을 쓰기 위해서입니다.",
      architectureImpact: "앱의 재전송이 실패한 메시지의 사진 식별자를 사용합니다.",
      alternatives: [
        { name: "기존 사진 재사용", selected: true, intent: "사진 식별자로 전송합니다.", architectureImpact: "메시지의 식별자를 읽습니다.",
          advantages: "업로드를 한 번 합니다.", disadvantages: "사진 만료를 확인합니다.", tradeoff: "이전 업로드 결과를 보관합니다." },
        { name: "새로 업로드", intent: "사진을 다시 올립니다.", architectureImpact: "재전송 때 업로드를 호출합니다.",
          advantages: "새 식별자를 사용할 수 있습니다.", disadvantages: "업로드가 반복됩니다.", tradeoff: "업로드 시간을 다시 씁니다." },
      ],
    },
    changes: [{ id: "app-resend", reason: "기존 사진 식별자로 메시지만 다시 보냅니다." }],
    tests: [
      { name: "기존 사진으로 메시지만 재전송", steps: "사진을 한 번 올리고 첫 전송을 실패시킨 뒤 재전송을 누릅니다.", expected: "사진을 추가 업로드하지 않고 같은 식별자로 전송에 성공합니다." },
      { name: "사진 만료 안내", steps: "재전송 요청에 서버가 `PHOTO_EXPIRED`를 응답하게 합니다.", expected: "앱이 새 사진 선택을 안내합니다." },
    ],
  };
  const serverPath = join(folder, task.phases[0].file);
  await Promise.all([
    writeFile(join(folder, "worldmap-task.json"), JSON.stringify(task)),
    writeFile(serverPath, JSON.stringify(serverPhase)),
    writeFile(join(folder, task.phases[1].file), JSON.stringify(appPhase)),
  ]);
  const server = await startServer(project, undefined, ["--tasks-dir", tasks]);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ baseURL: server.url, viewport: { width: 1280, height: 620 } });
  page.setDefaultTimeout(8000);
  await page.goto("/");
  await showTasks(page);
  await openTask(page, task.title);
  const work = page.getByRole("tabpanel", { name: "작업 계획", exact: true });
  const testsTab = page.getByRole("tab", { name: "테스트 계획", exact: true });
  const testsPanel = page.getByRole("tabpanel", { name: "테스트 계획", exact: true });
  await work.getByText(task.review.problem, { exact: true }).waitFor();
  assert.deepEqual(await work.getByRole("heading", { level: 2 }).allTextContents(),
    ["해결할 문제", "의도와 바뀌는 동작", "완료 기준", "구현 방향"]);
  assert.ok(await work.getByText(task.review.intent, { exact: true }).isVisible());
  assert.ok(await work.getByText(task.review.change, { exact: true }).isVisible());
  assert.equal(await testsTab.count(), 0);
  const direction = work.getByRole("region", { name: "구현 방향", exact: true });
  await direction.getByText(task.review.approach.method, { exact: true }).waitFor();
  assert.equal(await work.getByText(appPhase.approach.reason, { exact: true }).count(), 0);

  for (const phase of [appPhase, serverPhase]) {
    const reference = task.phases.find(item => item.id === phase.id);
    await page.getByRole("button", { name: reference.title, exact: true }).click();
    await work.getByText(phase.summary, { exact: true }).waitFor();
    assert.equal(await direction.isVisible(), false);
    const detail = work.getByRole("heading", { name: "구현 상세", exact: true });
    if (phase.approach) {
      await detail.waitFor();
      const method = work.getByRole("region", { name: "구현 방식", exact: true });
      assert.deepEqual(await method.locator("code").allTextContents(), ["Swift", "photoID"]);
      assert.ok(await method.getByText(phase.approach.architectureImpact, { exact: true }).isVisible());
      assert.ok(await work.getByText(phase.approach.reason, { exact: true }).isVisible());
      assert.ok(await work.getByRole("columnheader", { name: "기존 사진 재사용 채택안", exact: true }).isVisible());
      assert.ok(await work.getByRole("columnheader", { name: "새로 업로드", exact: true }).isVisible());
    } else {
      assert.equal(await detail.isVisible(), false);
      assert.ok(await work.getByText(phase.changes[0].reason, { exact: true }).isVisible());
    }
    await testsTab.click();
    await testsPanel.getByRole("heading", { name: reference.title, exact: true }).waitFor();
    assert.deepEqual(await testsPanel.getByRole("article").getByRole("heading").allTextContents(), phase.tests.map(test => test.name));
  }
  const { tests, ...serverWithoutTests } = serverPhase;
  await atomicSave(serverPath, JSON.stringify(serverWithoutTests));
  await testsPanel.getByText("이 단계에 등록된 테스트 계획이 없습니다.", { exact: true }).waitFor();
  assert.equal(await testsPanel.getByText(task.review.tests[0].name).count(), 0);
  await page.getByRole("button", { name: "앱 재전송", exact: true }).click();
  await work.getByText(appPhase.approach.reason, { exact: true }).waitFor();
  await openTask(page, task.title);
  assert.equal(await testsTab.count(), 0);
  assert.ok(await work.getByText(task.review.approach.method, { exact: true }).isVisible());
  assert.equal(await work.getByText(appPhase.approach.reason, { exact: true }).count(), 0);
  t.diagnostic("Chrome " + browser.version() + "에서 구현 방향과 세부 구현 상세, 기존 단계의 변경 내용 및 테스트를 확인했습니다.");
});

test("설명형 작업은 Chrome에서 갱신하고 최신 계획만 승인한다", { timeout: 45_000 }, async t => {
  const { root, project, repository, after } = await makeFixture(t);
  const git = (...args) => execFileSync("git", ["-C", repository, ...args], { env: gitEnvironment, encoding: "utf8" }).trimEnd();
  git("add", ".");
  git("-c", "user.name=World Map Test", "-c", "user.email=worldmap@example.invalid", "commit", "--quiet", "--no-gpg-sign", "-m", "검증 기준");
  const baseCommit = git("rev-parse", "HEAD");
  const tasks = join(root, "tasks");
  const folder = join(tasks, "search");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "worldmap-plan-search.json"), JSON.stringify({
    id: "search", summary: "검색 입력 처리와 회귀 검증을 함께 계획합니다.",
    changes: [{ id: "input", reason: "중복 검색 요청을 줄입니다." }],
  }));
  await writeFile(join(folder, "worldmap-task.json"), JSON.stringify({
    schemaVersion: 2, id: "search", title: "검색 입력 개선",
    workspaces: [{ id: "app", repositoryId: "photo-repo", path: "app" }],
    implementation: [{ workspace: "app", baseCommit }],
    phases: [{ id: "search", title: "검색 입력", file: "worldmap-plan-search.json", dependsOn: [] }],
    review: {
      change: "검색창에 연속 입력하면 마지막 검색어의 결과를 표시합니다.",
      intent: "입력할 때마다 발생하는 검색 요청을 줄입니다.",
      approach: {
        technology: "`Swift` `Combine` `debounce`",
        method: "마지막 입력 뒤 `300ms`를 기다립니다.",
        architectureImpact: "검색 모델이 검색 요청을 보낼 시점을 결정합니다.",
        reason: "입력 중 요청을 줄입니다.",
        alternatives: [{
          name: "대기 작업을 `Task`로 관리",
          intent: "새 입력마다 대기를 취소하고 300ms 뒤에 마지막 검색어를 전달합니다.",
          architectureImpact: "검색 모델이 현재 작업과 취소 시점을 관리합니다.",
          advantages: "대기와 검색을 한 작업으로 제어할 수 있습니다.",
          disadvantages: "모델 종료 시 작업 취소를 추가로 처리합니다.",
          tradeoff: "요청 수명을 직접 제어하려면 작업 상태와 취소 경로를 관리해야 합니다.",
        }, {
          name: "Combine `debounce`",
          selected: true,
          intent: "입력이 멈추면 300ms 뒤에 검색합니다.",
          architectureImpact: "기존 검색어 구독에 대기 처리를 추가합니다.",
          advantages: "기존 검색 함수와 입력 흐름을 재사용합니다.",
          disadvantages: "시작된 검색의 취소는 별도 처리입니다.",
          tradeoff: "검색 호출 시점만 제어합니다.",
        }, {
          name: "타이머 재설정",
          intent: "새 입력마다 타이머를 다시 예약합니다.",
          architectureImpact: "검색 모델에 타이머를 관리할 책임이 추가됩니다.",
          advantages: "기존 입력 이벤트를 재사용합니다.",
          disadvantages: "모델 종료 시 타이머를 해제해야 합니다.",
          tradeoff: "대기 규칙을 직접 제어하고 타이머 수명도 관리합니다.",
        }, {
          name: "일정 간격으로 제한",
          intent: "입력 중에는 정해진 간격마다 최신 검색어로 검색합니다.",
          architectureImpact: "검색어 구독에서 검색 호출 주기를 제한합니다.",
          advantages: "계속 입력해도 중간 결과를 볼 수 있습니다.",
          disadvantages: "입력 중에 검색 요청이 나갑니다.",
          tradeoff: "중간 결과를 얻고 입력 중에도 검색 요청이 발생합니다.",
        }, {
          name: "검색 버튼으로 실행",
          intent: "사용자가 검색 버튼을 누르면 현재 검색어로 검색합니다.",
          architectureImpact: "검색 버튼을 기존 검색 함수에 연결합니다.",
          advantages: "사용자가 요청 시점을 직접 결정합니다.",
          disadvantages: "검색하려면 버튼을 눌러야 합니다.",
          tradeoff: "불필요한 요청을 줄이면서 검색 호출을 수동 조작에 맡깁니다.",
        }],
      },
      examples: ["고양이까지 입력하면 300ms 뒤에 한 번 검색합니다."],
      analogy: "입력할 때마다 타이머를 처음부터 맞춥니다.",
      acceptance: ["300ms 안에 연속 입력하면 마지막 검색어만 요청합니다."],
    },
  }));
  await mkdir(join(project, ".worldmap"));
  await writeFile(join(project, ".worldmap", "repository.json"), JSON.stringify({ id: "photo-repo", path: repository }));
  const server = await startServer(project, undefined, ["--tasks-dir", tasks]);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ baseURL: server.url, viewport: { width: 1560, height: 980 } });
  page.setDefaultTimeout(8000);
  await page.goto(server.url);
  await page.locator("#base-map").waitFor();
  await page.waitForURL(url => url.hash.startsWith("#wmView="));
  const tab = page.url();
  await showTasks(page);
  const review = page.getByRole("tabpanel", { name: "작업 계획", exact: true });
  await openTask(page, "검색 입력 개선");
  const path = join(folder, "worldmap-task.json");
  const problem = review.getByRole("region", { name: "해결할 문제", exact: true });
  await problem.getByText("입력할 때마다 발생하는 검색 요청을 줄입니다.", { exact: true }).waitFor();
  assert.deepEqual(await review.getByRole("heading", { level: 2 }).allTextContents(),
    ["해결할 문제", "의도와 바뀌는 동작", "완료 기준", "구현 방향"]);
  await review.getByText("마지막 입력 뒤 300ms를 기다립니다.", { exact: true }).waitFor();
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
  await page.setViewportSize({ width: 640, height: 980 });
  await tables.nth(2).waitFor();
  assert.deepEqual(await headers(), [
    ["검토 기준", "대기 작업을 Task로 관리", "Combine debounce 채택안"],
    ["검토 기준", "타이머 재설정", "일정 간격으로 제한"],
    ["검토 기준", "검색 버튼으로 실행"],
  ]);
  assert.equal(await alternatives.getByText("채택안", { exact: true }).count(), 1);
  assert.ok(await tables.evaluateAll(items => items.every(table => table.scrollWidth <= table.clientWidth)));
  await page.setViewportSize({ width: 1560, height: 980 });
  await tables.nth(2).waitFor({ state: "detached" });
  assert.deepEqual(await headers(), wideGroups);
  assert.ok(await review.getByText("입력할 때마다 타이머를 처음부터 맞춥니다.", { exact: true }).isVisible());
  assert.equal(await page.locator("#task-phases").isVisible(), false);
  assert.equal(await page.locator("#task-flow-views").count(), 0);
  const preparationPanel = page.getByRole("region", { name: "구현 준비" });
  assert.equal(await preparationPanel.count(), 0);
  const prepare = "/api/task-preparation?task=search&id=search";
  const prepared = () => page.request.get(prepare).then(response => response.json());
  const before = await prepared();
  const worktree = join(tasks, "search", "app");
  await assert.rejects(access(worktree), { code: "ENOENT" });

  await atomicSave(path, (await readFile(path, "utf8")).replaceAll("300ms", "500ms"));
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
  assert.equal(await problem.count(), 0);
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
  await approveTaskPlan(page, prepare, server.url, (await prepared()).planVersion);
  assert.equal(await preparationPanel.count(), 0);
  assert.ok(git("worktree", "list", "--porcelain").split("\n").includes("worktree " + worktree));
  assert.equal(git("status", "--porcelain"), "");
  t.diagnostic("Chrome " + browser.version() + "에서 후보 5개의 원래 순서, 3개와 2개 단위 묶음, 채택안 한 번 표시, 갱신과 기존 계획 및 승인 확인");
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
  await openTask(page, task.title);
  const worktree = join(folder, task.workspaces[0].path);
  const route = `/api/task-preparation?${new URLSearchParams({ task: "photo", id: task.id })}`;
  const { planVersion } = await (await page.request.get(route)).json();
  await approveTaskPlan(page, route, server.url, planVersion);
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

test("상위와 각 하위 계획의 본문을 선택한 범위에 맞게 복원한다", { timeout: 45_000 }, async t => {
  const { root, project, after } = await makeWorkspace(t);
  const tasks = join(root, "tasks");
  const taskPath = join(tasks, "phase-demo");
  const { task, phase } = photoPlan();
  task.workspaces = [];
  task.review.change = "사진 용량과 결과 안내를 개선합니다.";
  const second = { id: "display", title: "검사 결과 표시", file: "worldmap-plan-display.json", dependsOn: [] };
  task.phases.push(second);
  await mkdir(taskPath, { recursive: true });
  await writeFile(join(taskPath, "worldmap-task.json"), JSON.stringify(task));
  await writeFile(join(taskPath, task.phases[0].file), JSON.stringify(phase));
  const secondPath = join(taskPath, second.file);
  await writeFile(secondPath, JSON.stringify({
    id: second.id, summary: "검사 뒤 결과 안내를 표시합니다.", changes: [{ id: "notice", reason: "실패 원인을 알려 줍니다." }],
  }));


  const flags = ["--tasks-dir", tasks];
  let server = await startServer(project, undefined, flags);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const compact = await browser.newPage({ viewport: { width: 800, height: 850 } });
  await compact.goto(server.url);
  const navigationToggle = compact.getByRole("button", { name: "탐색", exact: true });
  const compactPlan = compact.getByRole("tabpanel", { name: "작업 계획", exact: true });
  await navigationToggle.click();
  await showTasks(compact);
  const compactFolder = taskFolders(compact, task.title);
  await compactFolder.locator("summary").click();
  await navigationToggle.click();
  await compactPlan.getByText(task.review.change, { exact: true }).waitFor();
  await navigationToggle.click();
  await compactFolder.getByRole("button", { name: task.phases[0].title, exact: true }).click();
  await navigationToggle.click();
  await compactPlan.getByText(phase.summary, { exact: true }).waitFor();
  await compact.close();

  const page = await browser.newPage({ viewport: { width: 1280, height: 850 } });
  page.setDefaultTimeout(8_000);
  await page.goto(server.url);
  await showTasks(page);
  const folder = taskFolders(page, task.title);
  const parent = folder.locator("summary");
  const first = folder.getByRole("button", { name: task.phases[0].title, exact: true });
  const next = folder.getByRole("button", { name: second.title, exact: true });
  const plan = page.getByRole("tabpanel", { name: "작업 계획", exact: true });
  await parent.press("Enter");
  assert.equal(await parent.getAttribute("aria-current"), "true");
  await plan.getByText(task.review.change, { exact: true }).waitFor();
  await first.click();
  await plan.getByText(phase.summary, { exact: true }).waitFor();
  await plan.getByText(phase.changes[0].reason, { exact: true }).waitFor();
  assert.equal(await plan.getByText(task.review.change, { exact: true }).isVisible(), false);
  await next.click();
  await plan.getByText("검사 뒤 결과 안내를 표시합니다.", { exact: true }).waitFor();
  await parent.click();
  await plan.getByText(task.review.change, { exact: true }).waitFor();

  await server.stop();
  server = await startServer(project, undefined, flags);
  await page.goto(server.url);
  await showTasks(page);
  await parent.click();
  await plan.getByText(task.review.change, { exact: true }).waitFor();
  await next.click();
  await plan.getByText("검사 뒤 결과 안내를 표시합니다.", { exact: true }).waitFor();
  task.phases.pop();
  await atomicSave(join(taskPath, "worldmap-task.json"), JSON.stringify(task));
  await plan.getByText(task.review.change, { exact: true }).waitFor();
});

test("설명형 계획의 승인은 수정 대상 저장소만 준비한다", { timeout: 40_000 }, async (t) => {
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
  task.workspaces[0].repositoryId = "app";
  task.workspaces.push({ id: "backend", repositoryId: "backend", path: "code/backend" });
  task.implementation = [{ workspace: "app", baseCommit: base }];
  const planFile = join(folder, task.phases[0].file);
  const taskFile = join(folder, "worldmap-task.json");
  await writeFile(taskFile, JSON.stringify(task));
  await writeFile(planFile, JSON.stringify(phase));
  const server = await startServer(project, undefined, ["--tasks-dir", tasks]);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ baseURL: server.url });
  await page.goto(server.url);
  await showTasks(page);
  await openTask(page, task.title);
  const route = "/api/task-preparation?" + new URLSearchParams({ task: "photo", id: task.id });
  const previous = await (await page.request.get(route)).json();
  assert.deepEqual(previous.workspaces, [{ repository: basename(app), path: task.workspaces[0].path, baseCommit: base }]);
  phase.summary = "수정 대상을 다시 확인합니다.";
  task.review.change = "사진 한도를 조정합니다.";
  await atomicSave(planFile, JSON.stringify(phase));
  await atomicSave(taskFile, JSON.stringify(task));
  const stale = await page.request.post(route, { headers: { Origin: server.url }, data: { planVersion: previous.planVersion } });
  assert.equal(stale.status(), 409);
  await page.getByText(task.review.change, { exact: true }).waitFor();
  const latest = await (await page.request.get(route)).json();
  await approveTaskPlan(page, route, server.url, latest.planVersion);
  assert.equal(git(worktree, "rev-parse", "HEAD"), base);
  assert.deepEqual(git(backend, "worktree", "list", "--porcelain").match(/^worktree .+$/gm), ["worktree " + backend]);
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
  const boundRequest = extractHttpFacts("upload.ts", 'function upload() { return fetch("/photos"); }');
  assert.deepEqual(boundRequest.facts[0].anchor, { node: "typescript:upload.ts:upload", operation: "fetch" });
  const boundRoute = extractHttpFacts("server.js", [
    'import web from "express";',
    'const app = web();',
    'function receive(req, res) {}',
    'app.post("/photos", receive);',
  ].join("\n"));
  assert.deepEqual(boundRoute.facts[0].anchor, { node: "javascript:server.js:receive", operation: "app.post" });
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
  page.on("request", request => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) navigations++;
  });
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
  page.on("request", request => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) navigations++;
  });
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
  page.on("request", request => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) navigations++;
  });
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
  await primaryResult.waitFor();
  await search.fill("");
  assert.equal(await results.isVisible(), false, "검색어를 비우면 이전 검색 결과가 바로 사라져야 합니다.");
  await map.locator("#map-stage").focus();
  await search.click();
  assert.equal(await results.isVisible(), false, "검색창을 다시 눌러도 이전 검색 결과가 나타나면 안 됩니다.");
  await search.fill("validate");
  assert.equal(await results.isVisible(), false, "검색어를 다시 입력해도 제출 전에는 결과가 나타나면 안 됩니다.");
  await search.press("Enter");
  await primaryResult.waitFor();
  const resultFrame = await results.boundingBox();
  assert.ok(resultFrame);
  await map.locator("#map-stage").focus();
  assert.equal(await results.isVisible(), false);
  assert.equal(await page.evaluate(({ x, y, width, height }) =>
    Boolean(document.elementFromPoint(x + width / 2, y + height / 2)?.closest("#map-search")), resultFrame), false);
  await search.focus();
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
  await search.focus();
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

test("들여쓴 한 줄 함수는 발췌문과 파일 줄의 지문으로 연결하고 중복 근거는 거절한다", { timeout: 30_000 }, async t => {
  const { root, project, after } = await makeWorkspace(t);
  const app = join(root, "app"), backend = join(root, "backend"), config = join(project, ".worldmap");
  for (const dir of [app, backend, config]) await mkdir(dir);
  const swift = "  func send() { consume() }";
  const script = "\tfunction receive() { return 1; }";
  const appFile = join(app, "Sender.swift");
  await writeFile(appFile, ["struct Sender {", swift, "}"].join("\n"));
  await writeFile(join(backend, "receiver.ts"), script);
  await writeFile(join(config, "repository.json"), JSON.stringify({ repositories: [
    { id: "app", path: app }, { id: "backend", path: backend },
  ] }));
  const server = await startServer(project);
  after.push(() => server.stop());
  const { api, endpoint } = await connectionApi(server.url);
  const group = async previous => {
    const deadline = performance.now() + 10_000;
    while (performance.now() < deadline) {
      const view = await (await fetch(server.url + "/api/group")).json();
      if (view.repositories.every(entry => entry.repository.status === "ready") &&
          view.repositories[0].publication !== previous) return view;
      await wait(60);
    }
    assert.fail("최신 지도 공개본을 기다리는 시간이 초과됐습니다.");
  };
  const [client, service] = (await group()).repositories;
  const from = await endpoint(client, "send()", "consume");
  const to = await endpoint(service, "receive", "return");
  const request = { id: "send", from, to, revision: (await api()).revision };
  const saved = await api(request);
  const fullLine = (side, line) => ({ ...side, digest: createHash("sha256").update(line).digest("hex") });
  await api({ ...request, revision: saved.revision, from: fullLine(from, swift), to: fullLine(to, script) });
  assert.deepEqual((await group()).manualConnections.map(link => link.id), ["send"]);
  const { revision } = await api();
  await api({ ...request, revision, from: fullLine(from, swift.replace("consume", "other")) }, 409);
  await api({ ...request, revision, from: { ...from, lines: 2 } }, 409);
  await atomicSave(appFile, ["struct Sender {", swift, "}", "struct Duplicate {", "    " + swift.trim(), "}"].join("\n"));
  const updated = await group(client.publication);
  const review = await api();
  assert.equal(review.connections[0].status, "review");
  await api({ ...request, revision: review.revision, from: { ...from, publication: updated.repositories[0].publication } }, 409);
});

test("직접 확인한 연결은 원문이 달라지면 숨기고 양쪽 재등록으로만 복원한다", { timeout: 70_000 }, async t => {
  const { root, project, after } = await makeWorkspace(t);
  const app = join(root, "PhotoApp"), serverRoot = join(root, "PhotoServer");
  const config = join(project, ".worldmap");
  for (const dir of [app, serverRoot, config]) await mkdir(dir);
  const caller = 'export function send() {\n  return fetch("/photos", { method: "POST" });\n}\n';
  const serverCode = 'import express from "express";\nconst app = express();\n' +
    'app.post("/photos", handle);\n' +
    'export function handle() {\n  return "accepted";\n}\n';
  const target = join(serverRoot, "server.js");
  await mkdir(join(app, "Upload"));
  await writeFile(join(app, "Upload", "upload.js"), caller);
  await writeFile(target, serverCode);
  // 이름표가 숨겨져도 큰 지도에서 점 사이의 선을 확인한다.
  await writeFile(join(app, "other.js"), Array.from({ length: 100 }, (_, index) => `function job${index}() {}\n`).join(""));
  const repositories = [{ id: "app", path: app }, { id: "server", path: serverRoot }];
  const registration = join(config, "repository.json");
  await writeFile(registration, JSON.stringify({ repositories }));
  const barriers = join(root, "barriers");
  await mkdir(barriers);
  let server = await startServer(project, { WORLDMAP_TEST_PUBLICATION_BARRIERS: barriers });
  after.push(() => server?.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await observeCallDrawing(page);
  await page.goto(server.url);
  const rows = page.locator("#map-relations li");
  const http = rows.getByText("PhotoApp → POST /photos → PhotoServer", { exact: true });
  const group = async () => (await fetch(server.url + "/api/group")).json();
  const { api, endpoint } = await connectionApi(server.url);
  const ready = async (previous, count = 2) => {
    const deadline = performance.now() + 12_000;
    while (performance.now() < deadline) {
      const view = await group();
      if (view.repositories.length === count && view.repositories.every(item => item.repository.status === "ready") &&
          (!previous || view.repositories[1].publication !== previous)) return view;
      await wait(60);
    }
    assert.fail("최신 지도 공개본을 기다리는 시간이 초과됐습니다.");
  };
  let view = await ready();
  const [client, backend] = view.repositories;
  const from = await endpoint(client, "send", "fetch");
  const to = await endpoint(backend, "server.js", "app.post");
  const second = await endpoint(backend, "handle", "accepted");
  const { revision } = await api();
  const request = { revision, id: "upload", from, to, http: { method: "POST", path: "/photos" } };
  await api({ ...request, to: { ...second, node: to.node }, http: undefined }, 409);
  await api({ ...request, to: { ...to, path: "../server.js" } }, 400);
  await api({ ...request, to: { ...to, digest: "0".repeat(64) } }, 409);
  const saved = await api(request);
  await api({ ...request, id: "duplicate", revision: saved.revision }, 409);
  await api({ ...request, id: "another", to: second, http: undefined }, 409);
  await api({ ...request, id: "receipt", to: second, http: undefined, revision: saved.revision });
  await http.waitFor({ state: "detached" });
  await page.waitForFunction(() => window.callCurves.length === 2);
  assert.equal(await rows.count(), 2);
  await checkReadOnlyLinks(page);
  await writeFile(join(serverRoot, "other.js"), "function unrelated() {}\n");
  const pending = await pendingPublication(barriers);
  const during = await group();
  assert.equal(during.repositories[1].publication, backend.publication);
  assert.deepEqual(during.manualConnections.map(item => item.id), ["upload", "receipt"]);
  const automatic = [{ from: "app", to: "server", method: "POST", path: "/photos", ambiguous: false }];
  assert.deepEqual(during.connections, automatic);
  await api({ ...request, revision: (await api()).revision }, 409);
  await writeFile(join(barriers, pending.replace("ready-", "release-")), "");
  view = await ready(backend.publication);
  assert.deepEqual(view.manualConnections.map(item => item.id), ["upload", "receipt"]);
  const previous = view.repositories[1].publication;
  await atomicSave(target, "\n" + serverCode);
  const moving = await pendingPublication(barriers, pending);
  const movingView = await group();
  assert.equal(movingView.repositories[1].publication, previous);
  assert.deepEqual(movingView.manualConnections.map(item => item.id), ["upload", "receipt"]);
  assert.deepEqual(movingView.connections, automatic);
  await writeFile(join(barriers, moving.replace("ready-", "release-")), "");
  view = await ready(previous);
  assert.equal((await api()).connections[0].to.line, to.line + 1);
  // 변경본이 실제로 공개되면 원복본이 먼저 디스크에 있어도 재확인 상태를 남겨야 한다.
  await atomicSave(target, serverCode.replace("app.post", "app.put"));
  const edited = await pendingPublication(barriers, pending, moving);
  await atomicSave(target, serverCode);
  await wait(400);
  await writeFile(join(barriers, edited.replace("ready-", "release-")), "");
  const restored = await pendingPublication(barriers, pending, moving, edited);
  await writeFile(join(barriers, restored.replace("ready-", "release-")), "");
  view = await ready(edited.slice("ready-".length));
  assert.deepEqual(view.manualConnections.map(item => item.id), ["receipt"]);
  assert.equal((await api()).connections[0].status, "review");
  await api({ ...request, revision: (await api()).revision, from: await endpoint(view.repositories[0], "send", "fetch"),
    to: await endpoint(view.repositories[1], "server.js", "app.post") });
  await server.stop();
  server = await startServer(project);
  view = await ready();
  assert.deepEqual((await api()).connections.map(item => item.status), ["confirmed", "confirmed"]);
  assert.deepEqual(view.manualConnections.map(item => item.id), ["upload", "receipt"]);
  const change = async value => {
    const previous = view.repositories[1].publication;
    await atomicSave(target, value);
    view = await ready(previous);
    return view.manualConnections.map(item => item.id);
  };
  assert.deepEqual(await change("\n\n" + serverCode), ["upload", "receipt"]);
  assert.equal((await api()).connections[0].to.line, to.line + 2);
  assert.deepEqual(await change(serverCode.replace("app.post", "app.put")), ["receipt"]);
  assert.equal((await api()).connections[0].status, "review");
  assert.deepEqual(await change(serverCode), ["receipt"]);
  await http.waitFor({ state: "attached" });
  await server.stop();
  server = await startServer(project);
  view = await ready();
  assert.deepEqual(view.manualConnections.map(item => item.id), ["receipt"]);
  const confirm = async (expected = ["upload", "receipt"]) => {
    const [left, right] = view.repositories;
    const current = { ...request, revision: (await api()).revision, from: await endpoint(left, "send", "fetch"),
      to: await endpoint(right, "server.js", "app.post") };
    await api({ ...current, from }, 409);
    await api(current);
    assert.deepEqual((await group()).manualConnections.map(item => item.id), expected);
  };
  await confirm();
  assert.deepEqual(await change(serverCode.replace("app.post", 'app.post("/photos", handle);\napp.post')), ["receipt"]);
  assert.deepEqual(await change(serverCode), ["receipt"]);
  await confirm();
  await unlink(target);
  view = await ready(view.repositories[1].publication);
  assert.deepEqual(view.manualConnections, []);
  assert.ok((await api()).connections.every(item => item.status === "review"));
  await writeFile(target, serverCode);
  view = await ready(view.repositories[1].publication);
  assert.deepEqual(view.manualConnections, []);
  await confirm(["upload"]);
  await writeFile(join(serverRoot, ".worldmapignore"), "server.js\n");
  view = await ready(view.repositories[1].publication);
  assert.deepEqual(view.manualConnections, []);
  await atomicSave(join(serverRoot, ".worldmapignore"), "");
  view = await ready(view.repositories[1].publication);
  await confirm(["upload"]);
  await server.stop();
  await writeFile(registration, JSON.stringify({ repositories: [repositories[0]] }));
  server = await startServer(project);
  assert.deepEqual((await ready(undefined, 1)).manualConnections, []);
  assert.deepEqual((await api()).connections.map(item => item.status), ["review", "review"]);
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
  page.on("request", request => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) navigations++;
  });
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
  const folders = page.locator("#directory-list > li > button");
  assert.deepEqual(await folders.allTextContents(), ["사진 웹", "미디어 서버"]);
  await page.locator('#directory-list summary[aria-label="미디어 서버 목록"]').click();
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
  const fileFolderStyle = await rowStyle(folders.filter({ hasText: "미디어 서버" }));
  const fileRowStyle = await rowStyle(page.locator("#directory-list").getByText("server.ts", { exact: true }));
  await showTasks(page);
  const phaseFolders = taskFolders(page, task.title);
  await phaseFolders.nth(1).waitFor();
  assert.deepEqual(await rowStyle(page.locator("#task-list > li > details > summary").filter({ hasText: "미디어 서버" })), fileFolderStyle);
  assert.deepEqual(await page.locator("#task-list > li > details > summary").allTextContents(), ["사진 웹", "미디어 서버"]);
  await phaseFolders.first().locator("summary").click();
  await phaseFolders.nth(1).locator("summary").click();
  await page.getByRole("button", { name: "전체 코드 지도" }).click();
  const phaseRows = phaseFolders.getByRole("button", { name: task.phases[0].title, exact: true });
  assert.deepEqual(await rowStyle(phaseRows.nth(1)), fileRowStyle);
  await phaseRows.nth(1).click();
  assert.deepEqual(await phaseRows.evaluateAll(rows => rows.map(row => row.getAttribute("aria-pressed"))), ["false", "true"]);
  assert.notEqual((await rowStyle(phaseRows.nth(1))).backgroundColor, fileRowStyle.backgroundColor);
  await phaseRows.first().press("Enter");
  assert.deepEqual(await phaseRows.evaluateAll(rows => rows.map(row => row.getAttribute("aria-pressed"))), ["true", "false"]);
  assert.notEqual((await rowStyle(phaseRows.first())).backgroundColor, fileRowStyle.backgroundColor);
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

test("전체 지도는 갱신 중 기존 점의 기준 위치와 관계를 유지하고 추가된 파일만 배치한다", () => {
  const file = (path) => ({ id: path, kind: "file", path, label: path, line: 1 });
  const nodes = Array.from({ length: 150 }, (_, i) => file(`App/Feature${i}.ts`));
  const graph = { nodes, relations: [{ from: nodes[0].id, to: nodes[1].id, kind: "calls" }] };
  const entry = { repository: { id: "app" }, graph, trackedPaths: [nodes[0].path, "README.md"] };
  const blank = new RepositoryOverview({ ...entry, graph: { nodes: [], relations: [] }, trackedPaths: [] });
  const first = new RepositoryOverview(entry, blank);
  assert.equal(first.markers.size, nodes.length + 1);
  assert.equal(first.edges.length, 1);
  const region = { x: 0, y: 0, width: 500, height: 480 };
  const origin = { x: 0, y: 0 };
  const camera = { ...origin, scale: 1 };
  first.project(region, camera, origin, 0, false);
  const marker = first.markers.get(nodes[0].id);
  const initial = { ...marker.screen };
  first.project(region, camera, origin, 3000, false);
  assert.ok([...first.markers.values()].every(({ screen }) =>
    screen.x >= 0 && screen.y >= 0 && screen.x <= region.width && screen.y <= region.height));
  const settled = { ...marker.screen };
  first.project(region, camera, origin, 4500, false);
  assert.notDeepEqual(initial, settled);
  assert.notDeepEqual(settled, marker.screen);
  assert.ok(Math.hypot(settled.x - marker.screen.x, settled.y - marker.screen.y) < 12);
  const next = new RepositoryOverview({ ...entry, graph: {
    nodes: [...nodes.slice(2), file("App/Added.ts")], relations: [],
  } }, first);
  next.project(region, camera, origin, 4500, false);
  assert.equal(next.markers.has(nodes[0].id), false);
  assert.equal(next.edges.length, 0);
  assert.ok(next.markers.has("App/Added.ts"));
  for (const node of nodes.slice(2)) {
    assert.deepEqual(next.markers.get(node.id).screen, first.markers.get(node.id).screen);
  }
  next.project(region, camera, origin, 5000, true);
  const staticPoint = { ...next.markers.get(nodes[2].id).screen };
  next.project(region, camera, origin, 8000, true);
  assert.deepEqual(next.markers.get(nodes[2].id).screen, staticPoint);
});

test("움직이는 전체 지도에서 누른 순간의 점만 선택하고 끌기와 취소를 구분한다", { timeout: 30_000 }, async t => {
  const { root, project, after } = await makeWorkspace(t);
  const repository = join(root, "sample");
  await mkdir(join(repository, "App"), { recursive: true });
  const codePath = join(repository, "App", "Code.ts");
  const source = Array.from({ length: 128 },
    (_, index) => `export function handler${index}() { return ${index} }`).join("\n");
  await writeFile(codePath, source);
  await mkdir(join(project, ".worldmap"));
  await writeFile(join(project, ".worldmap", "repository.json"), JSON.stringify({ id: "sample", path: repository }));
  const server = await startServer(project);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(7000);
  await page.goto(server.url);
  const stage = page.locator("#map-stage");
  await page.locator("#map-nodes[data-live-overview]").waitFor();
  await page.evaluate(async () => {
    const { RepositoryOverview } = await import("/map-overview.js");
    const project = RepositoryOverview.prototype.project;
    RepositoryOverview.prototype.project = function (...args) {
      project.apply(this, args);
      window.currentMap = this;
    };
    const stage = document.querySelector("#map-stage");
    stage.addEventListener("pointerdown", event => {
      const bounds = stage.getBoundingClientRect();
      const point = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
      const markers = [...window.currentMap.markers.values()];
      const distance = marker => Math.hypot(marker.screen.x - point.x, marker.screen.y - point.y);
      const nearest = markers.reduce((best, marker) => distance(marker) < distance(best) ? marker : best);
      window.pressed = distance(nearest) < 6 ? nearest.node.id : undefined;
      window.pointer = event.pointerId;
    }, true);
  });
  await page.waitForFunction(() => window.currentMap);
  const scale = () => page.locator("#map-nodes").evaluate(layer => new DOMMatrix(layer.style.transform).a);
  const initialScale = await scale();
  await page.locator("#map-nodes").evaluate(layer => {
    window.zoomSteps = [];
    new MutationObserver(() => {
      const value = new DOMMatrix(layer.style.transform).a;
      if (value !== window.zoomSteps.at(-1)) window.zoomSteps.push(value);
    }).observe(layer, { attributes: true, attributeFilter: ["style"] });
  });
  await page.mouse.move(650, 350);
  await page.mouse.wheel(0, -120);
  const targetScale = initialScale * Math.exp(120 * .0015);
  await page.waitForFunction(target =>
    Math.abs(new DOMMatrix(document.querySelector("#map-nodes").style.transform).a - target) < .00001, targetScale);
  const steps = await page.evaluate(() => window.zoomSteps);
  assert.ok(steps.some(value => value > initialScale && value < targetScale - .00001),
    "한 번의 휠 입력에도 시작 배율과 목표 배율 사이를 그려야 한다.");
  assert.ok(steps.every((value, index) => index === 0 || value >= steps[index - 1]));
  await page.getByRole("button", { name: "초기화", exact: true }).click();
  assert.equal(await scale(), initialScale);
  const burst = await stage.evaluate(async element => {
    const layer = element.querySelector("#map-nodes");
    const rect = element.getBoundingClientRect();
    const x = Math.round(rect.width * .38), y = Math.round(rect.height * .63);
    const before = new DOMMatrix(layer.style.transform);
    const scales = [];
    for (let i = 0; i < 12; i++) {
      element.dispatchEvent(new WheelEvent("wheel", { deltaY: -55, cancelable: true,
        clientX: rect.left + x, clientY: rect.top + y }));
      await new Promise(resolve => requestAnimationFrame(resolve));
      scales.push(new DOMMatrix(layer.style.transform).a);
    }
    return { before: { x: before.e, y: before.f }, x, y, scales };
  });
  assert.ok(burst.scales.filter((value, index) => index > 0 && value > burst.scales[index - 1]).length > 1);
  const finalScale = Math.exp(12 * 55 * .0015);
  await page.waitForFunction(target =>
    Math.abs(new DOMMatrix(document.querySelector("#map-nodes").style.transform).a - target) < .00001, finalScale);
  const end = await page.locator("#map-nodes").evaluate(layer => {
    const matrix = new DOMMatrix(layer.style.transform);
    return { x: matrix.e, y: matrix.f };
  });
  assert.ok(Math.abs(end.x - (burst.x + (burst.before.x - burst.x) * finalScale)) < .01);
  assert.ok(Math.abs(end.y - (burst.y + (burst.before.y - burst.y) * finalScale)) < .01);
  await page.getByRole("button", { name: "초기화", exact: true }).click();
  await page.locator('#map-nodes [data-kind="folder"][data-path="App"]').waitFor({ state: "visible" });
  const press = async () => {
    const target = await page.evaluate(() => {
      const bounds = document.querySelector("#map-stage").getBoundingClientRect();
      for (const { screen } of window.currentMap.markers.values()) {
        const x = Math.round(screen.x + bounds.left), y = Math.round(screen.y + bounds.top);
        if (document.elementFromPoint(x, y)?.id === "map-stage") return { x, y };
      }
    });
    await page.mouse.move(target.x, target.y);
    await page.mouse.down();
    assert.ok(await page.evaluate(() => window.pressed));
    return target;
  };
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const first = await press();
  await page.mouse.move(first.x + 18, first.y + 12);
  await page.mouse.up();
  const active = page.locator('#map-nodes [aria-pressed="true"]');
  assert.equal(await active.count(), 0);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  await press();
  await stage.evaluate(element => element.dispatchEvent(new PointerEvent("pointercancel", { pointerId: window.pointer })));
  await page.mouse.up();
  assert.equal(await active.count(), 0);
  for (const settled of [false, true]) {
    if (settled) await page.waitForFunction(() => performance.now() - window.currentMap.start > 3100);
    await press();
    const expected = await page.evaluate(() => window.pressed);
    await wait(180);
    await page.mouse.up();
    await active.waitFor();
    assert.deepEqual(JSON.parse(await active.getAttribute("data-point")), ["sample", expected]);
    await page.getByRole("button", { name: "선택 해제" }).click();
    await active.waitFor({ state: "detached" });
  }
  const markers = page.locator("#map-nodes");
  const visibleNames = kind => markers.locator(`[data-kind="${kind}"] .map-label:visible`);
  const zoomIn = page.getByRole("button", { name: "확대", exact: true });
  const zoomOut = page.getByRole("button", { name: "축소", exact: true });
  const dialog = page.getByRole("dialog", { name: "코드 원문" });
  const camera = () => markers.evaluate(el => el.style.transform);
  const checkDismissed = async (point, before) => {
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await active.count(), 0);
    assert.equal(await page.getByRole("button", { name: "선택 해제" }).isVisible(), false);
    assert.equal(await camera(), before);
    assert.equal(await point.evaluate(el => el === document.activeElement), true);
  };
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.getByRole("button", { name: "초기화", exact: true }).click();
  await visibleNames("folder").first().waitFor();
  assert.equal(await visibleNames("function").count(), 0);
  for (let i = 0; i < 3; i++) await zoomIn.click();
  await visibleNames("file").first().waitFor();
  assert.equal(await visibleNames("function").count(), 0);
  const file = markers.getByRole("button", { name: "Code.ts", exact: true });
  await file.press("Enter");
  await dialog.getByRole("heading", { name: "Code.ts", exact: true }).waitFor();
  const fileCamera = await camera();
  await dialog.getByRole("button", { name: "코드 창 닫기" }).click();
  await checkDismissed(file, fileCamera);
  for (let i = 0; i < 4; i++) await zoomIn.click();
  await visibleNames("function").first().waitFor();
  const names = await visibleNames("function").evaluateAll(items => items.map(item => item.textContent));
  assert.ok(names.length > 1);
  // 이름표가 덮은 점을 눌러도 해당 점의 원문을 열어야 한다.
  const overlap = await page.evaluate(() => {
    const stage = document.querySelector("#map-stage").getBoundingClientRect();
    const labels = [...document.querySelectorAll('#map-nodes [data-kind="function"] .map-label')];
    const label = labels[0];
    const point = [...window.currentMap.markers.values()].find(marker => marker.node.kind === "function" &&
      marker.node.id !== label.parentElement.dataset.node && marker.screen.x > 40 && marker.screen.y > 100 &&
      marker.screen.x < stage.width - 40 && marker.screen.y < stage.height - 70);
    const x = point.screen.x + stage.left, y = point.screen.y + stage.top;
    const bounds = label.getBoundingClientRect();
    label.parentElement.style.zIndex = "10";
    label.style.transform = "translate(" + (x - bounds.left - bounds.width / 2) + "px, " +
      (y - bounds.top - bounds.height / 2) + "px)";
    const covering = document.elementFromPoint(x, y)?.closest("button")?.dataset.node;
    return { x, y, expected: point.node.label, covering, label: label.parentElement.dataset.node };
  });
  assert.equal(overlap.covering, overlap.label);
  await page.mouse.click(overlap.x, overlap.y);
  await dialog.waitFor();
  assert.equal(await dialog.getByRole("heading").textContent(), overlap.expected);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  const before = await camera();
  const firstFunction = markers.getByRole("button", { name: names[0], exact: true });
  await firstFunction.press("Enter");
  await dialog.getByRole("heading", { name: names[0], exact: true }).waitFor();
  await atomicSave(codePath, source.replaceAll("return ", "return 1000 + "));
  await dialog.locator("#node-source-code").filter({ hasText: "1000" }).waitFor();
  await page.keyboard.press("Escape");
  await checkDismissed(firstFunction, before);
  const secondFunction = markers.getByRole("button", { name: names[1], exact: true });
  await secondFunction.press("Space");
  await dialog.getByRole("heading", { name: names[1], exact: true }).waitFor();
  await dialog.getByRole("button", { name: "코드 창 닫기" }).click();
  await checkDismissed(secondFunction, before);
  await page.getByRole("button", { name: "뒤로 가기", exact: true }).click();
  assert.equal(await camera(), before);
  assert.equal(await firstFunction.getAttribute("aria-pressed"), "true");
  assert.equal(await dialog.isVisible(), false);
  await page.getByRole("button", { name: "앞으로 가기", exact: true }).click();
  assert.equal(await secondFunction.getAttribute("aria-pressed"), "true");
  assert.equal(await dialog.isVisible(), false);
  await page.getByRole("button", { name: "선택 해제" }).click();
  for (let i = 0; i < 4; i++) await zoomOut.click();
  await visibleNames("function").first().waitFor({ state: "detached" });
  await visibleNames("file").first().waitFor();
  for (let i = 0; i < 3; i++) await zoomOut.click();
  await visibleNames("file").first().waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => window.currentMap.markers.size), 129);
});

test("전체 지도에서 저장소와 폴더를 묶고 폴더 안의 긴 파일 이름을 온전히 읽고 연다", { timeout: 35_000 }, async (t) => {
  const { root, project, after } = await makeWorkspace(t);
  const repositories = [];
  const groups = ["ExampleApp", "ExampleServer"];
  const longName = "FileWithANameLongEnoughToWrapAtTheEdgeOfASmallMapWithoutClippingOrCoveringAnotherFile.swift";
  const firstPath = "App/" + longName;
  for (const name of groups) {
    const path = join(root, name);
    repositories.push({ id: name, path });
    for (const folder of ["App", "Domain", "Services"]) {
      await mkdir(join(path, folder), { recursive: true });
      for (const file of [longName, "Coordinator.swift", "Runtime.swift", "Policy.swift"]) {
        await writeFile(join(path, folder, file), `struct ${name}${folder} {}\n`);
      }
    }
    execFileSync("git", ["-C", path, "init", "--quiet"], { env: gitEnvironment });
    await writeFile(join(path, "README.md"), "# " + name + "\n");
    await writeFile(join(path, ".env.example"), "protected fixture\n");
    await writeFile(join(path, "Notes.md"), "ignored fixture\n");
    await writeFile(join(path, "App", "Draft.md"), "nested ignored fixture\n");
    await writeFile(join(path, ".worldmapignore"), "Notes.md\n");
    await writeFile(join(path, "App", ".gitignore"), "Draft.md\n");
    execFileSync("git", ["-C", path, "add", "-f", "README.md", ".env.example", "Notes.md", "App/Draft.md"],
      { env: gitEnvironment });
    execFileSync("git", ["-C", path, "-c", "user.name=World Map", "-c", "user.email=worldmap@example.test",
      "commit", "--quiet", "-m", "Add a tracked root document"], { env: gitEnvironment });
  }
  await mkdir(join(project, ".worldmap"));
  await writeFile(join(project, ".worldmap", "repository.json"), JSON.stringify({ repositories }));
  const server = await startServer(project);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(8_000);
  await page.addInitScript(() => {
    const { clearRect, stroke } = CanvasRenderingContext2D.prototype;
    const drawnPaths = new WeakSet();
    for (const name of ["lineTo", "quadraticCurveTo"]) {
      const add = Path2D.prototype[name];
      Path2D.prototype[name] = function (...args) {
        drawnPaths.add(this);
        return add.apply(this, args);
      };
    }
    CanvasRenderingContext2D.prototype.clearRect = function (...args) {
      if (this.canvas.id === "map-edges") window.mapStrokes = [];
      return clearRect.apply(this, args);
    };
    CanvasRenderingContext2D.prototype.stroke = function (...args) {
      if (this.canvas.id === "map-edges" && (!args[0] || drawnPaths.has(args[0]))) {
        window.mapStrokes.push({ width: this.lineWidth, dash: this.getLineDash(),
          color: this.strokeStyle, alpha: this.globalAlpha });
      }
      return stroke.apply(this, args);
    };
  });
  await page.goto(server.url);
  const stage = page.locator("#map-stage");
  const repository = name => stage.getByRole("region", { name, exact: true });
  for (const name of groups) await repository(name).getByRole("button", { name: "README.md", exact: true }).waitFor();
  const readLayout = () => stage.evaluate(element => {
    const layer = element.querySelector("#map-nodes");
    const bounds = element.getBoundingClientRect();
    const headings = [...layer.querySelectorAll("h2")].map(heading => heading.getBoundingClientRect());
    const labels = [...layer.querySelectorAll(".map-label")].filter(label => getComputedStyle(label).visibility === "visible");
    const rects = labels.map(label => label.getBoundingClientRect());
    return {
      wide: headings.length === 2 && headings[0].y === headings[1].y && headings[0].right < headings[1].left,
      stacked: headings.length === 2 && Math.abs(headings[0].x + headings[0].width / 2 - headings[1].x - headings[1].width / 2) < 1 &&
        headings[0].bottom < headings[1].top,
      headingsVisible: headings.every(heading => heading.top >= bounds.top && heading.bottom <= bounds.bottom),
      count: labels.length,
      scale: new DOMMatrix(getComputedStyle(layer).transform).a,
      fits: labels.every((label, index) => label.scrollWidth <= label.clientWidth + 1 &&
        label.scrollHeight <= label.clientHeight + 1 && rects[index].left >= bounds.left && rects[index].right <= bounds.right),
      overlaps: rects.some((a, i) => rects.slice(i + 1).some(b =>
        a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top)),
    };
  });
  const folder = name => repository(name).getByRole("button", { name: "App", exact: true });
  const map = page.getByRole("region", { name: "코드 그래프" });
  const dialog = page.getByRole("dialog", { name: "코드 원문" });
  const pathBar = map.getByRole("navigation", { name: "지도 폴더 경로" });
  const nextPaint = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const openFile = async (name) => {
    await folder(name).click();
    await pathBar.getByText("App", { exact: true }).waitFor();
    const label = repository(name).locator(`[data-kind="file"][data-path="${firstPath}"] .map-label`);
    assert.equal(await label.textContent(), longName);
    assert.equal(await label.evaluate(element => element.scrollWidth <= element.clientWidth + 1 &&
      element.scrollHeight <= element.clientHeight + 1 && getComputedStyle(element).whiteSpace === "normal"), true);
    const detail = await readLayout();
    assert.ok(detail.fits && !detail.overlaps);
    await label.click();
    await dialog.getByText(name + " / " + firstPath + ":1", { exact: true }).waitFor();
    await nextPaint();
    const selected = await page.evaluate(() => window.mapStrokes);
    assert.ok(selected.some(stroke => stroke.color === "#b6d5ff" && stroke.alpha === 1));
    assert.ok(selected.some(stroke => stroke.color === "#64848d" && stroke.alpha < 1));
    await dialog.getByRole("button", { name: "코드 창 닫기" }).click();
    assert.equal(await label.evaluate(element => element.scrollWidth <= element.clientWidth + 1 &&
      element.scrollHeight <= element.clientHeight + 1 && getComputedStyle(element).whiteSpace === "normal"), true);
    const stillOpen = await readLayout();
    assert.ok(stillOpen.fits && !stillOpen.overlaps);
    await map.getByRole("button", { name: "선택 해제" }).click();
    await pathBar.getByRole("button", { name: "전체 지도", exact: true }).click();
  };
  for (const [width, height] of [[1280, 720], [520, 820]]) {
    await page.setViewportSize({ width, height });
    await page.mouse.move(1, 1);
    await page.waitForFunction((layout) => document.querySelector("#map-nodes").dataset.repositoryOverview === layout,
      width === 1280 ? "wide" : "narrow");
    const layout = await readLayout();
    await nextPaint();
    const strokes = await page.evaluate(() => window.mapStrokes);
    assert.ok(strokes.length > 0);
    assert.ok(strokes.every(stroke => Math.abs(stroke.width - 1.15) < .01 && stroke.dash.length === 0),
      `전체 지도에서 폴더와 파일 연결선은 같은 굵기의 실선이어야 한다 (${width}px): ${JSON.stringify(strokes)}`);
    assert.equal(layout.count, 10);
    for (const name of groups) {
      const root = repository(name);
      assert.deepEqual(await root.locator('[data-kind="folder"]').allTextContents(), ["App", "Domain", "Services"]);
      const rootFile = root.getByRole("button", { name: "README.md", exact: true });
      assert.equal(await root.locator('[data-kind="file"]').count(), 1);
      await rootFile.locator(".map-label").click();
      await dialog.locator("#node-source-code").getByText("# " + name, { exact: true }).waitFor();
      await dialog.getByRole("button", { name: "코드 창 닫기" }).click();
      await map.getByRole("button", { name: "선택 해제" }).click();
    }
    assert.equal(layout.scale, 1);
    assert.equal(layout.overlaps, false);
    assert.equal(layout.fits, true);
    assert.equal(width === 1280 ? layout.wide : layout.stacked, true);
    await openFile(groups[0]);
    if (width === 520) {
      const bounds = await stage.boundingBox();
      const marker = await folder(groups[1]).boundingBox();
      if (marker.y > bounds.y + bounds.height - 86) {
        await page.mouse.move(bounds.x + bounds.width - 30, bounds.y + bounds.height / 2);
        await page.mouse.wheel(0, marker.y - bounds.y - bounds.height / 2);
        await nextPaint();
      }
      assert.equal((await readLayout()).scale, 1);
    }
    await openFile(groups[1]);
    if (width === 520) {
      await page.setViewportSize({ width: 400, height });
      await nextPaint();
      assert.equal((await readLayout()).fits, true);
    }
  }
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.waitForFunction(() => document.querySelector("#map-nodes").dataset.repositoryOverview === "wide");
  const revisited = await readLayout();
  assert.ok(revisited.wide && revisited.headingsVisible && revisited.fits);

  const group = await (await page.request.get(server.url + "/api/group")).json();
  const { publication, repository: entry, trackedPaths } = group.repositories[0];
  assert.deepEqual(trackedPaths, ["README.md"]);
  const trackedSource = async (path, revision = publication) => page.request.get(server.url + "/api/node-source?" +
    new URLSearchParams({ node: "tracked-file:" + path, repository: entry.id, publication: revision }));
  for (const path of [".env.example", "Notes.md", "App/Draft.md", "../README.md"]) {
    assert.equal((await trackedSource(path)).status(), 404);
  }
  await writeFile(join(entry.path, ".worldmapignore"), "Notes.md\nREADME.md\n");
  const updated = await (await page.request.get(server.url + "/api/group")).json();
  const updatedEntry = updated.repositories.find(item => item.repository.id === entry.id);
  assert.ok(!updatedEntry.trackedPaths?.includes("README.md"));
  assert.ok([404, 409].includes((await trackedSource("README.md", updatedEntry.publication)).status()));
});

test("지도에서 폴더 표식과 계층 연결선을 화면 너비에 맞춰 표시한다", { timeout: 30_000 }, async (t) => {
  const { root, project, after } = await makeWorkspace(t);
  const repository = join(root, "Example");
  for (const folder of ["AppLongNameThatOtherwiseReachesTheNextColumn", "AppTests", "AppUITests"]) {
    await mkdir(join(repository, folder), { recursive: true });
    await writeFile(join(repository, folder, "Source.swift"), "struct Source {}\n");
  }
  await writeFile(join(repository, "Package.swift"), "struct Manifest {}\n");
  execFileSync("git", ["-C", repository, "init", "--quiet"], { env: gitEnvironment });
  await mkdir(join(project, ".worldmap"));
  await writeFile(join(project, ".worldmap", "repository.json"), JSON.stringify({ id: "example", path: repository }));
  const server = await startServer(project);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(8_000);
  await page.goto(server.url);
  const folders = page.locator('#map-nodes [data-kind="folder"] .map-dot');
  await folders.last().waitFor();
  const inspect = () => page.locator("#map-edges").evaluate(canvas => {
    const bounds = canvas.getBoundingClientRect();
    const scale = canvas.width / bounds.width;
    const image = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
    const containsFolderLine = (left, top, right, bottom) => {
      for (let y = Math.max(0, Math.ceil(top * scale)); y < Math.min(canvas.height, bottom * scale); y++) {
        for (let x = Math.max(0, Math.ceil(left * scale)); x < Math.min(canvas.width, right * scale); x++) {
          const i = (y * canvas.width + x) * 4;
          if (image[i + 3] > 64 && Math.abs(image[i] - 100) <= 4 &&
              Math.abs(image[i + 1] - 132) <= 4 && Math.abs(image[i + 2] - 141) <= 4) return true;
        }
      }
      return false;
    };
    const rectangle = (element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x: x - bounds.x, y: y - bounds.y, width, height };
    };
    const folderDots = Array.from(document.querySelectorAll('#map-nodes [data-kind="folder"] .map-dot'), rectangle);
    const spots = document.querySelectorAll("#map-nodes .map-dot, #map-nodes .map-label");
    return {
      folderDots,
      blocked: Array.from(spots, rectangle).some(({ x, y, width, height }) =>
        containsFolderLine(x, y, x + width, y + height)),
      hasLines: containsFolderLine(0, 0, bounds.width, bounds.height),
    };
  });
  await page.waitForFunction(() => document.querySelector("#map-edges").width > 300);
  const wide = await inspect();
  assert.equal(new Set(wide.folderDots.map(dot => Math.round(dot.x))).size, 3);
  assert.ok(wide.hasLines);
  assert.equal(wide.blocked, false);
  await folders.first().hover();
  assert.ok(await folders.evaluateAll(dots => {
    const label = dots[0].parentElement.querySelector(".map-label");
    const a = label.getBoundingClientRect();
    return label.scrollWidth <= label.clientWidth + 1 && dots.slice(1).every(dot => {
      const b = dot.getBoundingClientRect();
      return a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom;
    });
  }));
  const markerStyle = (element) => {
    const style = getComputedStyle(element);
    return { width: style.width, height: style.height, radius: style.borderRadius,
      fill: style.backgroundColor, border: style.borderTopColor, tab: getComputedStyle(element, "::before").content };
  };
  const folderStyle = await folders.first().evaluate(markerStyle);
  const fileStyle = await page.locator('#map-nodes [data-kind="file"] .map-dot').first().evaluate(markerStyle);
  assert.deepEqual([folderStyle.width, folderStyle.height, folderStyle.radius],
    [fileStyle.width, fileStyle.height, fileStyle.radius]);
  assert.equal(folderStyle.fill, folderStyle.border);
  assert.notEqual(fileStyle.fill, fileStyle.border);
  assert.equal(folderStyle.tab, "none");
  await page.setViewportSize({ width: 520, height: 820 });
  await page.waitForFunction(() => {
    return document.querySelector("#map-nodes").dataset.repositoryOverview === "narrow";
  });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const narrow = await inspect();
  assert.equal(narrow.folderDots.length, 3);
  assert.ok(narrow.hasLines);
  assert.equal(narrow.blocked, false);
});

test("지도 원문 창에서 확장자별 핵심 구문의 색과 원문을 확인한다", { timeout: 40_000 }, async t => {
  const { repository, project, after } = await makeFixture(t);
  const samples = [
    ["Sample.ts", "export const answer = 42;", ".keyword", "rgb(206, 175, 255)"],
    ["Sample.tsx", "const view = <style>{`body { color: red; }`}</style>;", ".tag:not(.punctuation)", "rgb(142, 207, 240)"],
    ["Sample.js", "const answer = 42;", ".number", "rgb(243, 175, 156)"],
    ["Sample.swift", "let greeting = \"안녕\"", ".string", "rgb(173, 225, 158)"],
    ["types.d.mts", "export function read(): number;", ".keyword", "rgb(206, 175, 255)"],
    ["config.cts", "const value: number = 2;", ".keyword", "rgb(206, 175, 255)"],
    ["script.mjs", "export const answer = 42;", ".keyword", "rgb(206, 175, 255)"],
    ["script.cjs", "module.exports = 42;", ".number", "rgb(243, 175, 156)"],
    ["view.jsx", "const view = <span>hello</span>;", ".tag:not(.punctuation)", "rgb(142, 207, 240)"],
    ["data.json", '{"enabled": true}', ".property", "rgb(179, 203, 246)"],
    ["Package.resolved", '{"version": 3}', ".property", "rgb(179, 203, 246)"],
    ["page.html", '<style>body { color: red; }</style>\n<img src="missing" onerror="window.executed = true">', ".attr-name"],
    ["style.css", ".item { color: red; }", ".selector"],
    ["firestore.rules", "match /items/{id} { allow read, write: if false; }", ".path:not(.punctuation)"],
    ["run.sh", 'echo "$name"', ".variable", "rgb(179, 203, 246)"],
    ["build.yaml", "steps: 1", ".key", "rgb(179, 203, 246)"],
    ["check.yml", "enabled: true", ".key", "rgb(179, 203, 246)"],
    ["config.toml", "[server]\nport = 80", ".key", "rgb(179, 203, 246)"],
    ["guide.md", "# 제목\n일반 문장\n```sh\necho ok\n```", ".title:not(.punctuation)", "rgb(142, 207, 240)"],
    ["Info.plist", "<plist><dict/></plist>", ".tag:not(.punctuation)"],
    ["App.entitlements", "<plist><key>mode</key></plist>", ".tag:not(.punctuation)"],
    ["Main.storyboard", '<document type="screen"/>', ".attr-name"],
    ["App.xcscheme", '<Scheme version="1"/>', ".attr-name"],
    ["contents.xcworkspacedata", '<Workspace version="1"/>', ".attr-name"],
    ["plain.txt", "const value = 1;"],
  ];
  const folders = ["Code", "Config", "Docs", "Apple"];
  const files = samples.map(([name, ...rest], index) => [`Source/${folders[Math.floor(index / 7)]}/${name}`, ...rest]);
  for (const folder of folders) await mkdir(join(repository, "Source", folder), { recursive: true });
  for (const [path, text] of files) await writeFile(join(repository, path), text + "\n");
  execFileSync("git", ["-C", repository, "add", "Source"], { env: gitEnvironment });
  const server = await startServer(project);
  after.push(() => server.stop());
  addRepository(server.url, repository);
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1480, height: 920 } });
  page.setDefaultTimeout(5_000);
  await page.goto(server.url);
  const map = page.getByRole("region", { name: "코드 그래프" });
  await map.locator('[data-kind="folder"][data-path="Source"]').click();
  const file = path => map.locator(`[data-kind="file"][data-path="${path}"]`);
  const dialog = page.getByRole("dialog", { name: "코드 원문" });
  const code = dialog.locator("#node-source-code");
  const close = dialog.getByRole("button", { name: "코드 창 닫기" });
  const color = selector => code.locator(".token" + selector).first().evaluate(token => getComputedStyle(token).color);
  const plainColor = await page.locator("#node-source-code").evaluate(node => getComputedStyle(node).color);
  let currentFolder;
  for (const [path, text, role, expectedColor] of files) {
    const name = basename(path);
    if (dirname(path) !== currentFolder) {
      if (currentFolder) await map.getByRole("button", { name: "Source", exact: true }).click();
      currentFolder = dirname(path);
      await clickMovingFolder(page, map.locator(`[data-kind="folder"][data-path="${currentFolder}"]`));
    }
    await file(path).click();
    await code.getByText(text, { exact: true }).waitFor();
    assert.equal(await code.textContent(), text + "\n", name);
    const lines = text.split("\n").map((_, index) => index + 1).join("\n");
    assert.equal(await dialog.locator("#node-source-lines").innerText(), lines, name);
    if (role) {
      assert.ok(await code.locator(".token" + role).count(), name + " " + role);
      const actual = await color(role);
      assert.notEqual(actual, plainColor, name);
      if (expectedColor) assert.equal(actual, expectedColor, name);
    } else {
      assert.equal(await code.locator(".token").count(), 0, name);
    }
    if (name === "Sample.tsx") assert.equal(await color(".template-string.string"), "rgb(173, 225, 158)");
    if (name === "page.html") {
      assert.equal(await code.locator("img, style").count(), 0);
      assert.notEqual(await color(".selector"), plainColor);
    }
    if (name === "firestore.rules") {
      assert.equal(await color(".method:not(.punctuation)"), "rgb(241, 207, 145)");
      assert.equal(await color(".method.punctuation"), "rgb(171, 182, 206)");
      assert.notEqual(await color(".variable:not(.punctuation)"), await color(role));
    }
    if (name === "guide.md") {
      assert.notEqual(await color(".code-block"), plainColor);
      assert.ok(await code.evaluate(node => [...node.childNodes].some(child =>
        child.nodeType === Node.TEXT_NODE && child.textContent.includes("일반 문장"))));
    }
    await close.click();
  }

  await map.getByRole("button", { name: "Source", exact: true }).click();
  await clickMovingFolder(page, map.locator('[data-kind="folder"][data-path="Source/Code"]'));
  const captured = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route("**/api/node-source?*", async route => {
    const node = new URL(route.request().url()).searchParams.get("node");
    if (!node.endsWith("/script.mjs")) return route.continue();
    const response = await route.fetch();
    captured.resolve();
    await release.promise;
    await route.fulfill({ response });
  });
  try {
    await file("Source/Code/script.mjs").click();
    await captured.promise;
    await file("Source/Code/config.cts").press("Enter");
    await code.getByText("const value: number = 2;", { exact: true }).waitFor();
    const late = page.waitForResponse(response => response.url().includes("script.mjs"));
    release.resolve();
    await (await late).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await code.textContent(), "const value: number = 2;\n");
    assert.equal(await color(".keyword"), "rgb(206, 175, 255)");
  } finally {
    release.resolve();
    await page.unrouteAll({ behavior: "wait" });
  }
});

test("지도에서 저장소별 폴더를 펼치고 직속 파일을 기존 원문 창으로 연다", { timeout: 35_000 }, async (t) => {
  const { root, project, after } = await makeWorkspace(t);
  const source = "struct UploadPolicy {\n  static let maximum = 42\n}\n";
  const upload = "App/Features/Chat/Domain/UseCases/UploadPolicy.swift";
  const files = [upload, "App/Features/Chat/Domain/Model.swift", "App/Features/Chat/Controllers/Composer.swift",
    "App/Features/Chat/ChatRoot.swift", "App/Archive/Chat/Archived.swift",
    ...["A", "B", "C", "D", "E"].map(name => `${name}.swift`)];
  for (const [name, paths] of [["Example", files], ["Other", ["Chat/Other.swift", "Root.swift"]]]) {
    const repository = join(root, name);
    await mkdir(repository);
    execFileSync("git", ["-C", repository, "init", "--quiet"], { env: gitEnvironment });
    for (const path of paths) {
      await mkdir(dirname(join(repository, path)), { recursive: true });
      await writeFile(join(repository, path), path === upload ? source : `struct ${basename(path, ".swift")} {}\n`);
    }
  }
  await mkdir(join(project, ".worldmap"));
  await writeFile(join(project, ".worldmap", "repository.json"), JSON.stringify({ repositories: [
    { id: "example", path: join(root, "Example"), mapExpandedPaths: ["Missing", "../Other", "App/Features"] },
    { id: "other", path: join(root, "Other") },
  ] }));
  const server = await startServer(project);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1480, height: 920 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(8_000);
  await page.goto(server.url);
  const map = page.getByRole("region", { name: "코드 그래프" });
  const repo = map.getByRole("region", { name: "Example", exact: true });
  const other = map.getByRole("region", { name: "Other", exact: true });
  const marker = (path, kind = "folder") => repo.locator(`[data-kind="${kind}"][data-path="${path}"]`);
  const pathBar = map.getByRole("navigation", { name: "지도 폴더 경로" });
  const currentPath = pathBar.locator('[aria-current="location"]');
  const search = page.getByRole("searchbox", { name: "기능 검색" });
  const dialog = page.getByRole("dialog", { name: "코드 원문" });
  const close = dialog.getByRole("button", { name: "코드 창 닫기" });
  const code = dialog.locator("#node-source-code");

  await marker("App/Features/Chat").waitFor();
  await other.locator('[data-kind="folder"][data-path="Chat"]').waitFor();
  await marker("E.swift", "file").waitFor();
  assert.equal(await marker("Missing").count(), 0);
  assert.equal(await marker("App/Archive/Chat").count(), 0);
  assert.equal(await search.inputValue(), "");
  await marker("E.swift", "file").press("Enter");
  await code.getByText("E", { exact: true }).waitFor();
  await close.click();
  assert.equal(await marker("E.swift", "file").evaluate(element => element === document.activeElement), true);
  await other.locator('[data-kind="folder"][data-path="Chat"]').press("Enter");
  await other.locator('[data-kind="file"][data-path="Chat/Other.swift"]').press("Enter");
  await code.getByText("Other", { exact: true }).waitFor();
  await close.click();
  await pathBar.getByRole("button", { name: "전체 지도", exact: true }).click();
  for (const [path, expected] of [
    ["App/Features/Chat", ["Controllers", "Domain", "ChatRoot.swift"]],
    ["App/Features/Chat/Domain", ["UseCases", "Model.swift"]],
    ["App/Features/Chat/Domain/UseCases", ["UploadPolicy.swift"]],
  ]) {
    const folder = marker(path);
    await folder.focus();
    await folder.press("Enter");
    assert.equal(await currentPath.textContent(), basename(path));
    assert.deepEqual((await repo.locator('[data-kind="folder"], [data-kind="file"]').allTextContents()).sort(), expected.sort());
  }
  const file = marker(upload, "file");
  await file.press("Enter");
  await code.locator(".token.keyword").first().waitFor();
  assert.equal(await code.textContent(), source);
  assert.match(await dialog.locator("#node-source-location").textContent(), /Example \/ App\/Features\/Chat\/Domain\/UseCases\/UploadPolicy\.swift:1/);
  assert.equal(await dialog.locator("#node-source-lines").innerText(), "1\n2\n3");
  await close.click();
  assert.equal(await currentPath.textContent(), "UseCases");
  assert.equal(await file.evaluate(element => element === document.activeElement), true);
  assert.equal(await search.inputValue(), "");
  for (const width of [360, 520]) {
    await page.setViewportSize({ width, height: 600 });
    await pathBar.getByRole("button", { name: "전체 지도", exact: true }).click({ trial: true });
    await pathBar.getByRole("button", { name: "Domain", exact: true }).click({ trial: true });
  }
  await page.setViewportSize({ width: 1480, height: 920 });

  const explorer = page.getByRole("tabpanel", { name: "파일 탐색기" });
  for (const path of [join(root, "Example"), "App", "App/Features", "App/Features/Chat", "App/Features/Chat/Domain",
    "App/Features/Chat/Domain/UseCases"]) {
    await explorer.getByTitle(path, { exact: true }).locator("..").locator(":scope > details > summary").click();
  }
  assert.equal(await search.isEnabled(), false);
  await explorer.getByTitle("App/Features/Chat", { exact: true }).click();
  assert.equal(await currentPath.textContent(), "Chat");
  assert.equal(await page.locator("#map-search-scope").innerText(), "Example");
  assert.equal(await explorer.getByRole("button", { name: "UploadPolicy.swift", exact: true }).isVisible(), true);
  await explorer.getByTitle("App/Features/Chat/Domain/UseCases", { exact: true }).press("Enter");
  await pathBar.getByRole("button", { name: "전체 지도", exact: true }).click();
  await explorer.getByRole("button", { name: "UploadPolicy.swift", exact: true }).click();
  await code.locator(".token.keyword").first().waitFor();
  assert.equal(await code.textContent(), source);
  assert.equal(await currentPath.textContent(), "UseCases");
  assert.equal(await file.getAttribute("aria-pressed"), "true");
  await close.click();
  assert.equal(await currentPath.textContent(), "UseCases");
  assert.equal(await file.getAttribute("aria-pressed"), "false");
  await explorer.getByRole("button", { name: "E.swift", exact: true }).press("Enter");
  await code.getByText("E", { exact: true }).waitFor();
  assert.equal(await currentPath.textContent(), "Example");
  await page.keyboard.press("Escape");
  assert.equal(await currentPath.textContent(), "Example");
  assert.equal(await map.locator('[aria-pressed="true"]').count(), 0);
  await search.fill("UploadPolicy");
  await search.press("Enter");
  await page.locator("#map-search-results button").filter({ hasText: /^UploadPolicy\.swift/ }).click();
  await code.locator(".token.keyword").first().waitFor();
  assert.equal(await code.textContent(), source);
  await close.click();
  await search.fill("Archived");
  await search.press("Enter");
  await page.locator("#map-search-results button").filter({ hasText: /^Archived\.swift/ }).click();
  await code.getByText("Archived", { exact: true }).waitFor();
  assert.equal(await pathBar.isVisible(), false);
  await close.click();
  await map.getByRole("button", { name: "전체 지도 보기", exact: true }).click();
  assert.equal(await pathBar.isVisible(), false);
  assert.equal(await map.locator('[aria-pressed="true"]').count(), 0);
  assert.deepEqual(await map.getByRole("heading").allTextContents(), ["Example", "Other"]);
  await search.fill("");
  await search.press("Escape");
  assert.equal(await page.locator("#map-search-results").isVisible(), false);

  await marker("App/Archive").click();
  await marker("App/Archive/Chat").click();
  await marker("App/Archive/Chat/Archived.swift", "file").click();
  await code.getByText("Archived", { exact: true }).waitFor();
  await rm(join(root, "Example", "App/Archive/Chat/Archived.swift"));
  await dialog.waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.querySelector('#map-folder-path [aria-current="location"]')?.textContent === "App");
  assert.equal(await map.locator("#map-stage").evaluate(element => element === document.activeElement), true);
  await marker("App/Features").waitFor();
});

test("폴더 지도에서 직속 항목이 움직이고 확대하면 하위 파일과 함수만 나타난다", { timeout: 35_000 }, async t => {
  const { root, project, after } = await makeWorkspace(t);
  const repository = join(root, "Example");
  const files = [
    ["Chat/Root.ts", "import { upload } from './Domain/UseCases/Upload.js'; export function root() { return upload(); }"],
    ["Chat/Domain/UseCases/Upload.ts", "export function upload() { return 42; }"],
    ["ChatArchive/Archive.ts", "export function archive() { return 0; }"],
  ];
  await mkdir(repository);
  execFileSync("git", ["-C", repository, "init", "--quiet"], { env: gitEnvironment });
  for (const [path, source] of files) {
    await mkdir(dirname(join(repository, path)), { recursive: true });
    await writeFile(join(repository, path), source);
  }
  const server = await startServer(project);
  after.push(() => server.stop());
  addRepository(server.url, repository);
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(7000);
  await page.goto(server.url);
  const map = page.locator("#map-nodes");
  const path = page.locator("#map-folder-path [aria-current]");
  const folder = map.locator('[data-kind="folder"][data-path="Chat"]');
  const child = map.locator('[data-kind="folder"][data-path="Chat/Domain"]');
  const file = map.locator('[data-kind="file"][data-path="Chat/Domain/UseCases/Upload.ts"]');
  const fn = map.locator('[data-kind="function"][data-path="Chat/Domain/UseCases/Upload.ts"]');
  const camera = () => map.evaluate(el => el.style.transform);
  const direct = async () => {
    assert.equal(await path.innerText(), "Chat");
    assert.deepEqual(await map.locator("[data-path]").evaluateAll(nodes => nodes.map(node => node.dataset.path).sort()),
      ["Chat/Domain", "Chat/Root.ts"]);
  };
  await folder.click();
  await child.waitFor();
  await direct();
  await page.waitForFunction(() => document.querySelector("#map-nodes").hasAttribute("data-live-overview"));
  await page.evaluate(async () => {
    const { RepositoryOverview } = await import("/map-overview.js");
    const draw = RepositoryOverview.prototype.draw;
    RepositoryOverview.prototype.draw = function (...args) {
      draw.apply(this, args);
      if (this.folder === "Chat") window.folderRelations = this.groupEdges.length;
    };
  });
  await page.waitForFunction(() => window.folderRelations !== undefined);
  assert.equal(await page.evaluate(() => window.folderRelations), 1);
  await page.waitForFunction(() => {
    const dots = [...document.querySelectorAll("#map-nodes [data-direct-item]")];
    const positions = dots.map(dot => dot.getBoundingClientRect());
    window.initialDots ??= positions;
    return positions.length === 2 && positions.every(({ x, y }, i) =>
      Math.hypot(x - window.initialDots[i].x, y - window.initialDots[i].y) > 1);
  });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.waitForFunction(() => document.querySelector("#map-nodes").style.transform === "translate(0px, 0px) scale(1)");
  const dialog = page.getByRole("dialog", { name: "코드 원문" });
  await map.locator('[data-path="Chat/Root.ts"]').press("Enter");
  await dialog.getByRole("heading", { name: "Root.ts" }).waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await map.locator('[data-path="Chat/Root.ts"]').evaluate(el => el === document.activeElement), true);
  const center = await child.locator(".map-dot").boundingBox();
  await page.mouse.move(center.x + center.width / 2, center.y + center.height / 2);
  await page.mouse.wheel(0, -530);
  await file.waitFor();
  assert.equal(await fn.count(), 0);
  const fileCamera = await camera();
  await file.press("Enter");
  await dialog.getByText("export function upload() { return 42; }", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  const filePosition = await file.boundingBox();
  await page.mouse.move(filePosition.x + filePosition.width / 2, filePosition.y + filePosition.height / 2);
  await page.mouse.wheel(0, -630);
  await fn.waitFor();
  const before = await camera();
  await fn.press("Enter");
  await dialog.getByRole("heading", { name: "upload" }).waitFor();
  assert.equal(await path.innerText(), "Chat");
  assert.equal(await camera(), before);
  await page.keyboard.press("Escape");
  assert.equal(await fn.evaluate(el => el === document.activeElement), true);
  await page.getByRole("button", { name: "초기화", exact: true }).click();
  await file.waitFor({ state: "detached" });
  await direct();
  await child.press("Enter");
  await page.getByRole("button", { name: "뒤로 가기", exact: true }).click();
  assert.equal(await camera(), before);
  assert.equal(await fn.getAttribute("aria-pressed"), "true");
  await page.getByRole("button", { name: "뒤로 가기", exact: true }).click();
  assert.equal(await file.getAttribute("aria-pressed"), "true");
  assert.equal(await camera(), fileCamera);
  await page.getByRole("button", { name: "앞으로 가기", exact: true }).click();
  assert.equal(await fn.getAttribute("aria-pressed"), "true");
  assert.equal(await camera(), before);
  await page.getByRole("button", { name: "선택 해제" }).click();
  await page.getByRole("button", { name: "초기화", exact: true }).click();
  await file.waitFor({ state: "detached" });
  await direct();
  await page.locator("#map-folder-path").getByRole("button", { name: "전체 지도", exact: true }).click();
  const explorer = page.locator("#directory-list");
  await explorer.locator('summary[aria-label="Example 목록"]').click();
  await explorer.locator('button.explorer-folder-name[title="Chat"]').click();
  await direct();
});

test("지도 방문 이력이 폴더와 코드 선택, 카메라를 복원한다", { timeout: 40_000 }, async (t) => {
  const { project, repository, after } = await makeFixture(t, "Example");
  const chat = "App/Chat";
  const domain = `${chat}/Domain`;
  const useCases = `${domain}/UseCases`;
  const upload = `${useCases}/Upload.swift`;
  const files = [upload, `${domain}/Models/Media.swift`, `${domain}/Policy.swift`,
    ...Array.from({ length: 11 }, (_, index) => `${chat}/Controllers/Part${index}.swift`),
    ...Array.from({ length: 9 }, (_, index) => `${chat}/Entry${index}.swift`),
    ...Array.from({ length: 14 }, (_, index) => `${useCases}/Test${index}.swift`)];
  for (const file of files) {
    await mkdir(dirname(join(repository, file)), { recursive: true });
    await writeFile(join(repository, file), `struct ${basename(file, ".swift")} {}\n`);
  }
  await mkdir(join(project, ".worldmap"));
  await writeFile(join(project, ".worldmap", "repository.json"),
    JSON.stringify({ id: "example", path: repository, mapExpandedPaths: ["App"] }));
  const server = await startServer(project);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "no-preference" });
  page.setDefaultTimeout(8_000);
  await page.goto(server.url);
  const map = page.getByRole("region", { name: "코드 그래프" });
  const stage = map.locator("#map-stage");
  const marks = map.locator("#map-nodes");
  const pathBar = map.getByRole("navigation", { name: "지도 폴더 경로" });
  const current = pathBar.locator('[aria-current="location"]');
  const marker = (path, kind = "folder") => marks.locator(`[data-kind="${kind}"][data-path="${path}"]`);
  const back = map.getByRole("button", { name: "뒤로 가기", exact: true });
  const forward = map.getByRole("button", { name: "앞으로 가기", exact: true });
  const dialog = page.getByRole("dialog", { name: "코드 원문" });
  await marker(chat).waitFor();
  assert.equal(await back.isDisabled(), true);
  assert.equal(await forward.isDisabled(), true);
  const camera = () => marks.evaluate(node => node.style.transform);
  await marks.evaluate(node => {
    window.cameraFrames = [];
    new MutationObserver(() => {
      const transform = node.style.transform;
      if (transform !== window.cameraFrames.at(-1)?.transform) window.cameraFrames.push({ transform, time: performance.now() });
    }).observe(node, { attributes: true, attributeFilter: ["style"] });
  });
  async function settle() {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.waitForFunction(() => performance.now() - window.cameraFrames.at(-1).time > 100);
  }
  await stage.press("ArrowDown");
  const overview = await camera();
  await marker(chat).click();
  await page.waitForFunction(() => window.cameraFrames.length > 3);
  await settle();
  const chatCamera = await camera();
  assert.notEqual(chatCamera, overview);
  assert.equal(await current.textContent(), "Chat");
  const directPaths = await marks.locator("[data-path]").evaluateAll(nodes => nodes.map(node => node.dataset.path));
  await clickMovingFolder(page, marker(domain));
  await settle();
  assert.equal(await current.textContent(), "Domain");
  await map.getByRole("button", { name: "확대", exact: true }).click();
  await settle();
  const domainCamera = await camera();
  await marker(useCases).press("Enter");
  await settle();
  const useCasesCamera = await camera();
  assert.equal(await current.textContent(), "UseCases");
  await back.press("Enter");
  await settle();
  assert.equal(await camera(), domainCamera);
  assert.equal(await current.textContent(), "Domain");
  await back.click();
  await settle();
  assert.equal(await current.textContent(), "Chat");
  assert.equal(await camera(), chatCamera);
  assert.deepEqual(await marks.locator("[data-path]").evaluateAll(nodes => nodes.map(node => node.dataset.path)), directPaths);
  await forward.click();
  await forward.click();
  await settle();
  assert.equal(await camera(), useCasesCamera);
  assert.equal(await current.textContent(), "UseCases");
  assert.equal(await forward.isDisabled(), true);
  await back.click();
  await back.click();
  await back.click();
  await settle();
  assert.equal(await pathBar.isVisible(), false);
  assert.equal(await camera(), overview);
  assert.equal(await back.isDisabled(), true);
  assert.equal(await stage.evaluate(node => node === document.activeElement), true);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await forward.click();
  assert.equal(await camera(), chatCamera);
  await forward.click();
  assert.equal(await camera(), domainCamera);
  await forward.click();
  assert.equal(await camera(), useCasesCamera);
  await marker(upload, "file").press("Enter");
  await dialog.locator(".token.keyword").first().waitFor();
  await dialog.getByRole("button", { name: "코드 창 닫기" }).click();
  assert.equal(await current.textContent(), "UseCases");
  assert.equal(await marker(upload, "file").evaluate(node => node === document.activeElement), true);
  await back.click();
  assert.equal(await marker(upload, "file").getAttribute("aria-pressed"), "false");
  await page.setViewportSize({ width: 360, height: 620 });
  await forward.click();
  assert.equal(await marker(upload, "file").getAttribute("aria-pressed"), "true");
  assert.equal(await marker(upload, "file").evaluate(node => {
    const bounds = node.getBoundingClientRect();
    const stage = node.closest("#map-stage").getBoundingClientRect();
    return bounds.top >= stage.top && bounds.bottom <= stage.bottom && bounds.left >= stage.left && bounds.right <= stage.right;
  }), true);
  assert.equal(await dialog.isVisible(), false);
  await page.setViewportSize({ width: 1440, height: 900 });
  await back.click();
  await back.click();
  await marker(`${domain}/Models`).press("Enter");
  assert.equal(await current.textContent(), "Models");
  assert.equal(await forward.isDisabled(), true);
  await pathBar.getByRole("button", { name: "Chat", exact: true }).click();
  assert.equal(await current.textContent(), "Chat");
  await back.click();
  assert.equal(await current.textContent(), "Models");
  await rm(join(repository, domain, "Models", "Media.swift"));
  await page.waitForFunction(() => document.querySelector('#map-folder-path [aria-current="location"]')?.textContent === "Domain");
  await forward.click();
  assert.equal(await current.textContent(), "Chat");
  await back.click();
  assert.equal(await current.textContent(), "Domain");
});

test("탐색기에서 연 파일이 원문 창에 가려질 때만 지도를 옮기고 닫으면 폴더를 복원한다", { timeout: 35_000 }, async t => {
  const { root, project, after } = await makeWorkspace(t);
  const repository = join(root, "photo-client");
  const names = ["album", "cache", "camera", "chat", "compress", "draft", "history", "message", "network",
    "permissions", "photo", "profile", "retry", "storage", "upload"];
  await mkdir(join(repository, "src"), { recursive: true });
  execFileSync("git", ["-C", repository, "init", "--quiet"], { env: gitEnvironment });
  await Promise.all(names.map(name => writeFile(join(repository, "src", name + ".ts"),
    `export function ${name}() { return "${name}"; }\n`)));
  const server = await startServer(project);
  after.push(() => server.stop());
  addRepository(server.url, repository);
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 770 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(5_000);
  await page.goto(server.url);
  const explorer = page.locator("#directory-list");
  const map = page.locator("#map-nodes");
  const source = page.locator("#node-source");
  const screenshot = async name => {
    const directory = process.env.WORLDMAP_EXPLORER_QA_DIR;
    if (directory) await page.screenshot({ path: join(directory, name + ".png") });
  };
  await explorer.locator('summary[aria-label="photo-client 목록"]').click();
  await explorer.locator('summary[aria-label="src 목록"]').click();
  await explorer.getByRole("button", { name: "src", exact: true }).click();
  await map.locator('[data-kind="file"]').last().waitFor();
  const camera = () => map.evaluate(node => getComputedStyle(node).transform);
  const initial = await camera();
  const positions = await map.locator('[data-kind="file"]').evaluateAll(items => items.map(item => {
    const dot = item.querySelector(".map-dot").getBoundingClientRect();
    const label = item.querySelector(".map-label").getBoundingClientRect();
    return { name: item.dataset.path.split("/").at(-1), left: Math.min(dot.left, label.left), dot: dot.left };
  }));
  const edge = (await page.locator("#map-stage").boundingBox()).x + 8 + 480;
  const hidden = positions.find(item => item.name === "profile.ts" && item.dot < edge);
  const visible = positions.find(item => item.left > edge + 20);
  const nameOnly = positions.find(item => item.left < item.dot && item.left > edge - 160 + 4 && item.dot < edge);
  assert.ok(hidden && visible && nameOnly, JSON.stringify({ edge, positions }));
  const read = async item => {
    await explorer.getByRole("button", { name: item.name, exact: true }).click();
    await source.locator("#node-source-code").getByText(item.name.slice(0, -3), { exact: true }).waitFor();
    const marker = map.locator('[aria-pressed="true"]');
    assert.equal(await marker.getAttribute("data-path"), "src/" + item.name);
    return marker.evaluate(node => {
      const dot = node.querySelector(".map-dot").getBoundingClientRect();
      const label = node.querySelector(".map-label").getBoundingClientRect();
      const window = document.querySelector("#node-source").getBoundingClientRect();
      return { left: Math.min(dot.left, label.left), right: Math.max(dot.right, label.right), edge: window.right };
    });
  };
  const close = async (escape = false) => {
    if (escape) await page.keyboard.press("Escape");
    else await page.getByRole("button", { name: "코드 창 닫기" }).click();
    assert.equal(await source.isVisible(), false);
    assert.equal(await map.locator('[aria-pressed="true"]').count(), 0);
    assert.equal(await camera(), initial);
    assert.equal(await page.locator("#map-folder-path [aria-current]").innerText(), "src");
  };
  const resize = page.locator("#resize-node-source");
  const drag = async dx => {
    const handle = await resize.boundingBox();
    await page.mouse.move(handle.x + handle.width / 2, handle.y + 32);
    await page.mouse.down();
    await page.mouse.move(handle.x + handle.width / 2 + dx, handle.y + 32);
    await page.mouse.up();
  };
  await screenshot("folder");
  const clear = await read(visible);
  assert.ok(clear.left >= clear.edge);
  assert.equal(await camera(), initial);
  await screenshot("visible");
  await close();
  const covered = await read(hidden);
  await screenshot("covered");
  await close();
  await screenshot("closed");
  await read(visible);
  await drag(-160);
  await close();
  const clearName = await read(nameOnly);
  assert.ok(clearName.left >= clearName.edge);
  assert.equal(await camera(), initial);
  const target = Math.round((nameOnly.dot + nameOnly.left) / 2);
  await drag(target - clearName.edge);
  await screenshot("name-only");
  const shifted = await map.locator('[aria-pressed="true"] .map-label').boundingBox();
  assert.equal(Math.round((await source.boundingBox()).width + clearName.edge - 320), target);
  await close(true);
  assert.ok(shifted.x >= target && shifted.x - target <= 8);
  assert.ok(covered.left >= covered.edge && covered.left - covered.edge <= 8);
  assert.ok(covered.right <= 1440);

  const leftmost = positions.reduce((a, b) => a.left < b.left ? a : b);
  const rightmost = positions.reduce((a, b) => a.left > b.left ? a : b);
  const switchFiles = async (action, dy) => {
    await read(leftmost);
    await action();
    const replaced = await read(rightmost);
    assert.ok(replaced.left >= replaced.edge && replaced.right <= 1440, JSON.stringify(replaced));
    assert.equal(await map.evaluate(node => new DOMMatrix(getComputedStyle(node).transform).f), dy);
    await close();
  };
  await switchFiles(async () => {}, 0);
  await switchFiles(() => page.locator("#map-stage").press("ArrowDown"), -50);
  await switchFiles(async () => {
    await page.mouse.move(1130, 600);
    await page.mouse.down();
    await page.mouse.move(1130, 560, { steps: 4 });
    await page.mouse.up();
  }, -40);
  await switchFiles(async () => {
    await page.keyboard.press("Escape");
    await page.locator("#map-back").click();
  }, 0);
  await read(leftmost);
  await page.mouse.move(992, 470);
  await page.mouse.wheel(0, -36);
  await page.waitForFunction(() => new DOMMatrix(getComputedStyle(document.querySelector("#map-nodes")).transform).a > 1);
  const zoomed = await read(rightmost);
  assert.ok(zoomed.left >= zoomed.edge && zoomed.right <= 1440, JSON.stringify(zoomed));
  await close();
  await read(leftmost);
  await page.setViewportSize({ width: 1180, height: 770 });
  await page.waitForFunction(() => {
    const label = document.querySelector('#map-nodes [aria-pressed="true"] .map-label');
    return document.querySelector("#map-stage").getBoundingClientRect().right === 1180 &&
      label.getBoundingClientRect().left >= document.querySelector("#node-source").getBoundingClientRect().right;
  });
  await page.setViewportSize({ width: 1440, height: 770 });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const next = await map.locator('[data-kind="file"]').evaluateAll(items => {
    const right = item => item.querySelector(".map-dot").getBoundingClientRect().right;
    const target = items.reduce((a, b) => right(a) > right(b) ? a : b);
    return { name: target.dataset.path.split("/").at(-1) };
  });
  const afterResize = await read(next);
  assert.ok(afterResize.left >= afterResize.edge && afterResize.right <= 1440, JSON.stringify(afterResize));
  await close();

  let captured, release;
  const started = new Promise(resolve => { captured = resolve; });
  const resume = new Promise(resolve => { release = resolve; });
  await page.route("**/api/node-source?*", async route => {
    const response = await route.fetch();
    captured();
    await resume;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    await explorer.getByRole("button", { name: hidden.name, exact: true }).click();
    await started;
    await read(visible);
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
  }
  assert.match(await source.locator("#node-source-code").textContent(), new RegExp(visible.name.slice(0, -3)));
  await writeFile(join(repository, "src", "added.ts"), "export function added() {}\n");
  await explorer.getByRole("button", { name: "added.ts", exact: true }).waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await page.evaluate(() => document.activeElement.textContent), visible.name);
  await read(visible);
  await rm(join(repository, "src", visible.name));
  await source.waitFor({ state: "hidden" });
  assert.equal(await map.locator('[aria-pressed="true"]').count(), 0);
  assert.equal(await page.locator("#map-folder-path [aria-current]").innerText(), "src");

  await page.setViewportSize({ width: 1440, height: 480 });
  const sidebar = page.locator("#sidebar");
  const state = () => sidebar.evaluate(node => ({
    scroll: node.scrollTop,
    open: Array.from(node.querySelectorAll("details[open]"), item => item.dataset.path),
  }));
  await sidebar.evaluate(node => { node.scrollTop = node.scrollHeight; });
  const before = await state();
  assert.ok(before.scroll > 0);
  await page.locator("#map-folder-path button").first().click();
  assert.deepEqual(await state(), before);
  await map.locator('[data-kind="folder"][data-path="src"]').press("Enter");
  assert.deepEqual(await state(), before);
  await map.locator('[data-path="src/profile.ts"]').press("Enter");
  await source.locator("#node-source-code").getByText("profile", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await map.locator('[aria-pressed="true"]').getAttribute("data-path"), "src/profile.ts");
  assert.deepEqual(await state(), before);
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
  const server = await startServer(project);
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
  await explorer.locator('summary[aria-label="사진 예제 목록"]').click();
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
  assert.equal(await map.locator("#map-folder-path [aria-current]").innerText(), "사진 예제");
  assert.equal(await photos.getAttribute("aria-pressed"), "false");
  await map.locator("#map-folder-path button").first().click();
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

  await page.setViewportSize({ width: 360, height: 600 });
  await page.waitForFunction(() => {
    const bounds = selector => document.querySelector(selector).getBoundingClientRect();
    return bounds("#map-stage").right <= innerWidth && bounds("#close-node-source").right <= innerWidth &&
      bounds("#node-source").bottom <= innerHeight;
  });
  await close.click({ trial: true });
  if (screenshots) await page.screenshot({ path: join(screenshots, "narrow.png") });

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
  await page.setViewportSize({ width: 900, height: 800 });
  await sidebarToggle.click();
  assert.equal(await sidebarToggle.getAttribute("aria-expanded"), "true");
  await page.getByRole("searchbox", { name: "기능 검색" }).click({ trial: true, timeout: 2000 });
  for (const name of ["확대", "축소", "초기화"]) {
    await map.getByRole("button", { name, exact: true }).click({ trial: true, timeout: 2000 });
  }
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
  await mkdir(join(project, ".worldmap"));
  await writeFile(join(project, ".worldmap", "repository.json"), JSON.stringify({ repositories: [
    { id: "first", path: first, mapExpandedPaths: ["Media", "Server"] },
    { id: "second", path: second, mapExpandedPaths: ["Media", "Server"] },
  ] }));
  const server = await startServer(project, {
    WORLDMAP_TEST_PUBLICATION_BARRIERS: barriers,
    WORLDMAP_TEST_RECOVERY_BARRIERS: barriers,
  });
  after.push(() => server.stop());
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
  assert.equal(await page.getByRole("button", { name: "대화", exact: true }).count(), 0);
  assert.match(addRepository(server.url, repository), /저장소 등록 완료/);
  const persisted = JSON.parse(await readFile(join(project, ".worldmap", "repository.json"), "utf8"));
  assert.equal(persisted.path, repository);
  try {
    await focusCaller(page);
    await policyNode(page, initialPolicy).waitFor({ timeout: 10_000 });
  } catch (error) {
    const status = await (await page.request.get("/api/repository")).json();
    throw new Error(`최초 호출이 표시되지 않았습니다. ${JSON.stringify(status.repository)} ${error.message}`, { cause: error });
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
    await explorer.locator(`summary[aria-label="${name} 목록"]`).click();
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
  await map.getByRole("button", { name: "초기화" }).click();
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
  await page.waitForFunction(([node, scale]) =>
    Math.abs(new DOMMatrix(getComputedStyle(node).transform).a - scale * Math.exp(110 * .0015)) < .00001,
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
  const movedStars = await starsInCorner();
  assert.deepEqual(movedStars.map(([pixel]) => pixel), distantStars.map(([pixel]) => pixel));
  // 같은 별을 다시 그릴 때 Chrome의 8비트 투명도 반올림은 한 단계 차이 날 수 있다.
  assert.ok(movedStars.every(([, alpha], index) => Math.abs(alpha - distantStars[index][1]) <= 1));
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
  assert.equal((await cameraState()).scale, 1);
  assert.equal(await from.getAttribute("aria-pressed"), "true");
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
  await map.getByRole("button", { name: "ExplorerExample.swift", exact: true }).waitFor({ timeout: 10_000 });
  const updatedMarkers = await region.getByRole("button").allTextContents();
  assert.ok(originalMarkers.every(name => updatedMarkers.includes(name)));
  assert.deepEqual(await stablePosition(), beforeSave);
  const pathBar = map.getByRole("navigation", { name: "지도 폴더 경로" });
  await pathBar.getByRole("button", { name: "전체 지도", exact: true }).click();
  await map.getByRole("button", { name: "Alpha", exact: true }).click();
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

async function callerInMap(page) {
  const map = page.getByRole("region", { name: "코드 그래프" });
  const file = map.getByRole("button", { name: basename(callerPath), exact: true });
  if (await file.isVisible()) return file;
  let path = "";
  for (const part of dirname(callerPath).split("/")) {
    path = path ? `${path}/${part}` : part;
    const folder = map.locator(`[data-kind="folder"][data-path="${path}"]`);
    await folder.waitFor();
    await folder.press("Enter");
  }
  return file;
}

async function focusCaller(page) {
  const map = page.getByRole("region", { name: "코드 그래프" });
  const close = page.getByRole("button", { name: "코드 창 닫기" });
  const file = await callerInMap(page);
  await file.waitFor();
  await file.press("Enter");
  await close.click();
  const caller = map.getByRole("button", { name: callerDeclaration, exact: true });
  await caller.waitFor();
  await caller.press("Enter");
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
  page.on("request", request => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) topLevelLoads++;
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

test("파일 감시가 저장소와 하위 폴더의 제외 규칙을 따르고 규칙 변경 뒤 새 경로를 감시한다", { timeout: 30_000 }, async (t) => {
  const fixture = await makeFixture(t);
  const { repository, root } = fixture;
  const pathsLog = join(root, "watched-paths");
  const rootRules = join(repository, ".gitignore");
  const nestedRules = join(repository, "Visible", ".gitignore");
  await mkdir(join(repository, "Generated"));
  await mkdir(join(repository, "Reincluded"));
  await mkdir(join(repository, "Visible", "BuildRecords"), { recursive: true });
  await writeFile(rootRules, "/Generated/\n/Reincluded\n");
  await writeFile(join(repository, ".worldmapignore"), "!/Reincluded/\n!/Reincluded/Included.swift\n");
  await writeFile(nestedRules, "/BuildRecords/\n/hidden.swift\n");
  await writeFile(join(repository, "Generated", "Uncovered.swift"), "enum Uncovered {}\n");
  await writeFile(join(repository, "Reincluded", "Included.swift"), "enum IncludedAgain {}\n");
  await writeFile(join(repository, "Visible", "BuildRecords", "Ignored.swift"), "enum Ignored {}\n");
  await writeFile(join(repository, "Visible", "hidden.swift"), "enum Hidden {}\n");
  await writeFile(join(repository, "Visible", "Included.swift"), "enum Included {}\n");
  const readPaths = async () => JSON.parse((await readFile(pathsLog, "utf8")).trim().split("\n").at(-1));
  const { page } = await startBrowserFixture(fixture, { environment: { WORLDMAP_TEST_WATCH_PATHS: pathsLog } });
  async function waitForSource(path) {
    const deadline = performance.now() + 8_000;
    while (performance.now() < deadline) {
      const { graph } = await (await page.request.get("/api/graph")).json();
      if (graph?.nodes.some(node => node.path === path)) return;
      await wait(50);
    }
    assert.fail(`지도에서 ${path}를 확인하지 못했습니다.`);
  }
  const initial = await readPaths();
  assert.ok(initial.includes("Visible/Included.swift"));
  assert.ok(initial.includes("Reincluded/Included.swift"));
  assert.ok(initial.includes("Visible/.gitignore"));
  assert.ok(!initial.includes("Generated"), "제외 폴더에는 감시를 등록하지 않아야 한다");
  assert.ok(!initial.includes("Visible/BuildRecords"));
  assert.ok(!initial.includes("Visible/hidden.swift"));

  await atomicSave(rootRules, "/Reincluded\n");
  await waitForSource("Generated/Uncovered.swift");
  assert.ok((await readPaths()).includes("Generated/Uncovered.swift"));

  const saved = join(repository, "Generated", "Saved.swift");
  await atomicSave(saved, "enum Saved {}\n");
  await waitForSource("Generated/Saved.swift");
});

test("파일 감시가 Windows 경로 구분자를 저장소 루트와 일치시킨다", () => {
  const sources = new URL("../dist/sources.js", import.meta.url).href;
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { registerHooks } from "node:module";
    import { win32 } from "node:path";
    import { FSWatcher } from "chokidar";
    const sources = process.argv[1];
    const url = "data:text/javascript," + encodeURIComponent(
      'import { win32 } from "node:path"; export const { basename, dirname, isAbsolute, join, relative, sep } = win32;'
    );
    const hook = registerHooks({
      resolve(specifier, context, next) {
        if (specifier === "node:path" && context.parentURL === sources) return { url, shortCircuit: true };
        return next(specifier, context);
      },
    });
    const { sourceWatchScope } = await import(sources);
    hook.deregister();
    const root = win32.join("C:/", "worldmap-watch-fixture", "repo");
    const watcher = new FSWatcher({ ignored: sourceWatchScope(root).ignored });
    try {
      assert.equal(watcher._isIgnored(win32.join(root, "Sources", "App.swift")), false);
      assert.equal(watcher._isIgnored(win32.join(root, ".git", "config")), true);
    } finally {
      await watcher.close();
    }
  `, sources]);
});

async function expectRepositoryStatus(server, status) {
  const deadline = performance.now() + 6_000;
  let repository;
  while (performance.now() < deadline) {
    const { repositories } = await (await fetch(server.url + "/api/group")).json();
    repository = repositories[0]?.repository;
    if (repository?.status === status) return repository;
    await wait(50);
  }
  assert.equal(repository?.status, status, repository?.error ?? "저장소 상태가 전환되지 않았습니다.");
}

async function expectWatchStatus(server, status, timeout = 12_000) {
  const deadline = performance.now() + timeout;
  let repository;
  while (performance.now() < deadline) {
    const { repositories } = await (await fetch(server.url + "/api/group")).json();
    repository = repositories[0]?.repository;
    if (repository && repository.watch?.status === status) return repository;
    await wait(50);
  }
  assert.fail("감시 상태가 전환되지 않았습니다. " + JSON.stringify(repository?.watch));
}

test("첫 감시가 실패해도 자동 재시도 중에 첫 지도를 공개한다", { timeout: 20_000 }, async (t) => {
  const { repository, project, root, after } = await makeFixture(t);
  const gate = join(root, "watch-gate");
  await writeFile(gate, "");
  const server = await startServer(project, { WORLDMAP_TEST_WATCH_GATE: gate });
  after.push(() => server.stop());
  addRepository(server.url, repository);
  const ready = await expectRepositoryStatus(server, "ready");
  assert.equal(ready.watch?.status, "interrupted");
  const { graph } = await (await fetch(server.url + "/api/graph")).json();
  inspectCall(graph);
  await expectWatchStatus(server, "failed");
  assert.equal((await readFile(gate, "utf8")).trim().split("\n").length, 5);
});

test("첫 감시와 백그라운드 감시가 제한 시간을 넘겨도 지도를 공개한다", { timeout: 20_000 }, async (t) => {
  const { repository, project, root, after } = await makeFixture(t);
  const stall = join(root, "watch-stall");
  await writeFile(stall, "");
  const server = await startServer(project, { WORLDMAP_TEST_WATCH_STALL: stall });
  after.push(() => server.stop());
  addRepository(server.url, repository);
  const ready = await expectRepositoryStatus(server, "ready");
  assert.equal(ready.watch?.status, "interrupted");
  const deadline = performance.now() + 9_000;
  let attempts;
  do {
    attempts = (await readFile(stall, "utf8")).trim().split("\n").map(Number);
    if (attempts.length < 3) await wait(50);
  } while (attempts.length < 3 && performance.now() < deadline);
  assert.equal(attempts.length, 3);
  assert.ok(attempts[1] - attempts[0] >= 1_450, "첫 감시 1초 제한과 0.5초 지연을 적용해야 합니다.");
  assert.ok(attempts[2] - attempts[1] >= 2_950, "자동 감시 2초 제한과 1초 지연을 적용해야 합니다.");
  const { graph } = await (await fetch(server.url + "/api/graph")).json();
  inspectCall(graph);
});

async function expectWatchedFile(server, path) {
  const deadline = performance.now() + 6_000;
  while (performance.now() < deadline) {
    const { graph } = await (await fetch(server.url + "/api/graph")).json();
    if (graph?.nodes.some(node => node.path === path)) return;
    await wait(50);
  }
  assert.fail("감시 중 저장한 파일이 지도에 반영되지 않았습니다.");
}

async function expectWatchAttempts(path, count) {
  const deadline = performance.now() + 4_500;
  let attempts = [];
  while (performance.now() < deadline) {
    attempts = (await readFile(path, "utf8")).trim().split("\n").filter(Boolean);
    if (attempts.length >= count) return;
    await wait(25);
  }
  assert.fail(`감시 시도를 ${count}회 기다렸지만 ${attempts.length}회 실행됐습니다.`);
}

test("감시 재연결 뒤 폐기된 증분 분석에 이어 감시 공백을 다시 분석한다", { timeout: 25_000 }, async (t) => {
  const { repository, project, root, after } = await makeFixture(t);
  const gate = join(root, "watch-gate");
  const barriers = join(root, "update-barriers");
  await mkdir(barriers);
  const server = await startServer(project, {
    WORLDMAP_TEST_WATCH_GATE: gate, WORLDMAP_TEST_PUBLICATION_BARRIERS: barriers,
  });
  after.push(() => server.stop());
  addRepository(server.url, repository);
  await expectRepositoryStatus(server, "ready");

  const source = join(repository, callerPath);
  await atomicSave(source, replacePhotoPolicy(await readFile(source, "utf8")));
  const discarded = await pendingPublication(barriers);
  await writeFile(gate, "");
  await expectWatchStatus(server, "interrupted");
  const missed = "AddedDuringInterruption.swift";
  await writeFile(join(repository, missed), "enum AddedDuringInterruption {}\n");
  await unlink(gate);
  await expectWatchStatus(server, "recovering");
  inspectCall((await (await fetch(server.url + "/api/graph")).json()).graph);

  await writeFile(join(barriers, discarded.replace("ready-", "release-")), "");
  await expectWatchedFile(server, missed);
  await expectWatchStatus(server, undefined);
  inspectUpdatedCall((await (await fetch(server.url + "/api/graph")).json()).graph);
});

test("감시 재연결 뒤 이전 증분 분석 실패가 있어도 감시 공백을 다시 분석한다", { timeout: 25_000 }, async (t) => {
  const { repository, project, root, after } = await makeFixture(t);
  const gate = join(root, "watch-gate");
  const barriers = join(root, "update-barriers");
  await mkdir(barriers);
  const server = await startServer(project, {
    WORLDMAP_TEST_WATCH_GATE: gate, WORLDMAP_TEST_PUBLICATION_BARRIERS: barriers,
  });
  after.push(() => server.stop());
  addRepository(server.url, repository);
  await expectRepositoryStatus(server, "ready");
  const unpublished = "Unpublished.swift";
  await writeFile(join(repository, unpublished), "enum Unpublished {}\n");
  const failed = await pendingPublication(barriers);
  await writeFile(join(barriers, failed.replace("ready-", "fail-")), "");
  await expectRepositoryStatus(server, "failed");

  await writeFile(gate, "");
  await expectWatchStatus(server, "interrupted");
  const missed = "AddedAfterFailure.swift";
  await writeFile(join(repository, missed), "enum AddedAfterFailure {}\n");
  await unlink(gate);
  await expectWatchedFile(server, missed);
  await expectWatchStatus(server, undefined);
  const { graph } = await (await fetch(server.url + "/api/graph")).json();
  assert.ok(graph.nodes.some(node => node.path === unpublished));
});

test("첫 감시 중 교체된 폴더의 파일은 첫 지도에 공개하지 않는다", { timeout: 25_000 }, async (t) => {
  const { repository, project, root, after } = await makeFixture(t);
  const stall = join(root, "watch-stall");
  const replacement = join(root, "replacement");
  const original = join(root, "original");
  await mkdir(replacement);
  await writeFile(join(replacement, "Unregistered.swift"), "enum Unregistered {}\n");
  await writeFile(stall, "");
  const server = await startServer(project, { WORLDMAP_TEST_WATCH_STALL: stall });
  after.push(() => server.stop());
  addRepository(server.url, repository);
  await expectWatchAttempts(stall, 1);
  await rename(repository, original);
  await rename(replacement, repository);
  await unlink(stall);

  await expectWatchStatus(server, "failed", 10_000);
  const failed = await expectRepositoryStatus(server, "failed");
  assert.match(failed.error, /원래 위치/);
  const { graph } = await (await fetch(server.url + "/api/graph")).json();
  assert.equal(graph, null);

  await rename(repository, replacement);
  await rename(original, repository);
  const retry = await fetch(server.url + "/api/retry", { method: "POST", headers: { Origin: server.url } });
  assert.equal(retry.status, 202);
  await expectRepositoryStatus(server, "ready");
  inspectCall((await (await fetch(server.url + "/api/graph")).json()).graph);
});

test("백그라운드 감시 시도 중 첫 분석을 수동으로 다시 실행한다", { timeout: 20_000 }, async (t) => {
  const { repository, project, root, after } = await makeFixture(t);
  const stall = join(root, "watch-stall");
  const rule = join(repository, ".gitignore");
  await writeFile(stall, "");
  await writeFile(join(repository, "rules.txt"), "/Ignored.swift\n");
  await symlink("rules.txt", rule);
  const server = await startServer(project, { WORLDMAP_TEST_WATCH_STALL: stall });
  after.push(() => server.stop());
  addRepository(server.url, repository);
  const failed = await expectRepositoryStatus(server, "failed");
  assert.match(failed.error, /제외 규칙을 읽을 수 없습니다/);
  await unlink(rule);
  await expectWatchAttempts(stall, 2);

  const retry = await fetch(server.url + "/api/retry", { method: "POST", headers: { Origin: server.url } });
  assert.equal(retry.status, 202);
  const ready = await expectRepositoryStatus(server, "ready");
  assert.equal(ready.watch?.status, "interrupted");
  inspectCall((await (await fetch(server.url + "/api/graph")).json()).graph);
});

test("원격 브랜치가 첫 분석을 기다리는 동안에도 감시를 다시 시도한다", { timeout: 25_000 }, async (t) => {
  const { repository, project, root, after } = await makeFixture(t);
  const git = (folder, ...args) => execFileSync("git", ["-C", folder, ...args], { env: gitEnvironment, timeout: 8_000 });
  const commit = (folder) => {
    git(folder, "add", ".");
    git(folder, "-c", "user.name=World Map Test", "-c", "user.email=worldmap@example.invalid",
      "commit", "--quiet", "--no-gpg-sign", "-m", "원격 감시 검증");
  };
  git(repository, "branch", "-M", "main");
  commit(repository);
  const bare = join(root, "origin.git");
  const other = join(root, "remote-update");
  git(root, "init", "--quiet", "--bare", bare);
  git(repository, "push", "--quiet", bare, "HEAD:refs/heads/main");
  git(root, "clone", "--quiet", "--branch", "main", bare, other);
  const remoteFile = "VerifiedRemote.swift";
  await writeFile(join(other, remoteFile), "enum VerifiedRemote {}\n");
  commit(other);
  git(other, "push", "--quiet", "origin", "main");
  const remote = "https://github.com/worldmap-fixture/watch-retry.git";
  git(repository, "remote", "add", "origin", remote);
  git(repository, "config", "url.file://" + bare + ".insteadOf", remote);

  const barriers = join(root, "initial-barriers");
  const gate = join(root, "watch-gate");
  await mkdir(barriers);
  await writeFile(gate, "");
  const server = await startServer(project, {
    WORLDMAP_TEST_WATCH_GATE: gate, WORLDMAP_TEST_INITIAL_PUBLICATION_BARRIERS: barriers,
  });
  after.push(() => server.stop());
  const added = await fetch(server.url + "/api/repository", {
    method: "POST", headers: { Origin: server.url, "Content-Type": "application/json" },
    body: JSON.stringify({ path: repository, syncBranch: "main" }),
  });
  assert.equal(added.status, 201);
  const first = await pendingPublication(barriers);
  await expectWatchAttempts(gate, 3);
  const { graph } = await (await fetch(server.url + "/api/graph")).json();
  assert.equal(graph, null);

  await unlink(gate);
  await writeFile(join(barriers, first.replace("ready-", "release-")), "");
  await expectWatchedFile(server, remoteFile);
  await expectWatchStatus(server, undefined);
});

test("첫 지도에서 자동 감시가 끝나면 수동 재시도와 감시 공백 복구를 사용할 수 있다", { timeout: 45_000 }, async (t) => {
  const { repository, project, root, after } = await makeFixture(t);
  const gate = join(root, "watch-gate");
  await writeFile(gate, "");
  await writeFile(join(repository, "Removed.swift"), "enum Removed {}\n");
  await writeFile(join(repository, "ExcludedLater.swift"), "enum ExcludedLater {}\n");
  const server = await startServer(project, { WORLDMAP_TEST_WATCH_GATE: gate });
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage();
  await page.goto(server.url);
  addRepository(server.url, repository);
  const graphFile = await callerInMap(page);
  const retry = page.getByRole("button", { name: "다시 시도" });
  await graphFile.waitFor();
  await retry.waitFor({ state: "visible", timeout: 12_000 });
  assert.equal(await page.locator("#notice-text").textContent(), "파일을 저장해도 지도에 자동으로 반영되지 않습니다.");

  await retry.click();
  await retry.waitFor({ state: "hidden" });
  const duplicate = await page.request.post(`${server.url}/api/retry`, { headers: { Origin: server.url } });
  assert.equal(duplicate.status(), 202, "시도 사이에 도착한 중복 요청도 같은 복구에 합쳐야 한다.");
  await retry.waitFor({ state: "visible", timeout: 12_000 });
  assert.equal((await readFile(gate, "utf8")).trim().split("\n").length, 9, "수동 요청은 즉시 한 번과 추가 세 번을 시도한다.");
  assert.ok(await graphFile.isVisible());

  const source = join(repository, callerPath);
  await atomicSave(source, replacePhotoPolicy(await readFile(source, "utf8")));
  await atomicSave(join(repository, "DuringGap.swift"), "enum DuringGap {}\n");
  await unlink(join(repository, "Removed.swift"));
  await atomicSave(join(repository, ".gitignore"), "/ExcludedLater.swift\n");
  await unlink(gate);
  await retry.click();
  await expectWatchStatus(server, undefined);
  const { graph } = await (await fetch(server.url + "/api/graph")).json();
  inspectUpdatedCall(graph);
  assert.ok(graph.nodes.some(node => node.path === "DuringGap.swift"));
  assert.ok(!graph.nodes.some(node => node.path === "Removed.swift" || node.path === "ExcludedLater.swift"));
  await page.locator("#notice").waitFor({ state: "hidden" });
  await atomicSave(join(repository, "AfterRecovery.swift"), "enum AfterRecovery {}\n");
  await expectWatchedFile(server, "AfterRecovery.swift");
});

test("서버가 감시 재시도 예약을 정리하고 재실행하면 정상적으로 첫 지도를 공개한다", { timeout: 20_000 }, async (t) => {
  const { repository, project, root, after } = await makeFixture(t);
  const stall = join(root, "watch-stall");
  await writeFile(stall, "");
  const first = await startServer(project, { WORLDMAP_TEST_WATCH_STALL: stall });
  after.push(() => first.stop());
  addRepository(first.url, repository);
  await expectWatchStatus(first, "interrupted");
  const attempts = await readFile(stall, "utf8");
  assert.equal(attempts.trim().split("\n").length, 1);
  await first.stop();

  const restarted = await startServer(project);
  after.push(() => restarted.stop());
  const ready = await expectRepositoryStatus(restarted, "ready");
  assert.equal(ready.watch, undefined);
  const { graph } = await (await fetch(restarted.url + "/api/graph")).json();
  inspectCall(graph);
  assert.equal(await readFile(stall, "utf8"), attempts);
});

test("감시 없는 첫 분석에서 제외 규칙이 바뀌면 이전 규칙으로 만든 지도를 공개하지 않는다", { timeout: 25_000 }, async (t) => {
  const { repository, project, root, after } = await makeFixture(t);
  const gate = join(root, "watch-gate");
  const barriers = join(root, "initial-barriers");
  await mkdir(barriers);
  await writeFile(gate, "");
  await writeFile(join(repository, "ExcludedLater.swift"), "enum ExcludedLater {}\n");
  const server = await startServer(project, {
    WORLDMAP_TEST_WATCH_GATE: gate, WORLDMAP_TEST_INITIAL_PUBLICATION_BARRIERS: barriers,
  });
  after.push(() => server.stop());
  addRepository(server.url, repository);
  const first = await pendingPublication(barriers);
  await atomicSave(join(repository, ".gitignore"), "/ExcludedLater.swift\n");
  await writeFile(join(barriers, first.replace("ready-", "release-")), "");
  const failed = await expectRepositoryStatus(server, "failed");
  assert.match(failed.error, /제외 규칙이 바뀌었습니다/);
  const { graph } = await (await fetch(server.url + "/api/graph")).json();
  assert.equal(graph, null);
});

test("파일 감시가 심볼릭 링크 제외 규칙의 오류를 공개하고 다시 시도할 때 복구한다", { timeout: 25_000 }, async (t) => {
  const { repository, project, after } = await makeFixture(t);
  await writeFile(join(repository, "rules.txt"), "/Synthetic/\n");
  const rule = join(repository, ".gitignore");
  await symlink("rules.txt", rule);
  const server = await startServer(project);
  after.push(() => server.stop());
  addRepository(server.url, repository);
  const failed = await expectRepositoryStatus(server, "failed");
  assert.match(failed.error, /제외 규칙을 읽을 수 없습니다.*\.gitignore/);

  await atomicSave(rule, "/Synthetic/\n");
  const retry = await fetch(server.url + "/api/retry?repository=" + encodeURIComponent(failed.id), {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: server.url },
    body: "{}",
  });
  assert.ok([202, 404].includes(retry.status));
  await expectRepositoryStatus(server, "ready");
  const { graph } = await (await fetch(server.url + "/api/graph")).json();
  inspectCall(graph);
  await atomicSave(join(repository, "Saved.swift"), "enum Saved {}\n");
  await expectWatchedFile(server, "Saved.swift");
});

test("파일 감시가 준비 중 바뀐 제외 규칙으로 재등록하고 후속 저장을 반영한다", { timeout: 25_000 }, async (t) => {
  const { repository, project, root, after } = await makeFixture(t);
  const replacement = join(root, "replacement-rule");
  const pathsLog = join(root, "watched-paths");
  await mkdir(join(repository, "Generated"));
  await writeFile(join(repository, "Generated", "Initial.swift"), "enum Initial {}\n");
  await writeFile(join(repository, ".worldmapignore"), "/Generated/\n");
  await writeFile(replacement, "/Other/\n");
  const server = await startServer(project, {
    WORLDMAP_TEST_WATCH_PATHS: pathsLog,
    WORLDMAP_TEST_RULE_BEFORE_WATCH: replacement,
  });
  after.push(() => server.stop());
  addRepository(server.url, repository);
  await expectRepositoryStatus(server, "ready");
  const first = await (await fetch(server.url + "/api/graph")).json();
  assert.ok(first.graph.nodes.some(node => node.path === "Generated/Initial.swift"));
  const paths = (await readFile(pathsLog, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.ok(!paths[0].includes(join("Generated", "Initial.swift")), "첫 감시가 변경 전 규칙을 사용해야 합니다.");
  assert.ok(paths.at(-1).includes(join("Generated", "Initial.swift")), "재포함한 파일을 감시해야 합니다.");

  await atomicSave(join(repository, "Generated", "Saved.swift"), "enum Saved {}\n");
  await expectWatchedFile(server, "Generated/Saved.swift");
});

test("파일 감시가 하위 제외 규칙 복원 뒤 시작된 자동 분석에서도 복구된다", { timeout: 25_000 }, async (t) => {
  const { repository, project, after } = await makeFixture(t);
  await writeFile(join(repository, "rules.txt"), "/Synthetic/\n");
  const rule = join(repository, photoRegion, ".gitignore");
  await symlink("../rules.txt", rule);
  const server = await startServer(project);
  after.push(() => server.stop());
  addRepository(server.url, repository);
  const failed = await expectRepositoryStatus(server, "failed");
  assert.match(failed.error, /제외 규칙을 읽을 수 없습니다.*\.gitignore/);

  await atomicSave(rule, "/Synthetic/\n");
  await atomicSave(join(repository, "Trigger.swift"), "enum Trigger {}\n");
  await expectRepositoryStatus(server, "ready");
  const saved = join(photoRegion, "Saved.swift");
  await atomicSave(join(repository, saved), "enum Saved {}\n");
  await expectWatchedFile(server, saved);
});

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
  await notice.filter({ hasText: "자동 갱신이 잠시 중단됐습니다" }).waitFor({ state: "visible", timeout: 6_000 });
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
  await notice.filter({ hasText: "자동 갱신이 잠시 중단됐습니다" }).waitFor({ state: "visible", timeout: 8_000 });
  await rename(rule, stashedRule);
  await atomicSave(source, replacePhotoPolicy(await readFile(source, "utf8")));
  await retry.waitFor({ state: "visible", timeout: 14_000 });
  assert.equal((await readFile(gate, "utf8")).trim().split("\n").length, 4);
  assert.equal(await notice.textContent(), "파일을 저장해도 지도에 자동으로 반영되지 않습니다.");
  assert.ok(await oldCall.isVisible());
  assert.equal(server.updates.length, 0);

  await rename(gate, join(fixture.root, "watch-restored"));
  await retry.click();
  await notice.filter({ hasText: "기존 제외 규칙 .worldmapignore을 찾을 수 없습니다" })
    .waitFor({ state: "visible", timeout: 8_000 });
  assert.ok(await oldCall.isVisible());

  await rename(stashedRule, rule);
  const failedPublication = await pendingPublication(barriers);
  await writeFile(join(barriers, failedPublication.replace("ready-", "fail-")), "");
  await notice.filter({ hasText: "최근에 저장한 코드를 지도에 반영하지 못했습니다." }).waitFor({ state: "visible" });
  assert.ok(await oldCall.isVisible());
  await retry.click();
  const publication = await pendingPublication(barriers, failedPublication);
  assert.equal(await notice.textContent(), "저장한 코드를 지도에 다시 반영하고 있습니다.");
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
  page.on("request", request => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) navigations++;
  });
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
  const legacyRoutes = ["/api/implementation", "/api/current-flow", "/api/project-flow"];
  const legacyRequests = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (legacyRoutes.includes(path)) legacyRequests.push(path);
  });
  let navigations = 0;
  page.on("request", request => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) navigations++;
  });
  await page.goto(server.url);
  await page.locator("[data-search-repository]").filter({ hasText: /^frontend$/ }).click();
  await page.locator('#directory-list summary[aria-label="frontend 목록"]').click();
  const dialog = page.getByRole("dialog", { name: "코드 원문" });
  const code = dialog.locator("#node-source-code");
  const files = page.locator("#directory-list");
  await files.getByRole("button", { name: entry, exact: true }).click();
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
  assert.deepEqual(legacyRequests, []);
  for (const path of legacyRoutes) assert.equal((await page.request.get(path)).status(), 404);
  t.diagnostic("Chrome " + browser.version() + ". TSX 원문과 TS 검색 결과를 열고 호출 대상의 갱신을 확인했습니다.");
});

test("별도 정책 파일 없이 승인 계획과 통과, 리뷰 필요, 검증 보류를 같은 Chrome 탭에 반영한다", { timeout: 40_000 }, async t => {
  const { root, project, repository, after } = await makeFixture(t);
  const git = (...args) => execFileSync("git", ["-C", repository, ...args], { env: gitEnvironment, encoding: "utf8" }).trim();
  git("add", ".");
  git("-c", "user.name=World Map Test", "-c", "user.email=worldmap@example.invalid", "commit", "--quiet", "--no-gpg-sign", "-m", "검증 기준");
  const base = git("rev-parse", "HEAD");
  git("remote", "add", "origin", "https://github.com/team/fixture.git");
  const remote = { state: "OPEN", isDraft: false, baseRefName: "main", baseRefOid: base,
    baseRef: { name: "main", target: { oid: base } }, headRefOid: base };
  const directory = join(root, "fixture-tools");
  await mkdir(directory);
  const state = join(root, "pulls.json");
  const writes = join(root, "remote-writes.log");
  await writeFile(state, JSON.stringify(remote));
  await writeFile(join(directory, "gh"), `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv.includes("--method") || process.argv[2] !== "api") {
  fs.appendFileSync(process.env.WORLDMAP_TEST_WRITES, "unexpected write");
  process.exit(1);
}
const number = Number(process.argv.find(arg => arg.startsWith("number=")).slice(7));
const state = JSON.parse(require("node:fs").readFileSync(process.env.WORLDMAP_TEST_PULLS, "utf8"));
console.log(JSON.stringify({ data: { repository: { pullRequest: {
  ...state, number, title: number === 12 ? "공용 전송 동작 조정" : "전송 검사 결과 확인",
  url: "https://github.com/team/fixture/pull/" + number,
} } } }));
`, { mode: 0o755 });
  const tasks = join(root, "tasks");
  const taskFolder = join(tasks, "photo");
  await mkdir(taskFolder, { recursive: true });
  await mkdir(join(project, ".worldmap"));
  await writeFile(join(project, ".worldmap", "repository.json"), JSON.stringify({ id: "검증용 앱", path: repository }));
  const { task, phase } = photoPlan();
  task.implementation = [{ workspace: "app", baseCommit: base }];
  const tests = [{ name: "운영 경계 조건", steps: "10MB 사진을 선택하고 전송합니다.", expected: "한 번 전송됩니다.", basis: "UP-01" }];
  task.review.tests = tests;
  phase.changes[0].pullRequests = [{ repository: "team/fixture", number: 12 }, { repository: "team/fixture", number: 13 }];
  const plan = join(taskFolder, "worldmap-task.json");
  const report = join(taskFolder, "worldmap-pr-review.json");
  await writeFile(plan, JSON.stringify(task));
  await writeFile(join(taskFolder, "worldmap-plan-limit.json"), JSON.stringify(phase));
  const server = await startServer(project, { PATH: directory + ":" + process.env.PATH,
    WORLDMAP_TEST_PULLS: state, WORLDMAP_TEST_WRITES: writes }, ["--tasks-dir", tasks]);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ baseURL: server.url, viewport: { width: 1034, height: 640 } });
  page.setDefaultTimeout(8000);
  await page.goto("/");
  await showTasks(page);
  await openTask(page, "사진 크기 검사");
  const taskDetail = page.getByRole("tablist", { name: "작업 상세" });
  const planTab = taskDetail.getByRole("tab", { name: "작업 계획" });
  const testTab = taskDetail.getByRole("tab", { name: "테스트 계획" });
  const prTab = taskDetail.getByRole("tab", { name: "PR 검토" });
  assert.equal(await planTab.getAttribute("aria-selected"), "true");
  assert.equal(await prTab.count(), 0);
  const planPanel = page.getByRole("tabpanel", { name: "작업 계획" });
  await planPanel.getByText(task.review.change, { exact: true }).waitFor();
  const layout = panel => panel.evaluate(element => {
    const frame = getComputedStyle(element);
    return { padding: frame.padding, background: frame.backgroundColor };
  });
  const workLayout = await layout(planPanel);
  assert.equal(await testTab.count(), 0);
  const phaseButton = page.getByRole("button", { name: task.phases[0].title, exact: true });
  await phaseButton.click();
  await testTab.click();
  await page.getByText("UP-01").waitFor();
  assert.deepEqual({
    approvalPanel: await page.getByRole("region", { name: "구현 준비" }).count(),
    approvalButton: await page.getByRole("button", { name: "구현 승인", exact: true }).count(),
    testLayout: await layout(page.getByRole("tabpanel", { name: "테스트 계획" })),
  }, { approvalPanel: 0, approvalButton: 0, testLayout: workLayout });
  assert.equal(await planPanel.count(), 0);
  tests[0].steps = "10MB 사진을 선택하고 전송을 다시 누릅니다.";
  await atomicSave(plan, JSON.stringify(task));
  await page.getByText(tests[0].steps).waitFor();
  assert.equal(await testTab.getAttribute("aria-selected"), "true");
  const getPreparation = () => page.request.get("/api/task-preparation?task=photo&id=photo-size").then(response => response.json());
  const preparation = await getPreparation();
  assert.equal(preparation.status, "review");
  assert.match(preparation.planVersion, /^[a-f0-9]{64}$/);
  await assert.rejects(access(join(taskFolder, "code/app")), { code: "ENOENT" });

  const basis = { repository: "team/fixture", head: base, base, baseRef: "main" };
  const waiting = { ...basis, number: 12, status: "review", reason: "사진이 만료되면 일반 전송 실패로 표시됩니다.", nextAction: "새 사진 선택을 안내할지 결정해 주세요.",
    source: { path: callerPath, line: callerLine } };
  const hold = { ...basis, number: 13, status: "hold", reason: "실기기 검증 결과가 없습니다.", nextAction: "검사를 실행해 주세요.",
    log: "https://github.com/team/fixture/actions/runs/45/job/67" };
  const save = (reviews, schemaVersion = 2) =>
    atomicSave(report, JSON.stringify({ schemaVersion, planVersion: preparation.planVersion, reviews }));
  await save([waiting, hold]);
  await openTask(page, task.title);
  await prTab.click();
  const panel = page.getByRole("tabpanel", { name: "PR 검토" });
  await panel.getByText(waiting.reason).waitFor();
  await panel.getByText(hold.reason).waitFor();

  if (!await phaseButton.isVisible()) await openTask(page, task.title);
  await phaseButton.click();
  await planPanel.getByRole("heading", { name: task.phases[0].title, exact: true }).waitFor();
  await planPanel.getByText(phase.changes[0].reason, { exact: true }).waitFor();
  assert.equal(await prTab.count(), 0);
  await testTab.click();
  await page.getByRole("tabpanel", { name: "테스트 계획", exact: true }).getByText(tests[0].steps).waitFor();
  assert.equal(await prTab.count(), 0);
  await testTab.press("ArrowRight");
  assert.equal(await planTab.getAttribute("aria-selected"), "true");
  const savedPhase = JSON.parse(await readFile(join(taskFolder, task.phases[0].file), "utf8"));
  assert.deepEqual(savedPhase.changes[0].pullRequests, phase.changes[0].pullRequests);

  await openTask(page, task.title);
  await prTab.click();
  await panel.getByText(hold.reason).waitFor();
  assert.ok(await panel.locator("article").evaluateAll(cards =>
    cards.length === 2 && cards.every(card => card.getBoundingClientRect().width >= 510 && card.getBoundingClientRect().bottom <= innerHeight)));
  await panel.getByRole("article", { name: "공용 전송 동작 조정" }).getByText("fixture #12").waitFor();
  const waitingCard = panel.getByRole("article", { name: "공용 전송 동작 조정" });
  const holdCard = panel.getByRole("article", { name: "전송 검사 결과 확인" });
  assert.deepEqual(await waitingCard.locator("dt").allTextContents(), ["문제", "논의할 점"]);
  assert.deepEqual(await holdCard.locator("dt").allTextContents(), ["문제", "다음 조치"]);
  assert.deepEqual(await waitingCard.locator("dd").allTextContents(), [waiting.reason, waiting.nextAction]);
  assert.equal(await waitingCard.getByText("리뷰 필요", { exact: true }).isVisible(), true);
  const highlighted = panel.locator("article[data-highlighted]");
  const holdHighlight = holdCard.getByRole("button", { name: "fixture #13 강조" });
  const logLink = holdCard.getByRole("link", { name: "검사 로그 보기" });
  await logLink.click({ trial: true, timeout: 2_000 });
  await page.setViewportSize({ width: 360, height: 800 });
  await page.waitForFunction(() => {
    const bounds = selector => document.querySelector(selector).getBoundingClientRect();
    return bounds(".map").right <= innerWidth &&
      [...document.querySelectorAll(".task-tab-entry")].every(card => card.getBoundingClientRect().right <= innerWidth);
  }, undefined, { timeout: 2_000 });
  await logLink.click({ trial: true, timeout: 2_000 });
  await page.setViewportSize({ width: 1034, height: 640 });
  await waitingCard.getByRole("heading").click();
  assert.equal(await highlighted.getByRole("heading").textContent(), "공용 전송 동작 조정");
  await holdHighlight.press("Space");
  assert.equal(await highlighted.getByRole("heading").textContent(), "전송 검사 결과 확인");
  assert.equal(await holdHighlight.getAttribute("aria-pressed"), "true");
  await holdCard.getByRole("heading").click();
  assert.equal(await highlighted.count(), 0);
  assert.equal(await holdHighlight.getAttribute("aria-pressed"), "false");
  assert.equal(await prTab.getAttribute("aria-selected"), "true");
  const phasePath = join(taskFolder, "worldmap-plan-limit.json");
  await atomicSave(phasePath, JSON.stringify({ ...phase, summary: "첫 PR에서 정한 내용을 세부 계획에 반영합니다." }));
  await waitingCard.getByText("검증 보류", { exact: true }).waitFor();
  assert.deepEqual(await waitingCard.locator("dt").allTextContents(), ["문제", "논의할 점", "다음 조치"]);
  assert.equal(await waitingCard.getByText(waiting.nextAction).isVisible(), true);
  assert.equal(await prTab.getAttribute("aria-selected"), "true");
  await atomicSave(phasePath, JSON.stringify(phase));
  await waitingCard.getByText("리뷰 필요", { exact: true }).waitFor();
  const holdFiles = holdCard.getByRole("link", { name: "fixture #13" });
  assert.equal(await holdFiles.getAttribute("href"), "https://github.com/team/fixture/pull/13/files");
  assert.equal(await holdCard.getByRole("link", { name: "GitHub에서 리뷰" }).count(), 0);
  assert.deepEqual(await page.locator("#task-list .task-row-status").allTextContents(), ["검증 보류"]);
  const files = panel.getByRole("link", { name: "GitHub에서 리뷰" }).first();
  assert.equal(await files.getAttribute("href"), "https://github.com/team/fixture/pull/12/files");
  assert.equal(await files.getAttribute("target"), "_blank");
  assert.equal(await files.getAttribute("aria-describedby"), "task-pr-review-0-files");
  await panel.getByText("PR 변경 파일, 새 탭").first().waitFor();
  const log = panel.getByRole("link", { name: "검사 로그 보기" });
  assert.equal(await log.getAttribute("href"), hold.log);
  assert.equal(await log.getAttribute("target"), "_blank");
  await panel.getByText("GitHub Actions 실행 상세, 새 탭").waitFor();
  const sourceButton = panel.getByRole("button", { name: "관련 코드 보기" });
  await panel.getByText("World Map 코드 지도와 원문").waitFor();
  await sourceButton.click();
  await page.locator(".node-source-review-line").waitFor();
  assert.equal(await page.locator(".node-source-review-line").textContent(), String(callerLine));
  await openTask(page, "사진 크기 검사");
  await prTab.click();
  await save([{ ...waiting, reason: "다음 검토에서 확인할 동작이 바뀌었습니다." }]);
  await panel.getByText("다음 검토에서 확인할 동작이 바뀌었습니다.").waitFor();
  assert.deepEqual(await page.locator("#task-list .task-row-status").allTextContents(), ["리뷰 필요"]);
  await save([{ ...basis, number: 12, status: "pass", commonPolicy: "7".repeat(64), risk: "low", planMatched: true,
    verification: { head: base, author: "작성자", reviewer: "비작성자", evidence: "실행 기록",
      checks: [{ name: "필수 검사", result: "pass", evidence: "검사 원문" }] } }], 1);
  await panel.getByText("현재 계획의 승인 기록을 확인하지 못했습니다.").waitFor();
  const reviewRoute = "/api/task-pr-review?task=photo&id=photo-size&pullRepository=team%2Ffixture&pull=12";
  const readReview = () => page.request.get(reviewRoute).then(async response => {
    assert.equal(response.status(), 200);
    return response.json();
  });
  assert.equal((await readReview()).approved, false);
  const approval = await page.request.post("/api/task-preparation?task=photo&id=photo-size", {
    headers: { Origin: server.url }, data: { planVersion: preparation.planVersion },
  });
  assert.equal(approval.status(), 202);
  await prTab.waitFor({ state: "hidden" });
  assert.deepEqual(await readReview(), {
    review: { ...basis, number: 12, status: "pass" }, planVersion: preparation.planVersion, approved: true,
  });
  assert.equal(await planTab.getAttribute("aria-selected"), "true");
  assert.equal(await page.locator("#task-list .task-row-status").count(), 0);
  await atomicSave(state, JSON.stringify({ ...remote, headRefOid: "f".repeat(40) }));
  await save([{ ...basis, number: 12, status: "pass" }]);
  await prTab.waitFor();
  await prTab.click();
  await panel.getByText("계획이나 PR의 최신 기준이 바뀌어 다시 검증해야 합니다.").waitFor();
  assert.deepEqual(await page.locator("#task-list .task-row-status").allTextContents(), ["검증 보류"]);
  assert.equal((await page.request.get(reviewRoute)).status(), 409);
  const address = new URL(page.url());
  assert.equal(address.origin + address.pathname, server.url + "/");
  assert.match(address.hash, /^#wmView=[a-f0-9-]{36}$/);
  await assert.rejects(access(writes), { code: "ENOENT" });
});

test("PR 조회 중 계획과 승인이 바뀌면 이전 판정을 게시용으로 반환하지 않는다", { timeout: 20_000 }, async t => {
  const { root, project, repository, after } = await makeFixture(t);
  const git = (...args) => execFileSync("git", ["-C", repository, ...args], { env: gitEnvironment, encoding: "utf8" }).trim();
  git("add", ".");
  git("-c", "user.name=World Map Test", "-c", "user.email=worldmap@example.invalid", "commit", "--quiet", "--no-gpg-sign", "-m", "검증 기준");
  const head = git("rev-parse", "HEAD");
  const directory = join(root, "fixture-tools");
  const taskFolder = join(root, "tasks", "photo");
  await mkdir(directory);
  await mkdir(taskFolder, { recursive: true });
  await mkdir(join(project, ".worldmap"));
  const { task, phase } = photoPlan();
  const ref = { repository: "team/fixture", number: 12 };
  task.implementation = [{ workspace: "app", baseCommit: head }];
  phase.changes[0].pullRequests = [ref];
  const phaseFile = join(taskFolder, "worldmap-plan-limit.json");
  await writeFile(join(taskFolder, "worldmap-task.json"), JSON.stringify(task));
  await writeFile(phaseFile, JSON.stringify(phase));
  await writeFile(join(project, ".worldmap", "repository.json"), JSON.stringify({ id: "검증용 앱", path: repository }));

  const arm = join(directory, "arm");
  const paused = join(directory, "paused");
  const release = join(directory, "release");
  const remote = { number: ref.number, url: "https://github.com/team/fixture/pull/12", state: "OPEN",
    isDraft: false, headRefOid: head, baseRefName: "main", baseRefOid: head,
    baseRef: { name: "main", target: { oid: head } } };
  await writeFile(join(directory, "gh"), `#!/usr/bin/env node
const fs = require("node:fs/promises");
const delay = require("node:timers/promises").setTimeout;
(async () => {
  if (process.cwd() === ${JSON.stringify(project)}) {
    const paused = await fs.rename(${JSON.stringify(arm)}, ${JSON.stringify(paused)}).then(() => true, error => {
      if (error.code !== "ENOENT") throw error;
      return false;
    });
    if (paused) {
      for (let i = 0; i < 250; i++) {
        if (await fs.access(${JSON.stringify(release)}).then(() => true, () => false)) break;
        await delay(20);
      }
      await fs.access(${JSON.stringify(release)});
    }
  }
  console.log(${JSON.stringify(JSON.stringify({ data: { repository: { pullRequest: remote } } }))});
})().catch(error => { console.error(error.message); process.exitCode = 1; });
`, { mode: 0o755 });
  const server = await startServer(project, { PATH: directory + ":" + process.env.PATH },
    ["--tasks-dir", join(root, "tasks")]);
  after.push(() => server.stop());
  const request = (path, options) => fetch(server.url + path, { ...options, signal: AbortSignal.timeout(8_000) });
  const preparation = "/api/task-preparation?task=photo&id=photo-size";
  const review = "/api/task-pr-review?task=photo&id=photo-size&pullRepository=team%2Ffixture&pull=12";
  const currentPlan = async () => {
    const response = await request(preparation);
    assert.equal(response.status, 200);
    return response.json();
  };
  async function approve(planVersion) {
    const response = await request(preparation, { method: "POST", headers: { Origin: server.url, "Content-Type": "application/json" },
      body: JSON.stringify({ planVersion }) });
    assert.equal(response.status, 202);
    const deadline = performance.now() + 4_000;
    while (performance.now() < deadline) {
      const current = await currentPlan();
      if (current.status === "ready") return assert.equal(current.planVersion, planVersion);
      assert.notEqual(current.status, "failed", current.error);
      await wait(40);
    }
    assert.fail("계획 승인 기록이 준비되지 않았습니다.");
  }
  const report = join(taskFolder, "worldmap-pr-review.json");
  const pass = { ...ref, status: "pass", head, base: head, baseRef: "main" };
  const publishable = planVersion => atomicSave(report, JSON.stringify({ schemaVersion: 2, planVersion, reviews: [pass] }));
  const versionA = (await currentPlan()).planVersion;
  await approve(versionA);
  await publishable(versionA);
  assert.equal((await request(review)).status, 200);
  await writeFile(arm, "");
  const pending = request(review);
  try {
    const deadline = performance.now() + 3_000;
    while (performance.now() < deadline && await access(paused).then(() => false, () => true)) await wait(25);
    await access(paused);
    phase.changes[0].reason = "새 계획에서 확인할 동작을 갱신합니다.";
    await atomicSave(phaseFile, JSON.stringify(phase));
    const versionB = (await currentPlan()).planVersion;
    assert.notEqual(versionB, versionA);
    await approve(versionB);
    await writeFile(release, "");
    const stale = await pending;
    const body = await stale.json();
    assert.equal(stale.status, 409, JSON.stringify(body));
    assert.match(body.error, /최신 작업 계획과 연결된 PR의 판정/);
    await publishable(versionB);
    const fresh = await request(review);
    assert.equal(fresh.status, 200);
    const result = await fresh.json();
    assert.equal(result.planVersion, versionB);
    assert.equal(result.approved, true);
  } finally {
    await writeFile(release, "");
    await pending.catch(() => undefined);
  }
});
