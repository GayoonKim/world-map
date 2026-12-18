import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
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
import { extractHttpFacts } from "../dist/http.js";
import { parsePhasePlan, parseTaskPlan, phaseOrder } from "../dist/plan.js";
import { issueCriteria } from "../dist/pr-review.js";
import { analyzeSwift, collectSwiftFacts, resolveSwiftGraph } from "../dist/swift.js";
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
    PATH: fixtureBin + ":" + process.env.PATH, WORLDMAP_CHAT_FIXTURE_ROOT: root,
  }, ["--tasks-dir", tasks]);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8_000);
  await page.addInitScript(() => {
    window.testTools = new Map();
    Object.defineProperty(document, "modelContext", { value: { registerTool(tool) { window.testTools.set(tool.name, tool); } } });
  });
  const call = (name, input = {}) => page.evaluate(([name, input]) => window.testTools.get(name).execute(input), [name, input]);
  const decoded = response => JSON.parse(response.content[0].text);
  await page.goto(server.url);
  await showTasks(page);
  await page.getByText("진행 중 작업이 없습니다.").waitFor();
  assert.equal(await page.locator("#chat-toggle").isEnabled(), false);
  assert.equal(await page.locator("#chat-toggle").isVisible(), false);
  assert.equal(await page.locator("#chat").isVisible(), false);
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

function testReview(change) {
  return { change, approach: { technology: "Swift", method: "기존 검사 함수를 호출합니다.", reason: "기존 로직을 재사용합니다." },
    examples: ["사진을 고르면 용량을 확인합니다."], acceptance: ["한도를 넘으면 업로드를 시작하지 않습니다."] };
}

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
    new MessageEvent("chat", { data: JSON.stringify({ taskId: null, taskKey: null, phaseId: null }) }),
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
    schemaVersion: 2, id: "photo-permissions", title: "권한 검사 작업", workspaces: [],
    review: testReview("권한을 확인합니다."),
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
  await openTask(page, "권한 검사 작업");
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

