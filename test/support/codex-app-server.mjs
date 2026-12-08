import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { access, appendFile, mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { taskFlowRequestPath } from "../../dist/current-flow.js";

const [app, option, listen] = process.argv.slice(2);
assert.equal(app, "app-server");
assert.equal(option, "--listen");
assert.ok(listen === "stdio://" || listen.startsWith("unix://"));
const control = (name) => access(join(root, name)).then(() => true, () => false);
const root = await realpath(process.env.WORLDMAP_CHAT_FIXTURE_ROOT);
const project = process.cwd();
assert.equal(project, join(root, "project"));
const events = join(root, "codex-events.jsonl");
const storage = join(root, "codex-threads.json");
const threads = JSON.parse(await readFile(storage, "utf8").catch((error) => {
  if (error.code !== "ENOENT") throw error;
  return "{}";
}));
const clients = new Set();
const notify = (method, params) => {
  for (const client of clients) if (client.initialized) client.send({ method, params });
};
let failedHistory = false;
const approvals = new Map();

async function record(value) {
  await appendFile(events, JSON.stringify(value) + "\n");
}

async function savePlan() {
  const instructions = await readFile(join(project, "AGENTS.md"), "utf8");
  const reference = instructions.match(/\(\.\/([a-z-]+\.md)#첫-미리보기의-버전-1-파일-입력\)/);
  assert.ok(reference);
  const guide = await readFile(join(project, reference[1]), "utf8");
  assert.match(guide, /첫 미리보기의 버전 1 파일 입력/);
  for (const field of ["worldmap-task.json", "schemaVersion", "workspaces", "changes", "changesExistingBehavior"]) {
    assert.ok(guide.includes(field));
  }
  const tasks = JSON.parse(await readFile(join(project, ".worldmap", "tasks-folder.json"), "utf8")).path;
  assert.equal(tasks, join(root, "tasks"));
  const folder = join(tasks, "photo");
  await mkdir(folder, { recursive: true });
  const phase = {
    id: "check", summary: "파일을 올리기 전에 크기를 확인합니다.",
    steps: [{ id: "size", label: "크기 검사" }, { id: "error", label: "오류 안내" }],
    links: [
      { id: "check", from: "select", to: "size" },
      { id: "ok", from: "size", to: "upload", condition: "기준 이내" },
      { id: "large", from: "size", to: "error", condition: "기준 초과" },
    ],
    changes: [{ id: "photo-size", reason: "업로드 실패를 미리 안내합니다.", effects: [
      ...["size", "error"].map((id) => ({ operation: "add", entity: "step", id })),
      ...["check", "ok", "large"].map((id) => ({ operation: "add", entity: "link", id })),
    ] }],
  };
  const task = { schemaVersion: 1, id: "photo", title: "사진 크기 검사", changesExistingBehavior: true, workspaces: [],
    initial: { entry: "select", steps: [{ id: "select", label: "사진 선택" }, { id: "upload", label: "업로드" }] },
    phases: [{ id: "check", title: "검사 추가", file: "worldmap-plan-check.json" }],
  };
  await writeFile(join(folder, "worldmap-plan-check.json"), JSON.stringify(phase));
  await writeFile(join(folder, "worldmap-task.json"), JSON.stringify(task));
}

async function complete(thread, turn, text, status = "completed") {
  const params = { threadId: thread.id, turnId: turn.id };
  const item = { id: `${turn.id}-answer`, type: "agentMessage", phase: "final_answer", text };
  turn.items.push(item);
  turn.status = status;
  turn.durationMs = 3_000;
  turn.completedAt = Math.floor(Date.now() / 1_000);
  notify("item/agentMessage/delta", { ...params, itemId: item.id, delta: text });
  notify("item/completed", { ...params, item });
  await writeFile(storage, JSON.stringify(threads));
  notify("turn/completed", { threadId: thread.id, turn });
}

async function handle(line, client) {
  const { send } = client;
  const request = JSON.parse(line);
  const { id, method, params } = request;
  const respond = (result) => send({ id, result });
  if (method === "initialize") {
    assert.equal(client.handshake, false);
    assert.equal(params.clientInfo.name, "world_map");
    client.handshake = true;
    respond({ userAgent: "검증용 App Server" });
  } else if (method === "initialized") {
    assert.equal(client.handshake, true);
    client.initialized = true;
  } else {
    assert.equal(client.initialized, true);
    if (!method && approvals.has(id)) {
      const { thread, turn, writePlan, scenario } = approvals.get(id);
      approvals.delete(id);
      if (scenario) {
        await record({ method: "approval-scenario", threadId: thread.id, result: request.result });
        assert.deepEqual(request.result, scenario.response);
        notify("serverRequest/resolved", { threadId: thread.id, requestId: id });
        if (scenario.failedRule) notify("warning", { threadId: thread.id, message: "Failed to apply network policy amendment: fixture" });
        await complete(thread, turn, "합성 승인 응답을 확인했습니다.");
        return;
      }
      await record({ method: "approval", threadId: thread.id, decision: request.result.decision });
      notify("serverRequest/resolved", { threadId: thread.id, requestId: id });
      assert.equal(request.result.decision, "accept");
      if (writePlan) await savePlan();
      await complete(thread, turn, writePlan ? "사진 크기 검사 계획을 저장했습니다." : "추가 승인 요청을 확인했습니다.");
    } else if (method === "thread/start" || method === "thread/resume") {
      assert.ok(params.cwd === project || dirname(params.cwd) === join(root, "tasks"));
      assert.deepEqual(Object.keys(params).sort(), (method === "thread/start" ? ["cwd"] : ["cwd", "excludeTurns", "threadId"]));
      if (method === "thread/resume" && params.cwd !== project && await control("resume-fail")) {
        await record({ method, threadId: params.threadId, refused: true });
        send({ id, error: { code: -32602, message: "검증용 대화 재개 실패" } });
        return;
      }
      let thread = threads[params.threadId];
      if (method === "thread/start") {
        const threadId = `thread-${Object.keys(threads).length + 1}`;
        thread = threads[threadId] = { id: threadId, cwd: params.cwd, turns: [] };
        await writeFile(storage, JSON.stringify(threads));
      }
      assert.ok(thread);
      assert.equal(thread.cwd, params.cwd);
      await record({ method, threadId: thread.id, cwd: relative(root, thread.cwd) });
      const running = thread.turns.at(-1)?.status === "inProgress";
      if (method === "thread/resume") {
        for (const approval of approvals.values()) {
          if (approval.thread.id === thread.id) send(approval.request);
        }
      }
      respond({ thread: { id: thread.id, cwd: thread.cwd, status: { type: running ? "active" : "idle" } }, modelProvider: "openai",
        model: thread.model ?? "gpt-6-luna", reasoningEffort: thread.effort ?? "medium",
        ...(await control("permission-fixture") ? { activePermissionProfile: { id: thread.profile ?? ":workspace" },
          approvalPolicy: thread.approvalPolicy ?? "on-request", approvalsReviewer: thread.approvalsReviewer ?? "user" } : {}) });
    } else if (method === "account/rateLimits/read") {
      respond({ rateLimits: { limitId: "codex",
        primary: { windowDurationMins: 300, usedPercent: 23, resetsAt: 1_900_000_000 },
        secondary: { windowDurationMins: 10080, usedPercent: 57, resetsAt: 1_900_000_000 },
      } });
    } else if (method === "model/list") {
      assert.equal(params.modelProvider, "openai");
      respond({ data: [
        { model: "gpt-6-luna", displayName: "GPT-6-Luna", defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "medium" }] },
        { model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", defaultReasoningEffort: "medium",
          supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "xhigh" }] },
        { model: "hidden", hidden: true },
      ], nextCursor: null });
    } else if (method === "configRequirements/read") {
      respond({ requirements: await control("restrict-permission-modes") ?
        { allowedApprovalPolicies: ["on-request"], allowedApprovalsReviewers: ["user"] } : null });
    } else if (method === "experimentalFeature/list") {
      assert.ok(threads[params.threadId]);
      respond(params.cursor ? { data: [{ name: "guardian_approval", enabled: true }], nextCursor: null } :
        { data: [], nextCursor: "guardian" });
    } else if (method === "permissionProfile/list") {
      if (!await control("permission-fixture")) {
        send({ id, error: { code: -32601, message: "검증용 권한 프로필 미지원" } });
        return;
      }
      assert.ok(Object.values(threads).some(thread => thread.cwd === params.cwd));
      respond(params.cursor ? { data: [{ id: "managed-blocked", description: null, allowed: false }], nextCursor: null }
        : { data: [{ id: ":workspace", description: null, allowed: true }, { id: ":danger-full-access", description: null, allowed: true },
          { id: ":read-only", description: null, allowed: true }], nextCursor: "other" });
    } else if (method === "thread/settings/update") {
      const thread = threads[params.threadId];
      assert.ok(thread);
      assert.ok([":read-only", ":workspace", ":danger-full-access"].includes(params.permissions));
      await record({ method, ...params });
      if (await control("reject-permission-update")) {
        send({ id, error: { code: -32602, message: "검증용 정책 거절" } });
        return;
      }
      respond({});
      while (await control("hold-permission-update")) await wait(10);
      thread.profile = params.permissions;
      thread.approvalPolicy = params.approvalPolicy ?? thread.approvalPolicy ?? "on-request";
      thread.approvalsReviewer = params.approvalsReviewer ?? thread.approvalsReviewer ?? "user";
      await writeFile(storage, JSON.stringify(threads));
      notify("thread/settings/updated", { threadId: thread.id, threadSettings: { activePermissionProfile: { id: thread.profile },
        approvalPolicy: thread.approvalPolicy, approvalsReviewer: thread.approvalsReviewer } });
    } else if (method === "thread/loaded/list") {
      respond({ data: Object.keys(threads) });
    } else if (method === "thread/read") {
      const thread = threads[params.threadId];
      const running = thread.turns.at(-1)?.status === "inProgress";
      respond({ thread: { id: thread.id, status: { type: running ? "active" : "idle" } } });
    } else if (method === "thread/turns/list") {
      const thread = threads[params.threadId];
      assert.ok(thread);
      assert.equal(params.itemsView, "full");
      await record({ method, threadId: thread.id });
      if (!failedHistory && await control("history-once")) {
        failedHistory = true;
        send({ id, error: { code: -32000, message: "검증용 이력 조회 오류" } });
      } else respond({ data: [...thread.turns].reverse(), nextCursor: null });
    } else if (method === "thread/inject_items") {
      const thread = threads[params.threadId];
      assert.ok(thread.cwd === project || dirname(thread.cwd) === join(root, "tasks"));
      const [{ type, role, content }] = params.items;
      assert.equal(type, "message");
      assert.equal(role, "developer");
      const [{ type: contentType, text }] = content;
      assert.equal(contentType, "input_text");
      assert.match(text, /자연어로 실제 동작과 결과부터 설명/);
      assert.match(text, /진행 메시지의 첫 줄을 '작업 제목: 사진 업로드 계획 오류 확인'/);
      assert.match(text, /기준값과 단위, 경계값/);
      assert.match(text, /파일 경로와 함수명은 사용자가 코드 위치를 요청했거나/);
      const taskPlan = thread.cwd === project ? undefined
        : JSON.parse(await readFile(join(thread.cwd, "worldmap-task.json"), "utf8"));
      thread.hasReviewInstructions = !taskPlan || taskPlan.schemaVersion === 2;
      if (thread.hasReviewInstructions) {
        assert.match(text, /설명형 공통 계획은 schemaVersion 2/);
        assert.match(text, /path에는 app처럼 작업 폴더 안에서 해당 저장소의 전용 worktree를 만들 하위 폴더 이름/);
        assert.match(text, /review.examples와 review.acceptance/);
        assert.match(text, /공통 JSON을 한 번에 교체/);
        if (taskPlan) assert.ok(text.includes(join(thread.cwd, "worldmap-task.json")));
      } else {
        assert.match(text, /detailFlow가 가리키는 detailFlows 항목에 id, entry, steps, links/);
        assert.match(text, /공통 계획의 detailFlows는 initial 안에, 세부 계획의 detailFlows는 파일 최상위/);
        assert.match(text, /execution의 mode에 serial 또는 parallel/);
      }
      assert.match(text, /implementation 배열에 실제 수정할 저장소의 작업 공간만 \{workspace, baseCommit\}/);
      const includesFlow = text.includes("task, workspace, file, declaration");
      thread.flowLocation = undefined;
      if (includesFlow) {
        assert.notEqual(thread.cwd, project);
        assert.match(text, /workspaces.*시작 함수/);
        thread.flowLocation = taskFlowRequestPath(project, taskPlan.id);
        assert.ok(text.includes(JSON.stringify(thread.flowLocation)));
        thread.explicitFlowRequest = text.includes("그래프 표시를 명시적으로 요청한 경우에만");
      } else if (thread.cwd !== project) assert.match(text, /기존 코드의 실제 그래프가 필요하면 전체 지도/);
      const includesProjectFlow = text.includes("request, repository, file, declaration");
      if (includesProjectFlow) {
        assert.equal(thread.cwd, project);
        assert.match(text, /그래프 표시를 명시적으로 요청한 경우에만/);
        thread.projectFlowLocation = join(project, ".worldmap", "project-flow-location.json");
        assert.ok(text.includes(JSON.stringify(thread.projectFlowLocation)));
      }
      thread.canReportCompletion = text.includes("[[worldmap-task-completed]]");
      thread.canTrackRemote = text.includes("[[worldmap-remote-finish-ready]]");
      const preparation = /GET (\/api\/task-preparation\?\S+)를 조회합니다[^\n]*계획 버전 ([a-f0-9]{64})을 대조/.exec(text);
      thread.preparation = preparation && { route: preparation[1], planVersion: preparation[2] };
      if (thread.cwd !== project) {
        assert.match(text, /changes 항목에 pullRequests 배열/);
        assert.match(text, / phases에 나열된 모든 세부 계획/);
        assert.match(text, /하나라도 병합되지 않았다면 계획과 작업 공간을 보존/);
      }
      await record({ method, threadId: thread.id, includesFlow, includesProjectFlow });
      respond({});
    } else if (method === "turn/start") {
      const keys = Object.keys(params).sort();
      assert.deepEqual(keys, params.model ? ["effort", "input", "model", "threadId"] : ["input", "threadId"]);
      const thread = threads[params.threadId];
      assert.ok(thread);
      const turn = { id: `${thread.id}-turn-${thread.turns.length + 1}`, status: "inProgress", items: [],
        startedAt: Math.floor(Date.now() / 1_000) - 2 };
      thread.turns.push(turn);
      const text = params.input[0].text;
      assert.equal(params.input[0].type, "text");
      const turnParams = { threadId: thread.id, turnId: turn.id };
      if (params.model) {
        thread.model = params.model;
        thread.effort = params.effort;
      }
      await record({ method, threadId: thread.id, text, model: params.model, effort: params.effort });
      respond({ turn });
      notify("turn/started", { threadId: thread.id, turn });
      const user = { id: `${turn.id}-user`, type: "userMessage", content: params.input };
      turn.items.push(user);
      notify("item/completed", { ...turnParams, item: user });
      notify("thread/tokenUsage/updated", { ...turnParams, tokenUsage: { modelContextWindow: 1_000, last: { totalTokens: 250 } } });
      if (text === "검색 입력 개선 계획을 작성해 줘.") {
        assert.equal(thread.cwd, project);
        assert.ok(thread.hasReviewInstructions);
        const folder = join(root, "tasks", "search");
        const baseCommit = (await readFile(join(root, "review-base-commit"), "utf8")).trim();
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
        await complete(thread, turn, "검색 입력 개선 계획을 작성했습니다.");
        return;
      }
      if (text === "검색 대기를 300ms에서 500ms로 바꿔줘.") {
        assert.equal(thread.cwd, join(root, "tasks", "search"));
        assert.ok(thread.hasReviewInstructions);
        const path = join(thread.cwd, "worldmap-task.json");
        const contents = await readFile(path, "utf8");
        const plan = JSON.parse(contents);
        plan.review.approach.method = "마지막 입력 뒤 `500ms`를 기다립니다.";
        for (const option of plan.review.approach.alternatives ?? []) option.intent = option.intent.replace("300ms", "500ms");
        plan.review.examples = ["고양이까지 입력하면 500ms 뒤에 한 번 검색합니다."];
        plan.review.acceptance = ["500ms 안에 연속 입력하면 마지막 검색어만 요청합니다."];
        const temporary = path + ".tmp";
        await writeFile(temporary, JSON.stringify(plan));
        await rename(temporary, path);
        await complete(thread, turn, "검색 대기를 500ms로 바꿨습니다.");
        return;
      }
      if (text === "검토 전 구현 승인 확인") {
        assert.ok(thread.hasReviewInstructions);
        assert.equal(thread.preparation, null);
        await complete(thread, turn, "가운데에서 최신 계획을 검토해 주세요.");
        return;
      }
      if (text === "이 변경을 이제 코드에 반영해 줘.") {
        assert.ok(thread.preparation);
        const { route, planVersion } = thread.preparation;
        const port = (await readFile(join(project, ".worldmap", "browser-port"), "utf8")).trim();
        const origin = `http://127.0.0.1:${port}`;
        const url = origin + route;
        const view = async () => {
          const response = await fetch(url);
          assert.equal(response.status, 200);
          return response.json();
        };
        let current = await view();
        assert.equal(current.planVersion, planVersion);
        if (current.status !== "ready") {
          const response = await fetch(url, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
            body: JSON.stringify({ planVersion }) });
          assert.equal(response.status, 202);
          const deadline = Date.now() + 5_000;
          current = await view();
          while (current.status === "preparing" && Date.now() < deadline) {
            await wait(40);
            current = await view();
          }
        }
        if (current.status === "failed") {
          await complete(thread, turn, current.error);
          return;
        }
        assert.equal(current.status, "ready");
        await record({ method: "implementation-prepared", threadId: thread.id, planVersion });
        await complete(thread, turn, "이 작업의 전용 공간을 준비했습니다.");
        return;
      }
      if (text === "커밋하고 푸시해서 PR 열어 줘") {
        assert.ok(thread.canTrackRemote && dirname(thread.cwd) === join(root, "tasks"));
        const task = JSON.parse(await readFile(join(thread.cwd, "worldmap-task.json"), "utf8"));
        const path = join(thread.cwd, task.phases[0].file);
        const phase = JSON.parse(await readFile(path, "utf8"));
        assert.equal(phase.changes.length, 2);
        for (const [index, change] of phase.changes.entries()) {
          change.pullRequests = [{ repository: "worldmap-fixture/photos", number: index + 1 }];
        }
        await writeFile(path, JSON.stringify(phase));
        await complete(thread, turn, "검증용 PR 두 건을 계획에 연결했습니다.\n\n[[worldmap-remote-finish-ready]]");
        return;
      }
      if (text === "원격 마무리 대기 중 A 계획 검토") {
        const deadline = Date.now() + 17_000;
        while (!await control("release-review") && Date.now() < deadline) await wait(50);
        assert.ok(await control("release-review"));
        await access(join(thread.cwd, "worldmap-task.json"));
        await complete(thread, turn, "A 계획을 검토했습니다.");
        return;
      }
      if (text === "검증 완료 신호만" || text === "검증 병합과 정리") {
        assert.ok(thread.canReportCompletion && dirname(thread.cwd) === join(root, "tasks"));
        if (text === "검증 병합과 정리") {
          const deadline = Date.now() + 10_000;
          while (!await control("finish-task") && Date.now() < deadline) await wait(25);
          assert.ok(await control("finish-task"));
          const taskId = JSON.parse(await readFile(join(thread.cwd, "worldmap-task.json"), "utf8")).id;
          const binding = createHash("sha256").update(taskId).digest("hex");
          await unlink(join(thread.cwd, `worldmap-codex-${binding}.json`));
          await unlink(join(thread.cwd, "worldmap-plan-check.json"));
          await unlink(join(thread.cwd, "worldmap-task.json"));
        }
        await complete(thread, turn, "검증용 완료 응답입니다.\n\n[[worldmap-task-completed]]");
        return;
      }
      if (text.startsWith("검증 승인 ")) {
        const scenarios = JSON.parse(await readFile(join(root, "approval-scenarios.json"), "utf8"));
        const scenario = scenarios[text.slice("검증 승인 ".length)];
        assert.ok(scenario);
        const requestId = randomUUID();
        const approval = { id: requestId, method: scenario.method, params: {
          ...turnParams, itemId: `${turn.id}-approval`, cwd: thread.cwd, ...scenario.params,
        } };
        approvals.set(requestId, { thread, turn, request: approval, scenario });
        send(approval);
        return;
      }
      if (text === "검증 현재 권한") {
        await complete(thread, turn, `요청에 적용한 권한 ${thread.profile ?? ":workspace"} ${thread.approvalPolicy ?? "on-request"} ${thread.approvalsReviewer ?? "user"}`);
        return;
      }
      const projectFlowQuestion = text === "사진 업로드 흐름을 그래프로 보여 줘." || text === "사진 업로드는 어떻게 동작해?";
      const dispatchFlow = /^배송 검증을 (Swift|TypeScript|JavaScript) 핵심 흐름으로 보여 줘\.$/.exec(text);
      if (thread.cwd === project && text === "다음 승인 요청을 확인해 줘.") {
        const requestId = 101;
        assert.ok(!approvals.has(requestId));
        const item = { id: `${turn.id}-command`, type: "commandExecution",
          command: "사진 검사 계획의 작업 공간 상대 경로 보정\n" + "합성 계획 JSON 항목\n".repeat(130) };
        turn.items.push(item);
        notify("item/started", { ...turnParams, item });
        const request = { id: requestId, method: "item/commandExecution/requestApproval", params: {
          ...turnParams, itemId: item.id, reason: "사진 검사 계획의 작업 공간 경로를 상대 경로로 보정합니다.",
          command: item.command, cwd: project,
          availableDecisions: ["acceptForSession", "decline", "accept",
            { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["node", "합성 경로 보정"] } }, "cancel"],
        } };
        approvals.set(requestId, { thread, turn, writePlan: false, request });
        send(request);
      } else if (thread.cwd === project && dispatchFlow) {
        assert.ok(thread.projectFlowLocation);
        const registry = JSON.parse(await readFile(join(project, ".worldmap", "repository.json"), "utf8"));
        const { id, path } = registry.repositories?.[0] ?? registry;
        const extension = { Swift: "swift", TypeScript: "ts", JavaScript: "js" }[dispatchFlow[1]];
        const file = "Dispatch." + extension;
        assert.match(await readFile(join(path, file), "utf8"), /static (func |async )submit/);
        const declaration = extension === "swift" ? "Dispatch.submit(_:)" : "Dispatch.submit";
        const temporary = thread.projectFlowLocation + ".tmp";
        await writeFile(temporary, JSON.stringify({ request: randomUUID(), repository: id, file, declaration }));
        await rename(temporary, thread.projectFlowLocation);
        await complete(thread, turn, "배송 검증의 핵심 흐름을 요청했습니다.");
      } else if (thread.cwd === project && !projectFlowQuestion) {
        const itemId = `${turn.id}-files`;
        notify("item/agentMessage/delta", { ...turnParams, itemId: `${turn.id}-answer`, delta: "계획 파일 작성에 승인이 필요합니다." });
        const item = { id: itemId, type: "fileChange", changes: [
          { path: join(root, "tasks", "photo", "worldmap-task.json") },
          { path: join(root, "tasks", "photo", "worldmap-plan-check.json") },
        ] };
        turn.items.push(item);
        notify("item/started", { ...turnParams, item });
        const requestId = 101;
        assert.ok(!approvals.has(requestId));
        const request = { id: requestId, method: "item/fileChange/requestApproval", params: {
          ...turnParams, itemId, reason: `사진 크기 검사 계획 저장\n${"검증용 긴 승인 내용\n".repeat(130)}`,
          availableDecisions: ["accept", "decline"],
        } };
        approvals.set(requestId, { thread, turn, writePlan: thread.turns.length === 1, request });
        send(request);
      } else if (thread.cwd === project && projectFlowQuestion) {
        assert.ok(thread.projectFlowLocation);
        const registration = JSON.parse(await readFile(join(project, ".worldmap", "repository.json"), "utf8"));
        const { id, path } = registration.repositories?.[0] ?? registration;
        const file = "Media/Photos.swift";
        const source = await readFile(join(path, file), "utf8");
        assert.match(source, /static func uploadPhoto\(sourceURL:/);
        if (text === "사진 업로드 흐름을 그래프로 보여 줘.") {
          const temporary = thread.projectFlowLocation + ".tmp";
          await writeFile(temporary, JSON.stringify({
            request: randomUUID(), repository: id, file, declaration: "Photos.uploadPhoto(sourceURL:)",
          }));
          await rename(temporary, thread.projectFlowLocation);
          await complete(thread, turn, "사진 업로드의 핵심 흐름을 요청했습니다.");
        } else await complete(thread, turn, "파일 크기를 확인한 뒤 사진을 업로드합니다.");
      } else if (text === "지금 코드에서 사진 용량이 한도를 넘으면 어떻게 돼?" ||
          text === "그 흐름을 그래프로 보여 줘.") {
        if (!thread.flowLocation && text === "그 흐름을 그래프로 보여 줘.") {
          await complete(thread, turn, "기존 코드의 그래프는 전체 지도에서 확인해 주세요.");
          return;
        }
        assert.ok(thread.flowLocation);
        const plan = JSON.parse(await readFile(join(thread.cwd, "worldmap-task.json"), "utf8"));
        const workspace = plan.workspaces.find(({ id }) => id === "app");
        const file = "Sources/PhotoUpload.swift";
        const source = await readFile(join(thread.cwd, workspace.path, file), "utf8");
        assert.match(source, /static func send\(bytes: Int\)/);
        const showGraph = text === "그 흐름을 그래프로 보여 줘." || !thread.explicitFlowRequest;
        if (showGraph) {
          const temporary = thread.flowLocation + ".tmp";
          await writeFile(temporary, JSON.stringify({
            task: plan.id, workspace: workspace.id, file, declaration: "PhotoUpload.send(bytes:)", request: randomUUID(),
          }));
          await rename(temporary, thread.flowLocation);
        }
        await complete(thread, turn, text === "그 흐름을 그래프로 보여 줘."
          ? "중앙에 현재 구현 흐름을 표시했습니다." : "현재 코드는 사진을 선택한 뒤 업로드합니다.");
      } else {
        const command = { id: `${turn.id}-read`, type: "commandExecution", command: "검증용 파일 읽기",
          commandActions: [{ type: "read" }] };
        const commentary = { id: `${turn.id}-progress`, type: "agentMessage", phase: "commentary",
          text: "작업 제목: 사진 크기 검사 계획 확인\n두 번째 줄의 상세 진행" };
        notify("item/started", { ...turnParams, item: { ...commentary, text: "" } });
        notify("item/agentMessage/delta", { ...turnParams, itemId: commentary.id, delta: commentary.text });
        notify("item/completed", { ...turnParams, item: commentary });
        notify("item/started", { ...turnParams, item: command });
        await wait(1_250);
        const completed = { ...command, aggregatedOutput: "검증용 출력\n".repeat(140) };
        turn.items.push(commentary, completed);
        notify("item/completed", { ...turnParams, item: completed });
        const task = JSON.parse(await readFile(join(thread.cwd, "worldmap-task.json"), "utf8"));
        await complete(thread, turn, `이 작업의 공통 계획은 ${task.title}입니다.`);
      }
    } else {
      send({ id, error: { code: -32601, message: "지원하지 않는 검증 요청입니다." } });
    }
  }
}


if (listen === "stdio://") {
  const client = { send: data => process.stdout.write(JSON.stringify(data) + "\n"), initialized: false, handshake: false };
  clients.add(client);
  for await (const line of createInterface({ input: process.stdin })) await handle(line, client);
} else {
  const server = new WebSocketServer({ noServer: true });
  const { createServer } = await import("node:http");
  const listener = createServer();
  listener.on("upgrade", (request, socket, buffer) => {
    server.handleUpgrade(request, socket, buffer, connection => server.emit("connection", connection));
  });
  server.on("connection", socket => {
    const client = {
      send: data => { if (socket.readyState === 1) socket.send(JSON.stringify(data)); },
      initialized: false, handshake: false,
    };
    clients.add(client);
    let queue = Promise.resolve();
    socket.on("message", data => {
      queue = queue.then(() => handle(String(data), client));
      void queue.catch(error => { process.stderr.write(String(error)); process.exit(1); });
    });
    socket.on("close", () => clients.delete(client));
  });
  listener.listen(listen.slice("unix://".length));
  process.once("SIGTERM", () => {
    for (const socket of server.clients) socket.terminate();
    listener.close(() => process.exit(0));
  });
  await record({ method: "app-start", pid: process.pid });
}