test("Chrome에서 성공한 홈 질문의 흐름 JSON만 한 번 전달한다", { timeout: 45_000 }, async t => {
  const { root, project, repository, after } = await makeFixture(t);
  await mkdir(join(project, ".worldmap"));
  await writeFile(join(project, ".worldmap", "repository.json"), JSON.stringify({ id: "repo", path: repository }));
  const { environment, protocol } = await setupCodexFixture(root, after);
  const server = await startServer(project, environment, ["--codex-chat"]);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const context = await browser.newContext({ baseURL: server.url, viewport: { width: 1280, height: 850 } });
  await context.addInitScript(() => {
    window.flowDeliveries = [];
    window.flowGraphs = [];
    const dispatch = EventTarget.prototype.dispatchEvent;
    EventTarget.prototype.dispatchEvent = function (event) {
      if (event.type === "chat-flow-result") window.flowDeliveries.push(event.detail);
      if (event.type === "chat-flow-graph") window.flowGraphs.push(event.detail);
      return dispatch.call(this, event);
    };
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  const map = page.waitForResponse(async response => {
    if (!response.url().endsWith("/api/group") || !response.ok()) return false;
    const group = await response.json();
    return group.repositories.some(entry => entry.publication);
  });
  await page.goto(server.url);
  const group = await (await map).json();
  const observer = await context.newPage();
  await observer.goto(server.url);
  const endpoint = await chatEndpoint(server, page);
  const publications = Object.fromEntries(group.repositories.flatMap(entry =>
    entry.publication ? [[entry.repository.id, entry.publication]] : []));
  assert.equal(Object.keys(publications).length, 1);
  const deliveries = tab => tab.evaluate(() => window.flowDeliveries);
  const input = page.locator("#chat-input");
  const message = page.locator("#chat-messages");
  const waitForRecord = async (method, scenario) => {
    const deadline = Date.now() + 7_000;
    while (!(await protocol()).some(entry => entry.method === method && entry.scenario === scenario)) {
      assert.ok(Date.now() < deadline, scenario + "의 " + method + " 신호");
      await wait(25);
    }
  };
  const send = async scenario => {
    const text = "흐름 결과 검증 " + scenario;
    const accepted = page.waitForResponse(response => response.request().method() === "POST" &&
      response.request().postDataJSON()?.text === text);
    await input.fill(text);
    await input.press("Enter");
    const response = await accepted;
    assert.ok(response.ok(), await response.text());
    const { flowRequest } = response.request().postDataJSON();
    assert.match(flowRequest, /^[\da-f-]{36}$/);
    return flowRequest;
  };
  async function readFlow(id) {
    return page.request.get(endpoint.base + "/api/chat?" + new URLSearchParams({ flow: id }), {
      headers: { Origin: endpoint.origin },
    });
  }
  const waitForDeliveries = n => page.waitForFunction(count => window.flowDeliveries.length === count, n);
  for (const [index, scenario] of ["result-first", "completion-first"].entries()) {
    const id = await send(scenario);
    await waitForRecord("flow-half", scenario);
    await message.getByText("사진 첨부 요청을 확인했습니다.", { exact: true }).last().waitFor();
    assert.equal((await readFlow(id)).status(), 202);
    assert.equal((await deliveries(page)).length, index);
    assert.doesNotMatch(await message.innerText(), /worldmap-flow|\[\[worldmap-f|"repository"/);
    const acknowledged = page.waitForResponse(response => response.request().method() === "POST" &&
      new URL(response.url()).searchParams.get("flow") === id && response.ok());
    await writeFile(join(root, "release-" + scenario), "");
    await acknowledged;
    await waitForDeliveries(index + 1);
    await waitForRecord("flow-released", scenario);
    assert.equal((await readFlow(id)).status(), 404);
    const from = { repository: "repo", path: callerPath, symbol: "prepare(bytes:)", line: 4 };
    const to = { repository: "repo", path: targetPath, symbol: "acceptsFile(bytes:)", line: 4 };
    assert.deepEqual((await deliveries(page)).at(-1), {
      result: { requestId: id, title: "사진 첨부 흐름", start: from, segments: [{ kind: "call", from, to }] },
      publications,
    });
    const graphs = await page.evaluate(() => window.flowGraphs);
    assert.equal(graphs.length, index + 1);
    const flow = graphs.at(-1);
    assert.equal(flow.requestId, id);
    assert.deepEqual(flow.nodes.map(item => [item.repository, item.publication, item.node.path]),
      [["repo", publications.repo, callerPath], ["repo", publications.repo, targetPath]]);
    assert.deepEqual(flow.connections, [{
      kind: "call", from: { repository: "repo", node: flow.nodes[0].node.id },
      to: { repository: "repo", node: flow.nodes[1].node.id },
    }]);
    assert.deepEqual(flow.boundaries, []);
    await page.locator("#map-flow-caption").getByRole("heading", { name: "사진 첨부 흐름", exact: true }).waitFor();
    assert.deepEqual((await page.locator("#map-nodes .map-point").allTextContents()).sort(),
      [callerDeclaration, policyDeclaration].sort());
    if (index) await page.getByRole("button", { name: "코드 창 닫기" }).click();
    await page.locator("#map-nodes").getByRole("button", { name: policyDeclaration, exact: true }).click();
    await page.waitForFunction(() => document.getElementById("node-source-code").textContent.includes("static func acceptsFile"));
    assert.match(await page.locator("#node-source-location").innerText(), /PhotoSizePolicy\.swift:4/);
    assert.equal((await deliveries(observer)).length, 0);
    assert.doesNotMatch(await message.innerText(), /worldmap-flow|"repository"/);
    await page.locator("#chat-working").waitFor({ state: "hidden" });
  }

  for (const scenario of ["cancelled", "invalid", "foreign"]) {
    const id = await send(scenario);
    await page.locator("#chat-working").waitFor({ state: "hidden" });
    assert.notEqual((await readFlow(id)).status(), 200);
    assert.equal((await deliveries(page)).length, 2);
  }
  const old = await send("superseded");
  await waitForRecord("flow-half", "superseded");
  await page.locator("#chat-working").waitFor({ state: "hidden" });
  const explanation = await send("explanation");
  await page.locator("#chat-working").waitFor({ state: "hidden" });
  await writeFile(join(root, "release-superseded"), "");
  await waitForRecord("flow-released", "superseded");
  assert.equal((await readFlow(old)).status(), 200);
  assert.notEqual((await readFlow(explanation)).status(), 200);
  assert.equal((await deliveries(page)).length, 2);
  assert.equal((await deliveries(observer)).length, 0);
  assert.equal(await page.evaluate(() => window.flowGraphs.length), 2);
  assert.equal(await page.locator("#world-map").getAttribute("data-flow"), "");
  assert.equal(await page.locator("#node-source").isVisible(), true);
  assert.equal(await observer.evaluate(() => window.flowGraphs.length), 0);

  await page.reload();
  await message.getByText("사진 첨부 요청을 확인했습니다.", { exact: true }).first().waitFor();
  assert.doesNotMatch(await message.innerText(), /worldmap-flow|"repository"/);
  assert.deepEqual(await deliveries(page), []);
  assert.equal(await page.locator("#map-flow-caption").isVisible(), false);
  const calls = (await protocol()).filter(entry => entry.method === "turn/start");
  assert.equal(calls.length, 7, "각 질문은 기존 Codex 실행을 한 번만 시작합니다.");
  assert.equal(new Set((await protocol()).filter(entry => entry.method === "flow-start").map(entry => entry.requestId)).size, 7);
  t.diagnostic(`Chrome ${browser.version()}에서 완료와 JSON의 두 순서, 취소, 손상과 다른 요청, 늦게 도착한 이전 질문, 일반 답변을 확인했습니다.`);
});

test("Chrome에서 질문별 앱과 서버 흐름, 실패와 재전송, 원문 및 전체 지도 복귀를 확인한다",
  { timeout: 45_000 }, async t => {
    const { root, project, after } = await makeWorkspace(t);
    const client = join(root, "photo-client"), backend = join(root, "photo-backend");
    const other = join(root, "other-code");
    const config = join(project, ".worldmap");
    const tasks = join(root, "tasks");
    const taskFolder = join(tasks, "photo");
    await Promise.all([config, taskFolder, join(client, "src"), join(backend, "src"), other]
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
      writeFile(backendFile, backendSource),
      writeFile(join(other, "Other.swift"), "struct Other { func run() {} }\n"),
      writeFile(join(config, "repository.json"), JSON.stringify({ repositories: [
        { id: "photo-client", path: client }, { id: "photo-backend", path: backend },
        { id: "other-code", path: other },
      ] })),
      writeFile(join(config, "tasks-folder.json"), JSON.stringify({ path: tasks })),
      writeFile(join(taskFolder, "worldmap-task.json"), JSON.stringify(task)),
      writeFile(join(taskFolder, "worldmap-plan-limit.json"), JSON.stringify(phase)),
    ]);
    const { environment, protocol } = await setupCodexFixture(root, after);
    const server = await startServer(project, environment, ["--codex-chat"]);
    after.push(() => server.stop());
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    after.unshift(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1280, height: 850 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(8_000);
    const map = page.waitForResponse(async response => response.url().endsWith("/api/group") && response.ok() &&
      (await response.json()).repositories.filter(entry => entry.publication).length === 3);
    await page.goto(server.url);
    await map;
    const endpoint = await chatEndpoint(server, page);
    const input = page.locator("#chat-input");
    const working = page.locator("#chat-working");
    const caption = page.locator("#map-flow-caption");
    const points = page.locator("#map-nodes .map-point");
    const relations = page.locator("#map-relations li");
    const source = page.locator("#node-source");
    const title = name => caption.getByRole("heading", { name, exact: true });
    async function send(scenario) {
      const text = "흐름 결과 검증 " + scenario;
      const reply = page.waitForResponse(response => response.request().method() === "POST" &&
        response.request().postDataJSON()?.text === text);
      await input.fill(text);
      await input.press("Enter");
      const response = await reply;
      assert.ok(response.ok(), await response.text());
      return response.request().postDataJSON().flowRequest;
    }
    const labels = async () => (await points.allTextContents()).sort();
    const expectSource = async (name, path, text) => {
      await page.locator("#map-nodes").getByRole("button", { name, exact: true }).click();
      await page.waitForFunction(snippet => document.getElementById("node-source-code").textContent.includes(snippet), text);
      assert.match(await page.locator("#node-source-location").innerText(), path);
    };
    await send("http-summary");
    await title("사진 전송 요약").waitFor();
    assert.deepEqual(await labels(), ["사진 전송", "실패", "재전송", "접수 성공"]);
    assert.equal(await relations.filter({ hasText: /202|POST \/images|attachPhoto/ }).count(), 0);
    const failureDescription = "photo-client / 사진 전송 → photo-client / 실패 (일시 실패, 입력 오류)";
    const failureRelations = () => relations.filter({ hasText: "일시 실패" }).allTextContents();
    assert.deepEqual(await failureRelations(), [failureDescription]);
    const accessibility = await page.getByRole("list", { name: "지도 연결" }).ariaSnapshot();
    assert.equal(accessibility.split("일시 실패").length, 2);
    assert.equal(accessibility.split("입력 오류").length, 2);
    await expectSource("접수 성공", /photo-backend \/ src\/routes\.ts:3/, "res.sendStatus(202)");
    await send("http-summary-retry");
    const emphasized = page.locator('#map-relations li[data-flow-focus="true"]');
    await emphasized.filter({ hasText: "기존 전송 재사용" }).waitFor({ state: "attached" });
    assert.deepEqual(await labels(), ["사진 전송", "실패", "재전송", "접수 성공"]);
    assert.deepEqual(await emphasized.allTextContents(), ["photo-client / 재전송 → photo-client / 사진 전송 (기존 전송 재사용)"]);
    assert.deepEqual(await failureRelations(), [failureDescription]);
    assert.equal(await source.isVisible(), true);
    assert.equal(await page.locator('#map-nodes [aria-pressed="true"]').innerText(), "접수 성공");
    async function applyFollowUp(scenario) {
      const request = send(scenario);
      await page.waitForResponse(async response => response.ok() && response.request().method() === "POST" &&
        new URL(response.url()).searchParams.get("flow") === await request);
    }
    const boundary = page.locator("#map-flow-boundary");
    await applyFollowUp("http-summary-retry-warning");
    await boundary.waitFor();
    await applyFollowUp("http-summary-retry");
    const warningCleared = await boundary.isHidden();
    await rename(join(other, "Other.swift"), join(other, "Checkpoint.swift"));
    await page.locator('#directory-list button[title="Checkpoint.swift"]').waitFor({ state: "attached" });
    assert.deepEqual({ warningCleared, focusedRelations: await emphasized.allTextContents() }, {
      warningCleared: true,
      focusedRelations: ["photo-client / 재전송 → photo-client / 사진 전송 (기존 전송 재사용)"],
    });
    assert.deepEqual(await labels(), ["사진 전송", "실패", "재전송", "접수 성공"]);
    assert.equal(await source.isVisible(), true);
    await page.getByRole("button", { name: "코드 창 닫기" }).click();
    await send("http-full");
    await title("사진 전송과 재전송").waitFor();
    assert.deepEqual(await labels(), ["attachPhoto", "handleFailure", "receivePhoto", "retryPhoto", "sendPhoto"]);
    assert.deepEqual(await relations.allTextContents(), [
      "photo-client / attachPhoto → photo-client / sendPhoto",
      "photo-client / sendPhoto → photo-backend / receivePhoto (POST /images)",
      "photo-backend / receivePhoto → photo-client / sendPhoto (202 Accepted)",
      "photo-client / sendPhoto → photo-client / handleFailure (전송 실패)",
      "photo-client / handleFailure → photo-client / retryPhoto (재전송)",
      "photo-client / retryPhoto → photo-client / sendPhoto (기존 전송 재사용)",
    ]);
    await expectSource("sendPhoto", /photo-client \/ src\/photo\.ts:4/, 'fetch("/images"');
    await page.getByRole("button", { name: "코드 창 닫기" }).press("Escape");
    await expectSource("receivePhoto", /photo-backend \/ src\/routes\.ts:3/, "res.sendStatus(202)");
    await working.waitFor({ state: "hidden" });
    await send("explanation");
    await working.waitFor({ state: "hidden" });
    assert.equal(await title("사진 전송과 재전송").isVisible(), true);
    assert.equal(await source.isVisible(), true);
    await showTasks(page);
    await openTask(page, task.title);
    await caption.waitFor({ state: "hidden" });
    await page.locator("#show-base-map").click();
    await title("사진 전송과 재전송").waitFor();
    await page.locator("#chat-messages").getByText("사진 첨부 요청을 확인했습니다.", { exact: true }).last().waitFor();
    const selected = page.locator('#map-nodes [aria-pressed="true"]');
    assert.equal(await selected.innerText(), "receivePhoto");
    assert.equal(await source.isVisible(), false);

    await send("http-success");
    await title("사진 전송 성공").waitFor();
    await working.waitFor({ state: "hidden" });
    assert.deepEqual(await labels(), ["attachPhoto", "receivePhoto", "sendPhoto"]);
    const late = await send("http-delayed");
    const flowUrl = endpoint.base + "/api/chat?" + new URLSearchParams({ flow: late });
    assert.equal((await page.request.get(flowUrl, { headers: { Origin: endpoint.origin } })).status(), 202);
    const acknowledged = page.waitForResponse(response =>
      response.url() === flowUrl && response.request().method() === "POST" && response.ok());
    await page.getByRole("button", { name: "전체 지도 보기" }).click();
    await caption.waitFor({ state: "hidden" });
    assert.deepEqual(await labels(), ["Checkpoint.swift", "photo.ts", "routes.ts"]);
    await writeFile(join(root, "release-http-delayed"), "");
    await acknowledged;
    assert.equal((await page.request.get(flowUrl, { headers: { Origin: endpoint.origin } })).status(), 404);
    assert.equal(await caption.isVisible(), false);
    await working.waitFor({ state: "hidden" });
    await send("http-full");
    await title("사진 전송과 재전송").waitFor();
    await expectSource("receivePhoto", /photo-backend \/ src\/routes\.ts:3/, "res.sendStatus(202)");
    await writeFile(backendFile, backendSource.replaceAll("receivePhoto", "receiveNew"));
    await page.locator("#map-flow-boundary").waitFor();
    assert.equal(await source.isVisible(), false);
    assert.deepEqual(await labels(), ["attachPhoto", "handleFailure", "retryPhoto", "sendPhoto"]);
    await page.reload();
    await page.locator("#map-nodes").getByRole("button", { name: "routes.ts" }).waitFor();
    assert.equal(await caption.isVisible(), false);
    assert.equal((await protocol()).filter(entry => entry.method === "turn/start").length, 9);
    t.diagnostic(`Chrome ${browser.version()}에서 앱 및 서버 원문, 실패와 재전송, 작업 화면 왕복, 늦은 결과 정리, 지도 공개본 변경을 확인했습니다.`);
  });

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
    const { environment, protocol } = await setupCodexFixture(root, after);
    const server = await startServer(project, environment, ["--codex-chat"]);
    after.push(() => server.stop());
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    after.unshift(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1280, height: 850 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(8_000);
    const published = page.waitForResponse(async response => response.url().endsWith("/api/group") && response.ok() &&
      (await response.json()).repositories.filter(entry => entry.publication).length === repositories.length);
    await page.goto(server.url);
    const group = await (await published).json();
    assert.deepEqual(group.connections, [{ from: app.id, to: backend.id, method: "POST", path: "/images", ambiguous: false }]);
    await chatEndpoint(server, page);
    await page.locator("#chat-input").fill("흐름 결과 검증 swift-http");
    await page.locator("#chat-input").press("Enter");
    await page.getByRole("heading", { name: "Swift 사진 첨부와 전송" }).waitFor();
    const relations = page.locator("#map-relations li");
    assert.deepEqual(await relations.allTextContents(), [
      "photo-swift / attachPhoto(_:) → photo-swift / sendPhoto(_:)",
      "photo-swift / sendPhoto(_:) → photo-backend / receivePhoto (POST /images)",
      "photo-backend / receivePhoto → photo-swift / sendPhoto(_:) (202 Accepted)",
    ]);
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
    await writeFile(alternateFile, route);
    await page.locator("#map-flow-boundary").waitFor();
    assert.deepEqual(await relations.allTextContents(), [
      "photo-swift / attachPhoto(_:) → photo-swift / sendPhoto(_:)",
    ]);
    assert.equal(await markers.getByRole("button", { name: "receivePhoto", exact: true }).count(), 0);
    await page.getByRole("button", { name: "전체 지도 보기" }).click();
    await page.locator("#map-flow-caption").waitFor({ state: "hidden" });
    assert.equal((await protocol()).filter(entry => entry.method === "turn/start").length, 1);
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
  const review = page.getByRole("tabpanel", { name: "작업 계획", exact: true });
  let holdReview = true;
  await page.route("**/api/task?*", async route => {
    if (holdReview) await route.abort();
    else await route.continue();
  });
  await openTask(page, "검색 입력 개선");
  await page.getByRole("heading", { name: "검색 입력 개선", level: 1 }).waitFor();
  await page.locator("#chat-main-thread").waitFor();
  await send("검토 전 구현 승인 확인");
  await page.getByText("가운데에서 최신 계획을 검토해 주세요.", { exact: true }).waitFor();
  const path = join(tasks, "search", "worldmap-task.json");
  holdReview = false;
  await atomicSave(path, await readFile(path, "utf8"));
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
  const narrowBy = await page.locator(".map").evaluate(panel => panel.clientWidth - 640);
  await resizeChat(-narrowBy);
  await tables.nth(2).waitFor();
  assert.deepEqual(await headers(), [
    ["검토 기준", "대기 작업을 Task로 관리", "Combine debounce 채택안"],
    ["검토 기준", "타이머 재설정", "일정 간격으로 제한"],
    ["검토 기준", "검색 버튼으로 실행"],
  ]);
  assert.equal(await alternatives.getByText("채택안", { exact: true }).count(), 1);
  assert.ok(await tables.evaluateAll(items => items.every(table => table.scrollWidth <= table.clientWidth)));
  await resizeChat(narrowBy);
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
  await openTask(page, task.title);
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

test("대화 위치와 구현 요청 범위를 구분하고 같은 작업 공간에 순서대로 반영한다", { timeout: 55_000 }, async t => {
  const { root, project, repository, after } = await makeFixture(t);
  const git = (...args) => execFileSync("git", ["-C", repository, ...args], { env: gitEnvironment, encoding: "utf8" }).trimEnd();
  git("add", ".");
  git("-c", "user.name=World Map Test", "-c", "user.email=worldmap@example.invalid", "commit", "--quiet", "--no-gpg-sign", "-m", "범위 검증 기준");
  const { environment, protocol } = await setupCodexFixture(root, after);
  const tasks = join(root, "tasks");
  const folder = join(tasks, "photo");
  await mkdir(folder, { recursive: true });
  await mkdir(join(project, ".worldmap"));
  await writeFile(join(project, ".worldmap", "repository.json"), JSON.stringify({ id: "photo-repo", path: repository }));
  const { task, phase } = photoPlan();
  task.workspaces[0].repositoryId = "photo-repo";
  task.implementation = [{ workspace: task.workspaces[0].id, baseCommit: git("rev-parse", "HEAD") }];
  const result = { id: "result", title: "결과 안내", file: "worldmap-plan-result.json", dependsOn: [] };
  const resultPlan = { id: result.id, summary: "전송 결과를 표시합니다.", changes: [{ id: "notice", reason: "결과를 확인합니다." }] };
  task.phases.push(result);
  await writeFile(join(folder, "worldmap-task.json"), JSON.stringify(task));
  await writeFile(join(folder, task.phases[0].file), JSON.stringify(phase));
  const resultPath = join(folder, result.file);
  await writeFile(resultPath, JSON.stringify(resultPlan));

  const flags = ["--codex-chat", "--tasks-dir", tasks];
  let server = await startServer(project, environment, flags);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ baseURL: server.url, viewport: { width: 1280, height: 850 } });
  page.setDefaultTimeout(8_000);
  await page.goto(server.url);
  await showTasks(page);
  const parent = taskFolders(page, task.title).locator("summary");
  const first = page.getByRole("button", { name: task.phases[0].title, exact: true });
  const second = page.getByRole("button", { name: result.title, exact: true });
  const input = page.locator("#chat-input");
  const messages = page.locator("#chat-messages");
  const worktree = join(folder, task.workspaces[0].path);
  const phaseEndpoint = id => "/api/task-preparation?" + new URLSearchParams(id === undefined ?
    { task: "photo", id: task.id } : { task: "photo", id: task.id, phase: id });
  const view = async id => {
    const response = await page.request.get(phaseEndpoint(id));
    assert.equal(response.status(), 200);
    return response.json();
  };
  const send = async text => {
    await page.locator("#chat-main-thread").waitFor();
    const accepted = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/api/chat") &&
      response.request().method() === "POST" && response.request().postDataJSON()?.text === text);
    await input.fill(text);
    await input.press("Enter");
    const response = await accepted;
    assert.ok(response.ok(), await response.text());
    return response.request().postDataJSON().completion;
  };
  const released = async request => {
    const route = "/api/task-completion?" + new URLSearchParams({ task: "photo", id: task.id, request });
    const deadline = Date.now() + 5_000;
    while ((await page.request.get(route)).status() !== 404) {
      assert.ok(Date.now() < deadline, "대화 요청의 실행권이 해제됩니다.");
      await wait(25);
    }
  };
  const waitAnswer = async (text, request) => {
    await messages.getByText(text, { exact: true }).waitFor();
    await released(request);
  };

  const initial = await Promise.all([view(), view(phase.id), view(result.id)]);
  assert.equal(new Set(initial.map(item => item.planVersion)).size, 3);
  await parent.click();
  await first.click();
  const firstRequest = await send("범위 구현 검증 limit");
  await messages.getByText("첫 단계 실행 중", { exact: true }).waitFor();
  assert.equal(await readFile(join(worktree, "verified-limit"), "utf8"), phase.summary);
  await assert.rejects(access(join(worktree, "verified-result")), { code: "ENOENT" });
  assert.equal((await view(phase.id)).status, "ready");
  assert.equal((await view()).status, "review");

  const beforeRestart = await chatEndpoint(server, page);
  if (beforeRestart.base !== beforeRestart.origin) {
    await server.stop();
    server = await startServer(project, environment, flags);
    await page.goto(server.url);
    await showTasks(page);
    const afterRestart = await chatEndpoint(server, page);
    assert.equal(afterRestart.base, beforeRestart.base, "대화 서버는 지도 서버를 다시 시작해도 유지됩니다.");
    t.diagnostic("첫 구현이 실행 중인 대화 서버를 유지한 채 지도 서버만 재시작했습니다.");
  }
  await parent.click();
  const conflicting = await send("범위 구현 검증 전체");
  await waitAnswer("같은 작업 공간에서 구현 요청을 처리하고 있습니다. 먼저 시작한 실행이 끝난 뒤 다시 요청해 주세요.", conflicting);
  await assert.rejects(access(join(worktree, "verified-result")), { code: "ENOENT" });
  await writeFile(join(root, "release-implementation"), "");
  if (!await first.isVisible()) await parent.click();
  await first.click();
  await messages.getByText("첫 단계 구현 확인", { exact: true }).waitFor();
  await released(firstRequest);

  resultPlan.summary = "단계 대화에서 합의한 최신 결과 문구입니다.";
  await atomicSave(resultPath, JSON.stringify(resultPlan));
  const latest = await Promise.all([view(), view(phase.id), view(result.id)]);
  assert.notEqual(latest[0].planVersion, initial[0].planVersion);
  assert.equal(latest[1].planVersion, initial[1].planVersion);
  assert.notEqual(latest[2].planVersion, initial[2].planVersion);
  const wrongScope = await page.request.post(phaseEndpoint(), {
    headers: { Origin: server.url }, data: { planVersion: latest[1].planVersion },
  });
  assert.equal(wrongScope.status(), 409);
  const noRequest = await page.request.post(phaseEndpoint(phase.id), {
    headers: { Origin: server.url }, data: { planVersion: latest[1].planVersion },
  });
  assert.equal(noRequest.status(), 409);
  const beforeRefresh = await page.request.get("/api/tasks").then(response => response.json());
  await page.reload();
  await showTasks(page);
  await parent.click();
  await second.click();
  await page.getByText(resultPlan.summary, { exact: true }).waitFor();
  assert.ok(beforeRefresh.tasks.some(item => item.id === task.id));
  await parent.click();
  await waitAnswer("result 구현 확인", await send("범위 구현 검증 result"));
  assert.equal(await readFile(join(worktree, "verified-result"), "utf8"), resultPlan.summary);
  assert.equal(await readFile(join(worktree, "verified-limit"), "utf8"), phase.summary);
  assert.equal((await view()).status, "review");

  await parent.click();
  await second.click();
  await waitAnswer("전체 구현 확인", await send("범위 구현 검증 전체"));
  assert.equal((await view()).status, "ready");
  assert.deepEqual((await protocol()).filter(event => event.method === "implementation-prepared")
    .map(({ conversationPhase, executedPhase }) => [conversationPhase, executedPhase]),
    [[phase.id, phase.id], [undefined, result.id], [result.id, null]]);
  assert.equal(git("worktree", "list", "--porcelain").split("\n").filter(line => line.startsWith("worktree ")).length, 2);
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
      schemaVersion: 2, id: basename(path), title: titles[index], review: testReview(change),
      workspaces: [{ id: "swift", repositoryId: registration.id, path: "code/swift" }],
      phases: [{ id: "check", title: "크기 검사", file: "worldmap-plan-check.json" }],
    }));
  }
  const taskFolder = (tab, index) => taskFolders(tab, titles[index]);
  for (const tab of [page, other]) {
    await showTasks(tab);
    await openTask(tab, titles[0]);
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
  await openTask(page, titles[1]);
  await writeFile(join(root, "finish-task"), "");
  await other.locator("#base-map").waitFor();
  assert.equal(await other.locator("#task-completion-summary").isVisible(), false);
  assert.equal(await page.locator("#task-title").textContent(), titles[1]);
  await page.getByRole("button", { name: "전체 코드 지도", exact: true }).click();
  await summary.getByRole("heading", { name: "완료한 작업: " + titles[0] }).waitFor();
  await summary.getByText(change, { exact: true }).waitFor();
  await taskFolder(page, 0).waitFor({ state: "hidden" });
  await taskFolder(page, 1).waitFor();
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
  const source = page.getByRole("dialog", { name: "코드 원문" });
  await source.getByText("return bytes > 0 && bytes <= maximumBytes", { exact: false }).waitFor();
  assert.equal(await summary.isVisible(), true);
  await dismiss.click();
  assert.equal(await summary.locator("ul li").count(), 0);
  assert.equal(await source.isVisible(), true);
  await source.getByRole("button", { name: "코드 창 닫기" }).click();
  await showTasks(page);
  await openTask(page, titles[1]);
  await rename(join(remaining, "worldmap-task.json"), join(root, "manually-moved.json"));
  await page.locator("#base-map").waitFor();
  assert.equal(await summary.isVisible(), false);
  assert.equal(await summary.locator("h2").textContent(), "");
});

test("상위와 각 하위 계획의 본문, Codex 대화 및 초안을 선택한 범위에 맞게 복원한다", { timeout: 45_000 }, async t => {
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


  const { environment, protocol } = await setupCodexFixture(root, after);
  const flags = ["--codex-chat", "--tasks-dir", tasks];
  let server = await startServer(project, environment, flags);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const compact = await browser.newPage({ viewport: { width: 800, height: 850 } });
  await compact.goto(server.url);
  const navigationToggle = compact.getByRole("button", { name: "탐색", exact: true });
  const compactChatToggle = compact.getByRole("button", { name: "대화", exact: true });
  const compactPlan = compact.getByRole("tabpanel", { name: "작업 계획", exact: true });
  await navigationToggle.click();
  await showTasks(compact);
  const compactFolder = taskFolders(compact, task.title);
  await compactFolder.locator("summary").click();
  assert.equal(await compactChatToggle.getAttribute("aria-expanded"), "true");
  await compactChatToggle.click();
  await compactPlan.getByText(task.review.change, { exact: true }).waitFor();
  await navigationToggle.click();
  await compactFolder.getByRole("button", { name: task.phases[0].title, exact: true }).click();
  assert.equal(await compactChatToggle.getAttribute("aria-expanded"), "true");
  await compactChatToggle.click();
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
  const composer = page.getByRole("textbox", { name: "메시지", exact: true });
  const messages = page.locator("#chat-messages");
  const rooms = [
    { question: "상위 대화 검증", response: "상위 계획 문맥", draft: "상위 미전송 초안" },
    { question: "선택 단계 검증 limit", response: "검증한 단계 limit", draft: "첫 단계 미전송 초안" },
    { question: "선택 단계 검증 display", response: "검증한 단계 display", draft: "둘째 단계 미전송 초안" },
  ];
  const hasOnly = async room => {
    await messages.getByText(room.response, { exact: true }).waitFor();
    for (const other of rooms) {
      assert.equal(await messages.getByText(other.question, { exact: true }).count(), Number(other === room));
    }
  };
  const send = async room => {
    await page.locator("#chat-main-thread").waitFor();
    assert.equal(await composer.inputValue(), "");
    await composer.fill(room.question);
    await composer.press("Enter");
    await hasOnly(room);
    await composer.fill(room.draft);
  };

  await parent.press("Enter");
  assert.equal(await parent.getAttribute("aria-current"), "true");
  assert.equal(await page.getByRole("tab", { name: "세부 계획", exact: true }).count(), 0);
  await plan.getByText(task.review.change, { exact: true }).waitFor();
  await send(rooms[0]);

  await first.click();
  await plan.getByText(phase.summary, { exact: true }).waitFor();
  await plan.getByText(phase.changes[0].reason, { exact: true }).waitFor();
  assert.equal(await plan.getByText(task.review.change, { exact: true }).isVisible(), false);
  await page.locator("#chat-main-thread").waitFor();
  assert.equal(await composer.inputValue(), "");
  await composer.fill(rooms[1].question);
  await composer.press("Enter");
  await page.locator("#chat-working").waitFor();
  await parent.click();
  await hasOnly(rooms[0]);
  await writeFile(join(root, "release-phase-reply"), "");
  const deadline = Date.now() + 5_000;
  while (!(await protocol()).some(event => event.method === "phase-reply" && event.phaseId === phase.id)) {
    assert.ok(Date.now() < deadline, "첫 단계의 지연 응답이 완료됩니다.");
    await wait(30);
  }
  await hasOnly(rooms[0]);
  assert.equal(await messages.getByText(rooms[1].response, { exact: true }).count(), 0);
  await parent.click();
  await first.click();
  await hasOnly(rooms[1]);
  assert.equal(await composer.inputValue(), "");
  await composer.fill(rooms[1].draft);

  await next.click();
  await plan.getByText("검사 뒤 결과 안내를 표시합니다.", { exact: true }).waitFor();
  await send(rooms[2]);
  await parent.click();
  assert.equal(await folder.getAttribute("open"), null);
  await hasOnly(rooms[0]);
  assert.equal(await composer.inputValue(), rooms[0].draft);
  await parent.click();
  await hasOnly(rooms[0]);
  await first.click();
  await hasOnly(rooms[1]);
  assert.equal(await composer.inputValue(), rooms[1].draft);
  await next.click();
  await hasOnly(rooms[2]);
  assert.equal(await composer.inputValue(), rooms[2].draft);

  const records = await protocol();
  const turns = records.filter(({ method, text }) => method === "turn/start" && rooms.some(room => room.question === text));
  assert.deepEqual(turns.map(({ text }) => text), rooms.map(({ question }) => question));
  const ids = turns.map(({ threadId }) => threadId);
  assert.equal(new Set(ids).size, rooms.length);
  assert.deepEqual(records.filter(({ method }) => method === "phase-context")
    .map(({ threadId, phaseId }) => [threadId, phaseId]), [[ids[1], phase.id], [ids[2], second.id]]);

  await server.stop();
  server = await startServer(project, environment, flags);
  await page.goto(server.url);
  await showTasks(page);
  await parent.click();
  await hasOnly(rooms[0]);
  await first.click();
  await hasOnly(rooms[1]);
  await next.click();
  await hasOnly(rooms[2]);

  const endpoint = await chatEndpoint(server, page);
  const route = endpoint.base + "/api/chat?" + new URLSearchParams({ task: "phase-demo", id: task.id });
  const options = { headers: { Origin: endpoint.origin }, data: { action: "send", text: rooms[2].question } };
  assert.equal((await page.request.get(route + "&phase=unknown", { headers: options.headers })).status(), 404);
  const crossScope = await page.request.post(route, { ...options, data: { ...options.data, phaseId: second.id } });
  assert.equal(crossScope.status(), 400);
  await unlink(secondPath);
  const rejected = await page.request.post(route + "&phase=" + second.id, options);
  assert.equal(rejected.status(), 409);
  assert.match((await rejected.json()).error, /현재 세부 계획/);
  assert.equal((await protocol()).filter(({ method, text }) => method === "turn/start" && text === rooms[2].question).length, 1);

  task.phases.pop();
  await atomicSave(join(taskPath, "worldmap-task.json"), JSON.stringify(task));
  await plan.getByText(task.review.change, { exact: true }).waitFor();
  await hasOnly(rooms[0]);
});

test("웹 프로젝트 대화의 계획 저장 뒤 해당 작업에 전용 Codex 대화를 열고 이력을 다시 읽는다", { timeout: 45_000 }, async (t) => {
  const { root, project, after } = await makeWorkspace(t);
  const tasks = join(root, "tasks");
  await mkdir(tasks);
  const guide = [
    "### 설명형 계획 파일 입력",
    "",
    "`worldmap-task.json`에는 `schemaVersion`, `workspaces`와 `review`를 기록합니다.",
    "세부 계획의 흐름 변경은 `changes`에 기록합니다.",
    "",
  ].join("\n");
  await writeFile(join(project, "plan-guide.md"), guide);
  await writeFile(join(project, "AGENTS.md"),
    "계획 요청에는 [공통 작성 안내](./plan-guide.md#설명형-계획-파일-입력)를 따릅니다.\n");
  const { environment, protocol } = await setupCodexFixture(root, after);
  let server = await startServer(project, environment, ["--codex-chat", "--tasks-dir", tasks]);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8_000);
  let navigations = 0;
  page.on("request", request => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) navigations++;
  });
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
  assert.equal(await taskFolders(page, "사진 크기 검사").count(), 0);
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
  await Promise.all([page, another].map(tab => openTask(tab, "사진 크기 검사")));
  await page.locator("#chat").getByRole("heading", { name: "작업 대화" }).waitFor();
  await page.getByRole("button", { name: "GPT-6-Luna medium", exact: true }).waitFor();
  await page.getByText("Main [default]", { exact: true }).waitFor();
  await page.getByText("weekly 43% left", { exact: true }).waitFor();
  await page.locator("#task-review").getByText("파일을 올리기 전에 크기를 확인합니다.", { exact: true }).waitFor();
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
  assert.equal(JSON.parse(await readFile(join(folder, "worldmap-task.json"), "utf8")).schemaVersion, 2);
  assert.deepEqual(Object.keys(saved).sort(), ["currentThreadId", "schemaVersion", "taskId", "threadIds"]);
  assert.equal(saved.taskId, "photo");
  assert.equal(saved.threadIds.length, 1);
  assert.equal(await page.locator("#chat-messages").getByText("지금 열린 계획을 알려 줘.", { exact: true }).count(), 1);
  const taskHistoryReads = async () => (await protocol()).filter(({ method, threadId }) =>
    method === "thread/turns/list" && threadId === saved.currentThreadId).length;
  const beforeReload = await taskHistoryReads();
  await another.reload();
  await showTasks(another);
  await openTask(another, "사진 크기 검사");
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
  await openTask(reopened, "사진 크기 검사");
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
  for (const { threadId } of started) {
    const instruction = wire.filter(event => event.method === "thread/inject_items" && event.threadId === threadId);
    assert.deepEqual(instruction, [{ method: "thread/inject_items", threadId }]);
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
  await openTask(reopened, "사진 크기 검사");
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
  const phaseFolders = taskFolders(page, task.title);
  await phaseFolders.nth(1).waitFor();
  assert.deepEqual(await rowStyle(page.locator("#task-list > li > details > summary").filter({ hasText: "미디어 서버" })), fileFolderStyle);
  assert.deepEqual(await page.locator("#task-list > li > details > summary").allTextContents(), ["사진 웹", "미디어 서버"]);
  await phaseFolders.first().locator("summary").click();
  await phaseFolders.nth(1).locator("summary").click();
  await page.getByRole("button", { name: "전체 코드 지도" }).click();
  const phaseRows = phaseFolders.getByRole("button", { name: "크기 검사 추가", exact: true });
  assert.deepEqual(await rowStyle(phaseRows.nth(1)), fileRowStyle);
  await phaseRows.nth(1).click();
  assert.deepEqual(await phaseRows.evaluateAll(rows => rows.map(row => row.getAttribute("aria-pressed"))), ["true", "true"]);
  assert.notEqual((await rowStyle(phaseRows.nth(1))).backgroundColor, fileRowStyle.backgroundColor);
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

  await page.setViewportSize({ width: 520, height: 600 });
  await page.waitForFunction(() => {
    const frame = document.getElementById("node-source").getBoundingClientRect();
    const chat = document.getElementById("chat").getBoundingClientRect();
    return frame.width >= 320 && frame.bottom <= chat.top;
  });
  await close.click({ trial: true });

  await page.setViewportSize({ width: 360, height: 600 });
  await page.waitForFunction(() => {
    const bounds = selector => document.querySelector(selector).getBoundingClientRect();
    return bounds("#map-stage").right <= innerWidth && bounds("#chat").right <= innerWidth &&
      bounds("#close-node-source").right <= innerWidth && bounds("#node-source").bottom <= bounds("#chat").top;
  }, undefined, { timeout: 2_000 });
  await close.click({ trial: true, timeout: 2_000 });
  await chatToggle.click({ trial: true, timeout: 2_000 });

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
  const server = await startServer(project, {
    WORLDMAP_TEST_PUBLICATION_BARRIERS: barriers,
    WORLDMAP_TEST_RECOVERY_BARRIERS: barriers,
  });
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
  const graphFile = page.getByRole("region", { name: "코드 그래프" }).getByRole("button", { name: basename(callerPath), exact: true });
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

test("단계별 PR은 Chrome에서 다른 작업 공간을 사용하고 병합된 단계만 정리한다", { timeout: 50_000 }, async t => {
  const { root, project, repository, after } = await makeFixture(t);
  const git = (folder, ...args) => execFileSync("git", ["-C", folder, ...args], {
    env: gitEnvironment, encoding: "utf8", timeout: 12_000,
  }).trim();
  const commit = (folder, message) => {
    git(folder, "add", ".");
    git(folder, "-c", "user.name=World Map Test", "-c", "user.email=worldmap@example.invalid",
      "commit", "--quiet", "--no-gpg-sign", "-m", message);
    return git(folder, "rev-parse", "HEAD");
  };
  const baseCommit = commit(repository, "단계별 검증 기준");
  git(repository, "branch", "-M", "main");
  const bare = join(root, "origin.git");
  git(root, "init", "--quiet", "--bare", bare);
  git(repository, "push", "--quiet", bare, "HEAD:refs/heads/main");
  const remote = "https://github.com/worldmap-fixture/photos.git";
  git(repository, "remote", "add", "origin", remote);
  git(repository, "config", "url.file://" + bare + ".insteadOf", remote);
  const { environment } = await setupCodexFixture(root, after);
  environment.WORLDMAP_TEST_REMOTE_TICK = join(root, "remote-tick");
  const pulls = join(root, "pulls.json");
  await installPullCli(root);

  const tasks = join(root, "tasks");
  const folder = join(tasks, "photo");
  await mkdir(folder, { recursive: true });
  await mkdir(join(project, ".worldmap"));
  await writeFile(join(project, ".worldmap", "repository.json"), JSON.stringify({
    id: "photo-repo", path: repository, remote: { repository: "worldmap-fixture/photos", branch: "main" },
  }));
  const { task, phase } = photoPlan();
  task.title = "두 단계 별도 PR";
  task.delivery = "separate";
  task.workspaces[0].repositoryId = "photo-repo";
  task.implementation = [{ workspace: task.workspaces[0].id, baseCommit }];
  const result = { id: "result", title: "결과 안내", file: "worldmap-plan-result.json", dependsOn: [] };
  const ref = number => [{ repository: "worldmap-fixture/photos", number }];
  phase.changes[0].pullRequests = ref(1);
  const resultPlan = { id: result.id, summary: "전송 결과를 표시합니다.",
    changes: [{ id: "notice", reason: "결과를 확인합니다.", pullRequests: ref(2) }] };
  task.phases.push(result);
  await writeFile(join(folder, "worldmap-task.json"), JSON.stringify(task));
  const firstPlanFile = join(folder, task.phases[0].file);
  const secondPlanFile = join(folder, result.file);
  await writeFile(firstPlanFile, JSON.stringify(phase));
  await writeFile(secondPlanFile, JSON.stringify(resultPlan));
  const server = await startServer(project, environment, ["--codex-chat", "--tasks-dir", tasks]);
  after.push(() => server.stop());
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  after.unshift(() => browser.close());
  const page = await browser.newPage({ baseURL: server.url, viewport: { width: 1280, height: 850 } });
  page.setDefaultTimeout(8_000);
  let registerRepositories;
  const groupReady = new Promise(resolve => { registerRepositories = resolve; });
  await page.route("**/api/group", async route => {
    await groupReady;
    await route.continue();
  });
  await page.goto(server.url);
  await showTasks(page);
  const parent = taskFolders(page, task.title).locator("summary");
  const first = page.getByRole("button", { name: task.phases[0].title, exact: true });
  const second = page.getByRole("button", { name: result.title, exact: true });
  const input = page.locator("#chat-input");
  const messages = page.locator("#chat-messages");
  const endpoint = "/api/task-preparation?" + new URLSearchParams({ task: "photo", id: task.id });
  const plan = await page.request.get(endpoint).then(response => response.json());
  assert.deepEqual(plan.workspaces.map(item => item.phaseId), [phase.id, result.id]);
  const [a, b] = plan.workspaces.map(item => join(folder, item.path));
  assert.notEqual(a, b);

  const send = async text => {
    await page.locator("#chat-main-thread").waitFor();
    await input.fill(text);
    await input.press("Enter");
  };
  try {
    await page.locator('#task-list details[data-repository=""] .task-folder').waitFor();
    await parent.click();
    await first.waitFor();
  } finally {
    registerRepositories();
  }
  await page.locator('#task-list details[data-repository="photo-repo"] .task-folder[open]').waitFor();
  await first.waitFor();
  await send("전체 범위 준비 검증");
  await messages.getByText("이 작업의 전용 공간을 준비했습니다.", { exact: true }).waitFor();
  for (const id of [phase.id, result.id]) {
    const view = await page.request.get(endpoint + "&phase=" + id).then(response => response.json());
    assert.equal(view.status, "ready", "전체 구현 승인이 각 단계의 공간을 포함합니다.");
  }
  await first.click();
  await send("범위 구현 검증 limit");
  await messages.getByText("첫 단계 실행 중", { exact: true }).waitFor();
  await second.click();
  await send("범위 구현 검증 result");
  await messages.getByText("result 구현 확인", { exact: true }).waitFor();
  assert.equal(await readFile(join(a, "verified-limit"), "utf8"), phase.summary);
  assert.equal(await readFile(join(b, "verified-result"), "utf8"), resultPlan.summary);
  await assert.rejects(access(join(a, "verified-result")), { code: "ENOENT" });
  await assert.rejects(access(join(b, "verified-limit")), { code: "ENOENT" });
  assert.notEqual(git(a, "branch", "--show-current"), git(b, "branch", "--show-current"));
  await writeFile(join(root, "release-implementation"), "");
  await first.click();
  await messages.getByText("첫 단계 구현 확인", { exact: true }).waitFor();

  const firstHead = commit(a, "첫 단계 PR");
  const secondHead = commit(b, "둘째 단계 PR");
  const unpublished = join(b, "local-draft.txt");
  await writeFile(unpublished, "둘째 단계에서 보존할 변경");
  git(a, "push", "--quiet", bare, firstHead + ":refs/heads/main");
  await writeFile(environment.WORLDMAP_TEST_REMOTE_TICK, "");
  const pull = (number, head, merged) => ({
    number, url: "https://github.com/worldmap-fixture/photos/pull/" + number,
    state: merged ? "MERGED" : "OPEN", mergedAt: merged ? "2026-12-05T00:00:00Z" : null,
    baseRefName: "main", headRefOid: head, mergeCommit: merged ? { oid: head } : null, reviewDecision: "APPROVED",
  });
  await atomicSave(pulls, JSON.stringify({ 1: pull(1, firstHead, true), 2: pull(2, secondHead, false) }));
  await send("단계별 PR 마무리 검증");
  await messages.getByText("단계별 PR의 병합 확인을 요청했습니다.", { exact: true }).waitFor();
  const deadline = Date.now() + 22_000;
  while (await access(a).then(() => true, error => {
    assert.equal(error.code, "ENOENT");
    return false;
  })) {
    assert.ok(Date.now() < deadline, "병합된 첫 단계의 작업 공간이 정리됩니다.");
    await wait(60);
  }
  assert.equal(await readFile(unpublished, "utf8"), "둘째 단계에서 보존할 변경");
  assert.equal(git(b, "rev-parse", "HEAD"), secondHead);
  await access(firstPlanFile);
  await access(secondPlanFile);
  await taskFolders(page, task.title).waitFor();
  t.diagnostic("두 단계의 작업 폴더와 브랜치가 분리됐고, 첫 PR 병합 후 둘째 작업 폴더와 미커밋 변경이 보존됐습니다.");
});

for (const scenario of ["separate", "same", "replacement"]) {
  const samePhase = scenario !== "separate";
  const replacement = scenario === "replacement";
  const title = replacement ? "Chrome에서 대기 중 교체한 PR이 병합된 뒤에만 단계 정리를 시작한다" : samePhase
    ? "Chrome에서 한 단계의 PR 두 개가 모두 병합된 뒤에만 작업 공간을 정리한다"
    : "Chrome에서 사진 재전송의 앱과 서버 PR이 모두 반영된 뒤 상위 작업을 정리한다";
  test(title, { timeout: 90_000 }, async t => {
    const { root, project, repository: app, after } = await makeFixture(t);
    const git = (folder, ...args) => execFileSync("git", ["-C", folder, ...args], {
      env: gitEnvironment, encoding: "utf8", timeout: 12_000,
    }).trim();
    const commit = (folder, message, paths = ["."]) => {
      git(folder, "add", "--", ...paths);
      git(folder, "-c", "user.name=World Map Test", "-c", "user.email=worldmap@example.invalid",
        "commit", "--quiet", "--no-gpg-sign", "-m", message);
      return git(folder, "rev-parse", "HEAD");
    };
    function addRemote(folder, name) {
      const bare = join(root, name + ".git");
      const repository = "worldmap-fixture/" + name;
      const url = "https://github.com/" + repository + ".git";
      git(root, "init", "--quiet", "--bare", bare);
      git(folder, "branch", "-M", "main");
      git(folder, "push", "--quiet", bare, "HEAD:refs/heads/main");
      git(folder, "remote", "add", "origin", url);
      git(folder, "config", "url.file://" + bare + ".insteadOf", url);
      return { bare, config: { id: name, path: folder, remote: { repository, branch: "main" } } };
    }
    const appBase = commit(app, "앱 기준");
    const appRemote = addRemote(app, "photos");
    const backend = join(root, "backend");
    git(root, "clone", "--quiet", "-b", "main", appRemote.bare, backend);
    git(backend, "remote", "remove", "origin");
    await writeFile(join(backend, "backend.txt"), "백엔드 기준\n");
    const backendBase = commit(backend, "백엔드 기준");
    const backendRemote = addRemote(backend, "backend");

    const { environment } = await setupCodexFixture(root, after);
    environment.WORLDMAP_TEST_REMOTE_TICK = join(root, "remote-tick");
    environment.WORLDMAP_TEST_COMPLETION_TICK = "1";
    const pulls = join(root, "pulls.json");
    const pullReads = join(root, "pull-reads.jsonl");
    const digestGate = join(root, "pull-digest-gate");
    const responseGate = join(root, "pull-response-gate");
    const pullRequested = join(root, "pull-requested");
    if (samePhase) environment.WORLDMAP_TEST_PULL_DIGEST_GATE = digestGate;
    const readsFor = async ({ number }) =>
      (await readFile(pullReads, "utf8")).split("\n").filter(line => line === String(number)).length;
    await installPullCli(root, "number");
    const config = join(project, ".worldmap");
    const tasks = join(root, "tasks");
    const folder = join(tasks, "photo");
    await mkdir(config);
    await mkdir(folder, { recursive: true });
    await writeFile(join(config, "repository.json"), JSON.stringify({ repositories: [appRemote.config, backendRemote.config] }));
    const { task, phase } = photoPlan();
    task.delivery = "separate";
    if (!samePhase) {
      task.title = "사진 메시지 재전송";
      task.review.change = "메시지 전송에 실패하면 기존 사진을 재사용합니다.";
      task.phases[0].title = "앱 재전송";
      phase.summary = "기존 업로드 ID로 메시지만 다시 보냅니다.";
    }
    task.workspaces[0].repositoryId = appRemote.config.id;
    task.workspaces.push({ id: "backend", repositoryId: backendRemote.config.id, path: "code/backend" });
    task.implementation = [{ workspace: "app", baseCommit: appBase }, { workspace: "backend", baseCommit: backendBase }];
    const result = { id: "result", title: samePhase ? "결과 안내" : "서버 메시지 저장", file: "worldmap-plan-result.json", dependsOn: [] };
    task.phases.push(result);
    const appRef = { repository: appRemote.config.remote.repository, number: 1 };
    const backendRef = { repository: backendRemote.config.remote.repository, number: 2 };
    const replacementRef = { ...backendRef, number: 3 };
    const extraRef = { ...backendRef, number: 4 };
    const pullFile = ({ repository, number }) => join(folder, "worldmap-merged-pr-" +
      createHash("sha256").update(JSON.stringify([repository, number, "main"])).digest("hex") + ".json");
    phase.workspaces = samePhase ? ["app", "backend"] : ["app"];
    phase.changes[0].pullRequests = samePhase ? [appRef, backendRef] : [appRef];
    if (replacement) {
      phase.changes[0].pullRequests.push(extraRef);
      phase.changes.push({ id: "server-result", reason: "서버 결과를 확인합니다.", pullRequests: [extraRef] });
    }
    const resultPlan = { id: result.id, summary: "전송 결과를 표시합니다.", workspaces: ["backend"],
      changes: [{ id: "notice", reason: "결과를 확인합니다.", ...(samePhase ? {} : { pullRequests: [backendRef] }) }] };
    const firstFile = join(folder, task.phases[0].file);
    const secondFile = join(folder, result.file);
    const commonFile = join(folder, "worldmap-task.json");
    await writeFile(commonFile, JSON.stringify(task));
    await writeFile(firstFile, JSON.stringify(phase));
    await writeFile(secondFile, JSON.stringify(resultPlan));

    let server = await startServer(project, environment, ["--codex-chat", "--tasks-dir", tasks]);
    after.push(() => server.stop());
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    after.unshift(() => browser.close());
    const page = await browser.newPage({ baseURL: server.url, viewport: { width: 1280, height: 850 } });
    page.setDefaultTimeout(8_000);
    await page.goto(server.url);
    await showTasks(page);
    const appFolder = page.locator('#task-list details[data-repository="photos"] .task-folder');
    const send = async text => {
      await page.locator("#chat-main-thread").waitFor();
      const sent = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/api/chat") &&
        response.request().method() === "POST" && response.request().postDataJSON()?.text === text);
      await page.locator("#chat-input").fill(text);
      await page.locator("#chat-input").press("Enter");
      const response = await sent;
      assert.ok(response.ok(), await response.text());
      return response.request().postDataJSON().completion;
    };
    const endpoint = "/api/task-preparation?" + new URLSearchParams({ task: "photo", id: task.id });
    const firstEndpoint = endpoint + "&phase=" + phase.id;
    const secondEndpoint = endpoint + "&phase=" + result.id;
    const view = async path => {
      const response = await page.request.get(new URL(path, server.url).href);
      assert.ok(response.ok(), await response.text());
      return response.json();
    };
    const firstView = await view(firstEndpoint);
    const secondView = await view(secondEndpoint);
    assert.deepEqual(firstView.workspaces.map(({ baseCommit }) => baseCommit), samePhase ? [appBase, backendBase] : [appBase]);
    assert.deepEqual(secondView.workspaces.map(({ baseCommit }) => baseCommit), [backendBase]);
    if (!samePhase) {
      const { workspaces, ...withoutScope } = phase;
      for (const [invalid, expected] of [
        [withoutScope, /수정할 작업 공간을 지정/],
        [{ ...phase, workspaces: ["unlisted"] }, /공통 계획의 수정 대상과 대조/],
      ]) {
        await atomicSave(firstFile, JSON.stringify(invalid));
        const response = await page.request.get(firstEndpoint);
        assert.equal(response.status(), 409);
        assert.match((await response.json()).error, expected);
      }
      await atomicSave(firstFile, JSON.stringify(phase));
    }
    assert.deepEqual((await view(endpoint)).workspaces, [...firstView.workspaces, ...secondView.workspaces]);
    await appFolder.locator("summary").click();
    await send("전체 범위 준비 검증");
    const messages = page.locator("#chat-messages");
    await messages.getByText("이 작업의 전용 공간을 준비했습니다.", { exact: true }).waitFor();
    assert.equal((await view(firstEndpoint)).status, "ready");
    assert.equal((await view(secondEndpoint)).status, "ready");
    const [appWorktree, firstBackend] = firstView.workspaces.map(({ path }) => join(folder, path));
    const [secondBackend] = secondView.workspaces.map(({ path }) => join(folder, path));
    const unused = join(dirname(appWorktree), "backend");
    if (!samePhase) await assert.rejects(access(unused), { code: "ENOENT" });
    const draft = join(secondBackend, "local-draft.txt");
    await writeFile(join(appWorktree, "app-change.txt"), "앱 PR 변경\n");
    if (!samePhase) {
      await writeFile(join(appWorktree, "PhotoRetry.swift"), "func retryPhotoMessage(uploadedPhotoID: String) -> String { uploadedPhotoID }\n");
    }
    const appHead = commit(appWorktree, "앱 PR");
    const backendWorktree = firstBackend ?? secondBackend;
    await writeFile(join(backendWorktree, "backend.txt"), "백엔드 PR 변경\n");
    if (!samePhase) {
      await writeFile(join(backendWorktree, "photo-message.js"), "export function sendPhotoMessage(photoId) { return { photoId }; }\n");
    }
    const backendHead = commit(backendWorktree, "백엔드 PR");
    await writeFile(draft, "다른 단계 변경\n");
    const backendBranch = git(secondBackend, "branch", "--show-current");
    const pull = (ref, head, merged) => ({
      number: ref.number, url: "https://github.com/" + ref.repository + "/pull/" + ref.number,
      state: merged ? "MERGED" : "OPEN", mergedAt: merged ? "2026-12-10T00:00:00Z" : null,
      baseRefName: "main", headRefOid: head, mergeCommit: merged ? { oid: head } : null, reviewDecision: "APPROVED",
    });
    const recordMerges = (backendMerged, backendPresent = true) => atomicSave(pulls, JSON.stringify({
      1: pull(appRef, appHead, true), ...(backendPresent ? { 2: pull(backendRef, backendHead, backendMerged) } : {}),
      ...(replacement ? { 4: pull(extraRef, backendHead, true) } : {}),
    }));
    git(appWorktree, "push", "--quiet", appRemote.bare, "HEAD:refs/heads/main");
    await recordMerges(false, !samePhase || replacement);
    await writeFile(environment.WORLDMAP_TEST_REMOTE_TICK, "");
    await appFolder.getByRole("button", { name: task.phases[0].title, exact: true }).click();
    const request = await send("단계별 PR 마무리 검증");
    await messages.getByText("단계별 PR의 병합 확인을 요청했습니다.", { exact: true }).waitFor();
    let completion = "/api/task-completion?" + new URLSearchParams({ task: "photo", id: task.id, request });
    const waitForCompletion = async (expected, allowError = false) => {
      const deadline = Date.now() + 15_000;
      do {
        const response = await page.request.get(new URL(completion, server.url).href);
        const state = await response.json();
        if (!allowError) assert.equal(state.error, undefined, JSON.stringify(state));
        if (response.ok() && await expected(state)) return state;
        await wait(75);
      } while (Date.now() < deadline);
      assert.fail("예상한 병합 처리 상태를 확인하지 못했습니다.");
    };
    const resumeCompletion = async () => {
      server = await startServer(project, environment, ["--codex-chat", "--tasks-dir", tasks]);
      await page.goto(server.url);
      await showTasks(page);
      const resumed = page.waitForResponse(response => new URL(response.url()).pathname === "/api/task-completion" &&
        response.request().method() === "POST" && response.request().postDataJSON()?.action === "resume");
      await appFolder.locator("summary").click();
      const response = await resumed;
      assert.ok((await response.json()).request, "저장한 작업 마무리를 재개합니다.");
      const url = new URL(response.url());
      completion = url.pathname + url.search;
    };
    if (replacement) {
      await waitForCompletion(state => state.status === "pending" && state.merged === 2);
      git(firstBackend, "push", "--quiet", backendRemote.bare, "HEAD:refs/heads/main");
      const previousLinks = phase.changes[0].pullRequests;
      phase.changes[0].pullRequests = [appRef, backendRef];
      await atomicSave(firstFile, JSON.stringify(phase));
      await waitForCompletion(state => state.error?.includes("마무리 요청 이후 계획이 바뀌었습니다"), true);
      phase.changes[0].pullRequests = previousLinks;
      await atomicSave(firstFile, JSON.stringify(phase));
      await waitForCompletion(state => state.status === "pending" && !state.error && state.merged === 2, true);

      phase.changes[0].pullRequests = [appRef, extraRef];
      await atomicSave(firstFile, JSON.stringify(phase));
      await waitForCompletion(state => state.error?.includes("마무리 요청 이후 계획이 바뀌었습니다"), true);
      await access(firstBackend);

      await writeFile(responseGate, "");
      phase.changes[0].pullRequests = previousLinks;
      await atomicSave(firstFile, JSON.stringify(phase));
      const savedPulls = {
        1: pull(appRef, appHead, true), 2: pull(backendRef, backendHead, true),
        3: pull(replacementRef, backendHead, false), 4: pull(extraRef, backendHead, true),
      };
      await atomicSave(pulls, JSON.stringify(savedPulls));
      await waitForCompletion(() => access(pullRequested).then(() => true, () => false), true);
      const oldReadsAtReplacement = await readsFor(backendRef);
      phase.changes[0].pullRequests = [appRef, replacementRef, extraRef];
      await atomicSave(firstFile, JSON.stringify(phase));
      await rm(responseGate);
      await waitForCompletion(async state => state.status === "pending" && !state.error && state.merged === 2 &&
        await readsFor(replacementRef) > 0, true);
      await access(appWorktree);
      await access(firstBackend);
      await appFolder.waitFor();
      assert.equal(await readsFor(appRef), 1, "교체하지 않은 앱 PR의 병합 확인을 재사용합니다.");

      await atomicSave(firstFile, JSON.stringify({ ...phase, summary: "승인 이후 바뀐 구현 계획입니다." }));
      savedPulls[3] = pull(replacementRef, backendHead, true);
      await atomicSave(pulls, JSON.stringify(savedPulls));
      await waitForCompletion(state => state.error?.includes("마무리 요청 이후 계획이 바뀌었습니다"), true);
      await access(appWorktree);
      await access(firstBackend);

      await atomicSave(firstFile, JSON.stringify(phase));
      const finished = await waitForCompletion(state => state.status === "completed" && !state.error && state.merged === 3, true);
      assert.equal(finished.summary, undefined);
      await assert.rejects(access(firstBackend), { code: "ENOENT" });
      assert.equal(await readsFor(backendRef), oldReadsAtReplacement, "교체한 PR은 늦은 응답 뒤에 다시 조회하지 않습니다.");
      assert.equal(await readsFor(appRef), 1);
      assert.equal(await readsFor(extraRef), 1);
      await assert.rejects(access(appWorktree), { code: "ENOENT" });
      await access(commonFile);
      assert.equal(await readFile(draft, "utf8"), "다른 단계 변경\n");
      await appFolder.waitFor();
      return;
    }
    if (samePhase) {
      await waitForCompletion(state => state.status === "pending" && state.merged === 1 &&
        state.error?.includes("GitHub PR 상태를 확인하지 못했습니다"), true);
      await access(pullFile(appRef));
      await access(firstBackend);
      await recordMerges(false);
      await waitForCompletion(state => state.status === "pending" && state.merged === 1 && !state.error, true);
      const backendReads = await readsFor(backendRef);
      assert.ok(backendReads > 0);
      await waitForCompletion(async state => state.status === "pending" && state.merged === 1 &&
        await readsFor(backendRef) > backendReads);
      await access(appWorktree);
      await access(firstBackend);
      t.diagnostic("Chrome " + browser.version() + "에서 앱 PR 병합 뒤 같은 단계의 두 작업 공간이 유지됐습니다.");

      await server.stop();
      await resumeCompletion();
      await waitForCompletion(state => state.status === "pending" && state.merged === 1);
      assert.equal(await readsFor(appRef), 1, "서버 재시작 뒤에도 저장된 앱 PR 기록을 사용합니다.");

      const existingFile = pullFile(backendRef);
      await writeFile(existingFile, "기존 작업 파일\n");
      git(firstBackend, "push", "--quiet", backendRemote.bare, "HEAD:refs/heads/main");
      await recordMerges(true);
      const conflict = await waitForCompletion(state => state.error?.includes("같은 이름의 작업 파일"), true);
      assert.equal(conflict.status, "pending");
      assert.equal(conflict.merged, 1);
      assert.equal(await readFile(existingFile, "utf8"), "기존 작업 파일\n");
      await appFolder.waitFor();

      await writeFile(digestGate, "");
      await rm(existingFile);
      const blocked = await waitForCompletion(state => state.error?.includes("PR 병합 확인 기록을 저장하지 못했습니다"), true);
      assert.equal(blocked.status, "pending");
      assert.equal(blocked.merged, 1);
      await access(pullFile(backendRef));
      await access(appWorktree);
      await access(firstBackend);
      await appFolder.waitFor();
      const failedReads = await readsFor(backendRef);
      await rm(digestGate);
      const finished = await waitForCompletion(state => state.status === "completed", true);
      assert.ok(await readsFor(backendRef) > failedReads, "병합 확인 기록의 저장이 실패한 PR만 다시 조회합니다.");
      assert.equal(finished.merged, 2);
      const appReads = await readsFor(appRef);
      t.diagnostic(`앱 PR 조회 ${appReads}회, 서버 PR 조회 ${await readsFor(backendRef)}회`);
      assert.equal(appReads, 1, "앱 PR은 병합을 확인한 뒤 다시 조회하지 않습니다.");
      await assert.rejects(access(firstBackend), { code: "ENOENT" });
    } else {
      await waitForCompletion(state => state.status === "pending" && access(appWorktree).then(() => false, error => {
        assert.equal(error.code, "ENOENT");
        return true;
      }));
      assert.equal(git(backendRemote.bare, "rev-parse", "refs/heads/main"), backendBase);
      await access(commonFile);
      await appFolder.waitFor();
      t.diagnostic("Chrome " + browser.version() + "에서 앱 PR만 병합된 뒤 상위 작업이 유지됐습니다.");
    }
    await assert.rejects(access(appWorktree), { code: "ENOENT" });
    assert.equal(await readFile(draft, "utf8"), "다른 단계 변경\n");
    assert.equal(git(secondBackend, "branch", "--show-current"), backendBranch);
    await access(firstFile);
    await access(secondFile);
    await appFolder.getByRole("button", { name: result.title, exact: true }).click();
    await page.locator("#chat-main-thread").waitFor();
    t.diagnostic("Chrome " + browser.version() + "에서 병합된 단계의 작업 공간만 제거됐고 다른 단계의 브랜치와 미커밋 파일이 남았습니다.");
    if (samePhase) return;

    git(secondBackend, "push", "--quiet", backendRemote.bare, "HEAD:refs/heads/main");
    await recordMerges(true);
    await waitForCompletion(state => state.error?.includes("미커밋 변경"), true);
    assert.equal(await readFile(draft, "utf8"), "다른 단계 변경\n");
    await access(commonFile);
    await appFolder.waitFor();
    await server.stop();
    const localOnly = join(secondBackend, "local-only.txt");
    await writeFile(localOnly, "서버 PR 병합 후에 만든 로컬 변경\n");
    const localHead = commit(secondBackend, "병합하지 않은 로컬 커밋", [basename(localOnly)]);
    const originalPull = JSON.parse(await readFile(pullFile(backendRef), "utf8"));
    assert.equal(originalPull.head, backendHead);
    await atomicSave(pullFile(backendRef), JSON.stringify({ ...originalPull, head: localHead }) + "\n");
    const unrelatedFile = pullFile({ ...appRef, number: 99 });
    await writeFile(unrelatedFile, "이 작업의 병합 확인으로 생성되지 않은 파일\n");
    const beforeResume = await readsFor(backendRef);

    await writeFile(responseGate, "");
    await resumeCompletion();
    await waitForCompletion(() => access(pullRequested).then(() => true, () => false), true);
    await atomicSave(pullFile(backendRef), "PR 조회 중 저장된 별도 작업 파일\n");
    await rm(responseGate);
    await waitForCompletion(state => state.error?.includes("같은 이름의 작업 파일"), true);
    assert.equal(await readFile(pullFile(backendRef), "utf8"), "PR 조회 중 저장된 별도 작업 파일\n");
    await atomicSave(pullFile(backendRef), JSON.stringify({ ...originalPull, head: localHead }) + "\n");
    await waitForCompletion(state => state.error?.includes("미커밋 변경"), true);
    assert.equal(await readFile(draft, "utf8"), "다른 단계 변경\n");
    assert.ok(await readsFor(backendRef) > beforeResume, "변경된 기록의 PR을 GitHub에서 다시 확인합니다.");
    assert.equal(JSON.parse(await readFile(pullFile(backendRef), "utf8")).head, backendHead);
    await rm(draft);
    await waitForCompletion(state => state.error?.includes("병합을 확인하지 못한 로컬 커밋"), true);
    assert.equal(git(secondBackend, "rev-parse", "HEAD"), localHead);
    assert.equal(await readFile(localOnly, "utf8"), "서버 PR 병합 후에 만든 로컬 변경\n");
    await appFolder.waitFor();
    git(secondBackend, "reset", "--keep", backendHead);

    await waitForCompletion(state => state.status === "completed", true);
    await assert.rejects(access(secondBackend), { code: "ENOENT" });
    for (const [repository, filename] of [["photos", "PhotoRetry.swift"], ["backend", "photo-message.js"]]) {
      const search = await view("/api/search?" + new URLSearchParams({ repository, q: filename }));
      assert.ok(search.matches.some(match => match.path === filename), JSON.stringify(search));
    }
    assert.equal(await access(commonFile).then(() => true, () => false), false,
      "마지막 단계 완료 후 상위 계획이 정리됩니다.");
    await taskFolders(page, task.title).first().waitFor({ state: "detached" });
    for (const file of [firstFile, secondFile, pullFile(appRef), pullFile(backendRef)]) {
      await assert.rejects(access(file), { code: "ENOENT" });
    }
    assert.equal(await readFile(unrelatedFile, "utf8"), "이 작업의 병합 확인으로 생성되지 않은 파일\n");
    await page.locator("#task-completion-summary").getByRole("heading", { name: "완료한 작업: " + task.title }).waitFor();
    t.diagnostic("Chrome " + browser.version() + "에서 두 병합본이 검색에 반영되고 상위 작업이 목록에서 사라졌습니다.");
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
    await installPullCli(root, "json");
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
      phase.changes.push({ id: "upload-guidance", reason: "권장 크기 안내를 추가합니다." });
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
    const folder = id => taskFolders(page, "원격 마무리 " + id);
    await openTask(page, "원격 마무리 B");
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

    await openTask(page, "원격 마무리 A");
    await folder("A").getByRole("button", { name: "크기 검사 추가", exact: true }).click();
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
    assert.equal(await folder("A").isVisible(), true);
    assert.equal(await folder("B").isVisible(), true);
    assert.equal(await page.locator("#task-completion-summary").isVisible(), false);
    await access(worktree("A"));

    async function resume() {
      const selected = page.waitForResponse(response => new URL(response.url()).pathname === "/api/task-completion" &&
        response.request().method() === "POST" && response.request().postDataJSON()?.action === "resume");
      await openTask(page, "원격 마무리 A");
      const response = await selected;
      assert.ok((await response.json()).request);
      check = new URL(response.url()).pathname + new URL(response.url()).search;
    }

    if (restart) {
      await server.stop();
      gitAt(worktree("A"), "push", "--quiet", bare, second + ":refs/heads/main");
      await states(2);
      const reads = await readFile(join(root, "pull-reads.jsonl"), "utf8");
      await writeFile(receiptGate, "files");
      server = await startServer(project, environment, ["--codex-chat", "--tasks-dir", tasks]);
      await page.goto(server.url);
      await showTasks(page);
      await folder("A").waitFor();
      assert.equal(await readFile(join(root, "pull-reads.jsonl"), "utf8"), reads);
      await resume();
      await waitForState(check, state => state.error?.includes("검증용 완료 기록 저장 실패"));
      await server.stop();

      const taskPath = join(tasks, "A");
      const recordPath = join(config, "remote-completion",
        createHash("sha256").update(JSON.stringify(["A", "A"])).digest("hex") + ".json");
      const record = JSON.parse(await readFile(recordPath, "utf8"));
      assert.equal(record.state, "cleaning");
      const { pulls, ...legacy } = record;
      assert.equal(pulls.length, 2);
      const pullFiles = new Set(pulls.map(({ name }) => name));
      legacy.removal.files = legacy.removal.files.filter(({ name }) => !pullFiles.has(name));
      for (const name of pullFiles) await unlink(join(taskPath, name));
      await atomicSave(recordPath, JSON.stringify(legacy) + "\n");

      await writeFile(receiptGate, "completed");
      server = await startServer(project, environment, ["--codex-chat", "--tasks-dir", tasks]);
      await page.goto(server.url);
      await showTasks(page);
      await resume();
      await waitForState(check, state => state.error?.includes("검증용 완료 기록 저장 실패"));
      for (const name of pullFiles) await assert.rejects(access(join(taskPath, name)), { code: "ENOENT" });
      await access(join(taskPath, "worldmap-task.json"));
      assert.equal(await folder("A").isVisible(), true);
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
      await openTask(page, "원격 마무리 A");
      gitAt(worktree("A"), "push", "--quiet", bare, second + ":refs/heads/main");
      await states(2, true);
      await waitForState(check, state => state.error?.includes("리뷰 승인"));
      assert.equal(await folder("A").isVisible(), true);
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
      assert.equal(await folder("A").isVisible(), true);
      await rm(join(worktree("A"), ignored));
    }
    const completeState = await waitForState(check, state => state.status === "completed");
    assert.equal(completeState.status, "completed", JSON.stringify({
      completeState, group: await (await page.request.get("/api/group")).json(),
      git: gitAt(repository, "worktree", "list", "--porcelain"),
    }));
    const summary = page.locator("#task-completion-summary");
    await summary.getByRole("heading", { name: "완료한 작업: 원격 마무리 A" }).waitFor({ timeout: 23_000 });
    await folder("A").waitFor({ state: "hidden" });
    await folder("B").waitFor();
    await assert.rejects(access(join(tasks, "A")), { code: "ENOENT" });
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
      assert.equal(await folder("A").count(), 0);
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
  const { environment } = await setupCodexFixture(root, after);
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
  const server = await startServer(project, { ...environment, PATH: directory + ":" + environment.PATH + ":" + process.env.PATH,
    WORLDMAP_TEST_PULLS: state, WORLDMAP_TEST_WRITES: writes }, ["--codex-chat", "--tasks-dir", tasks]);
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
  await page.locator("#chat").getByRole("heading", { name: "작업 대화" }).waitFor();
  assert.deepEqual(await page.locator("#workspace").evaluate(workspace =>
    ["#sidebar", ".map", "#chat"].map(selector => workspace.querySelector(selector).getBoundingClientRect().width)), [202, 572, 246]);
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
  const input = page.locator("#chat-input");
  await input.fill("PR #12에 대한 작업 대화 초안");
  await page.setViewportSize({ width: 900, height: 800 });
  const chatToggle = page.getByRole("button", { name: "대화", exact: true });
  await page.waitForFunction(() => document.getElementById("chat-toggle").getAttribute("aria-expanded") === "false");
  await chatToggle.click();
  const chat = page.locator("#chat");
  await chat.waitFor();
  const chatFrame = await chat.boundingBox();
  assert.ok(chatFrame && chatFrame.width > 0);
  for (const card of [waitingCard, holdCard]) {
    const frame = await card.boundingBox();
    assert.ok(frame && frame.x + frame.width <= chatFrame.x, "PR 본문이 대화 패널에 가리지 않아야 합니다.");
  }
  const logLink = holdCard.getByRole("link", { name: "검사 로그 보기" });
  await logLink.click({ trial: true, timeout: 2_000 });
  await page.setViewportSize({ width: 360, height: 800 });
  await page.waitForFunction(() => {
    const bounds = selector => document.querySelector(selector).getBoundingClientRect();
    return bounds("#chat").right <= innerWidth && bounds(".map").right <= innerWidth &&
      bounds(".map").bottom <= bounds("#chat").top &&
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
  assert.equal(await input.inputValue(), "PR #12에 대한 작업 대화 초안");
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

for (const delivery of ["shared", "separate"]) {
  test(`Chrome에서 v3 미해결 쟁점은 ${delivery} 마무리와 재시작 중 계획을 보존한다`, { timeout: 65_000 }, async t => {
    const { root, project, repository, after } = await makeFixture(t);
    const git = (folder, ...args) => execFileSync("git", ["-C", folder, ...args], {
      env: gitEnvironment, encoding: "utf8", timeout: 12_000,
    }).trim();
    git(repository, "add", ".");
    git(repository, "-c", "user.name=World Map Test", "-c", "user.email=worldmap@example.invalid",
      "commit", "--quiet", "--no-gpg-sign", "-m", "재전송 기준");
    git(repository, "branch", "-M", "main");
    const baseCommit = git(repository, "rev-parse", "HEAD");
    const bare = join(root, "origin.git");
    git(root, "init", "--quiet", "--bare", bare);
    git(repository, "push", "--quiet", bare, "HEAD:refs/heads/main");
    const name = "worldmap-fixture/photos";
    const remote = "https://github.com/" + name + ".git";
    git(repository, "remote", "add", "origin", remote);
    git(repository, "config", "url.file://" + bare + ".insteadOf", remote);

    const { environment, protocol } = await setupCodexFixture(root, after);
    environment.WORLDMAP_TEST_COMPLETION_TICK = "1";
    const gate = join(root, "receipt-gate");
    environment.WORLDMAP_TEST_RECEIPT_GATE = gate;
    await installPullCli(root);
    const taskRoot = join(root, "tasks");
    const folder = join(taskRoot, "photo");
    const config = join(project, ".worldmap");
    await mkdir(folder, { recursive: true });
    await mkdir(config);
    await writeFile(join(config, "repository.json"), JSON.stringify({
      id: "photo-repo", path: repository, remote: { repository: name, branch: "main" },
    }));
    const { task, phase } = photoPlan();
    task.delivery = delivery;
    task.workspaces[0].repositoryId = "photo-repo";
    task.implementation = [{ workspace: "app", baseCommit }];
    const secondPhase = { id: "message", title: "메시지 전송", file: "worldmap-plan-message.json", dependsOn: [] };
    task.phases.push(secondPhase);
    const bases = [1, 2].map(number => ({ repository: name, number, head: baseCommit, base: baseCommit, baseRef: "main" }));
    const refs = bases.map(({ repository, number }) => ({ repository, number }));
    const issue = { id: "reuse-upload", observation: "메시지 전송 오류 뒤 사진이 다시 올라갑니다.",
      question: "기존 업로드 ID를 쓸까요?", pulls: bases,
      evidence: [{ kind: "source", ...refs[0], path: callerPath, line: callerLine }] };
    const decision = { id: issue.id, behavior: "다시 전송할 때 기존 사진을 씁니다.",
      acceptance: [{ text: "사진을 한 번만 올립니다." }] };
    phase.changes[0].pullRequests = [refs[0]];
    if (delivery === "shared") phase.changes[0].issueDecisions = [decision];
    const mainFile = join(folder, "worldmap-task.json");
    const phaseFile = join(folder, task.phases[0].file);
    const secondFile = join(folder, secondPhase.file);
    const reviewFile = join(folder, "worldmap-pr-review.json");
    const pullState = Object.fromEntries(bases.map(basis => [basis.number, {
      number: basis.number, url: "https://github.com/" + name + "/pull/" + basis.number, state: "MERGED",
      mergedAt: "2026-12-10T00:00:00Z", baseRefName: "main", headRefOid: baseCommit, baseSha: baseCommit,
      mergeCommit: { oid: baseCommit }, reviewDecision: "APPROVED",
    }]));
    await writeFile(join(root, "pulls.json"), JSON.stringify(pullState));
    await writeFile(mainFile, JSON.stringify(task));
    await writeFile(phaseFile, JSON.stringify(phase));
    await writeFile(secondFile, JSON.stringify({ id: secondPhase.id, summary: "기존 사진으로 메시지를 보냅니다.",
      changes: [{ id: "message", reason: "메시지 전송을 재시도합니다.", pullRequests: [refs[1]] }] }));

    const flags = ["--codex-chat", "--tasks-dir", taskRoot];
    let server = await startServer(project, environment, flags);
    after.push(() => server.stop());
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    after.unshift(() => browser.close());
    const page = await browser.newPage({ baseURL: server.url, viewport: { width: 1280, height: 850 } });
    page.setDefaultTimeout(8_000);
    const reviewBase = { schemaVersion: 3, planVersion: "0".repeat(64), reviews: [] };
    const saveIssues = issues => atomicSave(reviewFile, JSON.stringify({ ...reviewBase, issues }));
    if (delivery === "shared") await saveIssues([issue]);
    else await writeFile(reviewFile, "{");

    async function showTask() {
      await page.goto(server.url);
      await showTasks(page);
      await openTask(page, task.title);
    }
    await showTask();
    const preparation = "/api/task-preparation?" + new URLSearchParams({ task: "photo", id: task.id });
    const prepared = await page.request.get(preparation).then(response => response.json());
    reviewBase.planVersion = prepared.planVersion;
    const visible = page.getByRole("tab", { name: "PR 검토" });
    const panel = page.getByRole("tabpanel", { name: "PR 검토" });
    async function openReviewCard() {
      await visible.click();
      await panel.getByRole("heading", { name: issue.question }).waitFor();
      assert.equal(await panel.locator(".task-tab-entry").count(), 1, "모두 병합된 쟁점은 마지막 PR 카드에 남습니다.");
      assert.equal(await panel.getByRole("img", { name: "합의됨" }).count(), delivery === "shared" ? 1 : 0);
    }
    if (delivery === "shared") await openReviewCard();
    const chat = page.locator("#chat-input");
    const send = async text => {
      await page.locator("#chat-main-thread").waitFor();
      const response = page.waitForResponse(response => response.request().method() === "POST" &&
        response.request().postDataJSON()?.text === text);
      await chat.fill(text);
      await chat.press("Enter");
      return response;
    };
    if (delivery === "separate") {
      const response = await send("전체 범위 준비 검증");
      assert.ok(response.ok(), await response.text());
      await page.locator("#chat-messages").getByText("이 작업의 전용 공간을 준비했습니다.").waitFor();
    } else {
      await approveTaskPlan(page, preparation, server.url, prepared.planVersion);
      await page.setViewportSize({ width: 900, height: 800 });
      const chatToggle = page.getByRole("button", { name: "대화", exact: true });
      await page.waitForFunction(() => document.getElementById("chat-toggle").getAttribute("aria-expanded") === "false");
      await chatToggle.click();
      const card = panel.getByRole("article");
      const frame = await card.boundingBox();
      const chatFrame = await page.locator("#chat").boundingBox();
      assert.ok(frame && chatFrame && frame.x + frame.width <= chatFrame.x, "PR 카드가 대화에 가리지 않아야 합니다.");
      await card.getByRole("link", { name: "검토 커밋의 코드" }).click({ trial: true });
      const cardTitle = panel.locator("article > h2");
      await cardTitle.click();
      const unavailable = join(root, "review-instructions-unavailable");
      await writeFile(unavailable, "");
      const denied = await send("강조한 PR 문맥을 확인해 줘.");
      assert.equal(denied.status(), 409);
      assert.match((await denied.json()).error, /PR 문맥을 전달하지 못했습니다/);
      assert.equal(await chat.inputValue(), "강조한 PR 문맥을 확인해 줘.");
      const rejected = denied.request().postDataJSON();
      assert.deepEqual(rejected.reviewContext.issueIds, [issue.id]);
      const foreign = await page.request.post(denied.url(), { headers: { Origin: server.url }, data: {
        ...rejected, reviewContext: { ...rejected.reviewContext, taskId: "다른 작업" },
      } });
      assert.equal(foreign.status(), 409);
      assert.match((await foreign.json()).error, /같은 상위 작업 대화/);
      assert.ok(!(await protocol()).some(event => event.method === "turn/start" && event.text === rejected.text));
      await unlink(unavailable);
      const changedHead = "8".repeat(40);
      await saveIssues([{ ...issue, pulls: [bases[0], { ...bases[1], head: changedHead }],
        evidence: [{ kind: "source", ...refs[1], path: callerPath, line: callerLine }] }]);
      await panel.locator(`a[href*="/blob/${changedHead}/"]`).waitFor();
      assert.equal(await panel.locator("article[data-highlighted]").count(), 0);
      await saveIssues([issue]);
      await panel.locator(`a[href*="/blob/${baseCommit}/"]`).waitFor();
      await cardTitle.click();
      await writeFile(join(root, "record-review-instructions"), "");
    }
    const accepted = await send("단계별 PR 마무리 검증");
    assert.ok(accepted.ok(), await accepted.text());
    const { completion: request } = accepted.request().postDataJSON();
    const pathFor = request => "/api/task-completion?" + new URLSearchParams({ task: "photo", id: task.id, request });
    let check = pathFor(request);
    const waitForStatus = async predicate => {
      const deadline = Date.now() + 16_000;
      let state;
      do {
        const response = await page.request.get(new URL(check, server.url).href);
        state = await response.json();
        if (response.ok() && await predicate(state)) return state;
        await wait(75);
      } while (Date.now() < deadline);
      assert.fail(JSON.stringify(state));
    };
    const retained = () => Promise.all([mainFile, phaseFile, secondFile].map(file => access(file)));
    const pending = state => state.status === "pending" && state.error?.includes("미해결 PR 쟁점");
    if (delivery === "separate") {
      await waitForStatus(state => state.error?.includes("PR 검토 기록을 확인할 수 없습니다"));
      await retained();
      await unlink(reviewFile);
      await restart();
      await waitForStatus(state => state.error?.includes("정리 중 PR 검토 기록이 바뀌었습니다"));
      await retained();
      await saveIssues([issue]);
      await openReviewCard();
    }
    await waitForStatus(pending);
    if (delivery === "shared") {
      const records = await protocol();
      const turn = records.findIndex(event => event.method === "turn/start" && event.text === "단계별 PR 마무리 검증");
      const context = records.slice(0, turn).findLast(event => event.method === "thread/inject_items" &&
        event.threadId === records[turn]?.threadId && event.text?.includes("강조한 PR 문맥 "));
      assert.ok(context);
      const selected = JSON.parse(context.text.split("강조한 PR 문맥 ").at(-1));
      assert.deepEqual(selected.issueIds, [issue.id]);
      await page.setViewportSize({ width: 1280, height: 850 });
    }
    await retained();
    t.diagnostic(`Chrome ${browser.version()}에서 ${delivery} 방식의 병합 뒤 미해결 쟁점과 두 계획이 남았습니다.`);
    if (process.env.WORLDMAP_REVIEW_EVIDENCE) {
      await page.screenshot({ path: join(process.env.WORLDMAP_REVIEW_EVIDENCE, delivery === "shared" ? "lane-9.png" : "lane-9-separate.png") });
    }

    async function restart() {
      await server.stop();
      server = await startServer(project, environment, flags);
      const resuming = page.waitForResponse(response => new URL(response.url()).pathname === "/api/task-completion" &&
        response.request().postDataJSON()?.action === "resume");
      await showTask();
      const resumed = await resuming;
      assert.ok((await resumed.json()).request);
      check = new URL(resumed.url()).pathname + new URL(resumed.url()).search;
    }
    await restart();
    await waitForStatus(pending);
    await retained();
    const stale = state => state.error?.includes("마무리 요청 이후 계획이 바뀌었습니다");
    if (delivery === "shared") {
      await atomicSave(phaseFile, JSON.stringify({ ...phase, summary: "세부 계획을 변경했습니다." }));
      await waitForStatus(stale);
      await retained();
      await atomicSave(phaseFile, JSON.stringify(phase));
    } else {
      for (const workspace of prepared.workspaces) await assert.rejects(access(join(folder, workspace.path)), { code: "ENOENT" });
      phase.changes[0].issueDecisions = [decision];
      await atomicSave(phaseFile, JSON.stringify(phase));
      await waitForStatus(stale);
      await retained();
      await visible.click();
      await panel.getByRole("img", { name: "합의됨" }).waitFor();
      const requestedAgain = await send("단계별 PR 마무리 검증");
      assert.ok(requestedAgain.ok(), await requestedAgain.text());
      check = pathFor(requestedAgain.request().postDataJSON().completion);
      await waitForStatus(pending);
    }

    const proof = { ...issue, verification: {
      result: "pass", criteria: issueCriteria(issue.id, decision, () => undefined),
      pulls: bases.map(basis => ({ ...basis, merge: baseCommit })), evidence: [{ kind: "artifact", path: "checks/retry.json" }],
    } };
    await mkdir(join(folder, "checks"));
    await writeFile(join(folder, "checks", "retry.json"), JSON.stringify({ result: "pass", pulls: proof.verification.pulls }));
    const savesCompletion = state => state.error?.includes("검증용 완료 기록 저장 실패");
    const lateIssue = { ...issue, id: "late-retry-question", question: "추가 재전송 기준을 확인할까요?" };
    if (delivery === "shared") {
      await writeFile(gate, "park-cleaning");
      await saveIssues([proof]);
      try {
        await waitForStatus(() => access(gate + ".entered").then(() => true, () => false));
        await saveIssues([proof, lateIssue]);
      } finally {
        await rm(gate);
      }
      await waitForStatus(pending);
      for (const workspace of prepared.workspaces) await access(join(folder, workspace.path));
      t.diagnostic("공유 작업 공간을 삭제하기 전에 등록된 새 쟁점이 원래 정리를 보류합니다.");
    } else {
      await writeFile(gate, "parent-completed");
      await saveIssues([proof]);
      await waitForStatus(savesCompletion);
      await saveIssues([proof, lateIssue]);
      await waitForStatus(pending);
    }
    await retained();
    const lateDecision = { ...decision, id: lateIssue.id, behavior: "재전송에서도 기존 사진의 상태를 확인합니다." };
    phase.changes[0].issueDecisions.push(lateDecision);
    await atomicSave(phaseFile, JSON.stringify(phase));
    const changedPlan = state => state.error?.includes(delivery === "shared"
      ? "마무리 요청 이후 계획이 바뀌었습니다" : "정리 중 작업 기록이 바뀌었습니다");
    await waitForStatus(changedPlan);
    await restart();
    await waitForStatus(changedPlan);
    await retained();
    const lateDiscussion = await send("상위 대화 검증");
    assert.ok(lateDiscussion.ok(), await lateDiscussion.text());
    await page.locator("#chat-messages").getByText("상위 계획 문맥").waitFor();
    const lateProof = { ...lateIssue, verification: {
      ...proof.verification, criteria: issueCriteria(lateIssue.id, lateDecision, () => undefined),
    } };
    const approvedIssues = [proof, lateProof];
    await writeFile(gate, "parent-completed");
    await saveIssues(approvedIssues);
    const approvedAgain = await send("단계별 PR 마무리 검증");
    assert.ok(approvedAgain.ok(), await approvedAgain.text());
    check = pathFor(approvedAgain.request().postDataJSON().completion);
    await waitForStatus(savesCompletion);
    await retained();
    if (delivery === "shared") {
      for (const workspace of prepared.workspaces) await assert.rejects(access(join(folder, workspace.path)), { code: "ENOENT" });
      t.diagnostic("새 완료 요청이 원래 공유 작업 공간을 정리한 뒤 계획 파일 삭제 전에 대기합니다.");
    }
    await unlink(phaseFile);
    await saveIssues([...approvedIssues, { ...issue, id: "new-unresolved", question: "새 문제를 확인할까요?" }]);
    await restart();
    await waitForStatus(state => state.error?.includes("정리 중 PR 검토 기록이 바뀌었습니다"));
    await access(mainFile);
    await access(secondFile);
    await visible.click();
    await panel.getByRole("heading", { name: "새 문제를 확인할까요?" }).waitFor();
    assert.equal(await panel.getByRole("img", { name: "합의됨" }).count(), 0);
    const discussion = await send("상위 대화 검증");
    assert.ok(discussion.ok(), await discussion.text());
    await page.locator("#chat-messages").getByText("상위 계획 문맥").last().waitFor();
    t.diagnostic("일부 계획만 사라진 상태에서 새 쟁점이 생기면 재시작 뒤 남은 계획이 보존됩니다.");

    await saveIssues(approvedIssues);
    await rm(gate);
    await waitForStatus(state => state.status === "completed");
    await assert.rejects(access(mainFile), { code: "ENOENT" });
    await assert.rejects(access(secondFile), { code: "ENOENT" });
    await access(reviewFile);
  });
}
