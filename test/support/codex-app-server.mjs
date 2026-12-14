import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { access, appendFile, mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { WebSocketServer } from "ws";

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
  const reference = instructions.match(/\(\.\/([a-z-]+\.md)#설명형-계획-파일-입력\)/);
  assert.ok(reference);
  const guide = await readFile(join(project, reference[1]), "utf8");
  assert.match(guide, /설명형 계획 파일 입력/);
  for (const field of ["worldmap-task.json", "schemaVersion", "workspaces", "changes", "review"]) {
    assert.ok(guide.includes(field));
  }
  const tasks = JSON.parse(await readFile(join(project, ".worldmap", "tasks-folder.json"), "utf8")).path;
  assert.equal(tasks, join(root, "tasks"));
  const folder = join(tasks, "photo");
  await mkdir(folder, { recursive: true });
  const phase = {
    id: "check", summary: "파일을 올리기 전에 크기를 확인합니다.",
    changes: [{ id: "photo-size", reason: "업로드 실패를 미리 안내합니다." }],
  };
  const task = { schemaVersion: 2, id: "photo", title: "사진 크기 검사", workspaces: [],
    review: { change: phase.summary,
      approach: { technology: "Swift", method: "용량을 확인합니다.", reason: "업로드 전에 오류를 안내합니다." },
      examples: ["크기가 작은 사진은 업로드합니다."], acceptance: ["한도 초과 사진은 업로드하지 않습니다."] },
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
      const phaseContext = taskPlan?.phases.find(({ id, title, file }) => text.includes(
        `현재 선택한 세부 계획은 ${JSON.stringify(title)} (${JSON.stringify(id)})입니다. 이번 질문을 해석할 때 작업 폴더의 ${JSON.stringify(file)}을 참고하세요.`));
      thread.phaseId = phaseContext?.id;
      if (phaseContext) assert.match(text, /이 단계에 관한 변경을 합의하면 같은 세부 계획 파일에 저장하세요/);
      thread.hasReviewInstructions = true;
      assert.match(text, /설명형 공통 계획은 schemaVersion 2/);
      assert.match(text, /path에는 app처럼 작업 폴더 안에서 해당 저장소의 전용 worktree를 만들 하위 폴더 이름/);
      assert.match(text, /review.examples와 review.acceptance/);
      assert.match(text, /공통 JSON을 한 번에 교체/);
      assert.match(text, /implementation 배열에 실제 수정할 저장소의 작업 공간만/);
      assert.doesNotMatch(text, /currentFlowTarget|project-flow-location/);
      assert.match(text, /자체 검사를 통과했더라도[^\n]*선행 PR[^\n]*status: "hold"/);
      assert.match(text, /선행 PR[^\n]*reason[^\n]*nextAction/);
      if (taskPlan) assert.ok(text.includes(join(thread.cwd, "worldmap-task.json")));
      thread.canReportCompletion = text.includes("[[worldmap-task-completed]]");
      thread.canTrackRemote = text.includes("[[worldmap-remote-finish-ready]]");
      const preparation = /GET (\/api\/task-preparation\?\S+)를 조회합니다[^\n]*계획 버전 ([a-f0-9]{64})을 대조/.exec(text);
      thread.preparation = preparation && { route: preparation[1], planVersion: preparation[2] };
      const scopeInstructions = text.split("\n").find(line => line.startsWith("이번 요청에서 검토한 범위입니다."));
      thread.scopes = scopeInstructions ? JSON.parse(scopeInstructions.slice(scopeInstructions.indexOf("["))) : [];
      if (taskPlan && !phaseContext) {
        assert.match(text, /phases에 연결된 최신 세부 계획 파일을 읽고/);
        assert.match(text, /worldmap-pr-review\.json에서 해당 저장소와 PR 번호/);
        assert.match(text, /세부 계획 파일 하나의 해당 changes\[\]\.issueDecisions에 쟁점 ID/);
        assert.match(text, /확정한 결정들을 한 번에 처리해 달라는 구현 요청/);
      }
      if (thread.cwd !== project) {
        assert.match(text, /changes 항목에 pullRequests 배열/);
        assert.match(text, / phases에 나열된 모든 세부 계획/);
        assert.match(text, /하나라도 병합되지 않았다면 계획과 작업 공간을 보존/);
      }
      await record({ method, threadId: thread.id, ...(await control("record-review-instructions") ? { text } : {}) });
      if (text.includes("강조한 PR 문맥 {") && await control("review-instructions-unavailable")) {
        send({ id, error: { code: -32601, message: "검증용 문맥 전달 오류" } });
      } else respond({});
    } else if (method === "turn/start") {
      const thread = threads[params.threadId];
      assert.ok(thread);
      const keys = ["input", "threadId"];
      if (params.model) keys.push("effort", "model");
      if (thread.cwd === project && params.additionalContext) keys.push("additionalContext");
      assert.deepEqual(Object.keys(params).sort(), keys.sort());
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
      if (text.startsWith("흐름 결과 검증 ")) {
        assert.equal(thread.cwd, project);
        const scenario = text.slice("흐름 결과 검증 ".length);
        const context = params.additionalContext["world-map-flow"];
        assert.equal(context.kind, "application");
        const marker = context.value.match(/\[\[worldmap-flow:([a-f0-9-]{36})\]\]$/);
        assert.ok(marker);
        await record({ method: "flow-start", scenario, requestId: marker[1] });
        const answer = "사진 첨부 요청을 확인했습니다.";
        const start = { repository: "repo", path: "PhotoSample/App/Upload/PhotoUpload.swift", symbol: "prepare(bytes:)", line: 4 };
        const target = { repository: "repo", path: "PhotoSample/Domain/Policy/PhotoSizePolicy.swift", symbol: "acceptsFile(bytes:)", line: 4 };
        let output = { title: "사진 첨부 흐름", start: scenario === "invalid" ? { ...start, path: "../outside.swift" } : start,
          segments: [{ kind: "call", from: start, to: target }] };
        if (scenario === "swift-http") {
          const client = (symbol, line) => ({ repository: "photo-swift", path: "src/PhotoSender.swift", symbol, line });
          const attach = client("attachPhoto(_:)", 3), send = client("sendPhoto(_:)", 6);
          const receive = { repository: "photo-backend", path: "src/routes.ts", symbol: "receivePhoto", line: 3 };
          output = { title: "Swift 사진 첨부와 전송", start: attach, segments: [
            { kind: "call", from: attach, to: send },
            { kind: "request", from: send, to: receive, request: client("URLSession.shared.upload", 11),
              route: { ...receive, symbol: "app.post", line: 4 } },
            { kind: "response", from: receive, to: client("sendPhoto", 11), requestSegment: 1, label: "202 Accepted" },
          ] };
        }
        if (scenario.startsWith("http-")) {
          const client = (symbol, line) => ({ repository: "photo-client", path: "src/photo.ts", symbol, line });
          const backend = (symbol, line) => ({ repository: "photo-backend", path: "src/routes.ts", symbol, line });
          const attach = client("attachPhoto", 1), send = client("sendPhoto", 4);
          const failure = client("handleFailure", 8), retry = client("retryPhoto", 11);
          const receive = backend("receivePhoto", 3);
          const segments = [
            { kind: "call", from: attach, to: send },
            { kind: "request", from: send, to: receive, request: client("fetch", 6), route: backend("app.post", 4) },
            { kind: "response", from: receive, to: send, requestSegment: 1, label: "202 Accepted" },
          ];
          if (scenario === "http-full" || scenario === "http-summary") segments.push(
            { kind: "call", from: send, to: failure, label: "전송 실패" },
            { kind: "call", from: failure, to: retry, label: "재전송" },
            { kind: "call", from: retry, to: send, label: "기존 전송 재사용" },
          );
          output = { title: scenario === "http-full" ? "사진 전송과 재전송" : "사진 전송 성공", start: attach, segments };
          if (scenario === "http-summary") {
            output.title = "사진 전송 요약";
            output.overview = { steps: [
              { location: send, label: "사진 전송" }, { location: receive, label: "접수 성공" },
              { location: failure, label: "실패" }, { location: retry, label: "재전송" },
            ], links: [{ segments: [1], label: "POST /images" },
              { segments: [3], label: "일시 실패" }, { segments: [3], label: "입력 오류" }, { segments: [4] },
              { segments: [5], label: "기존 전송 재사용" }] };
          }
          if (scenario === "http-summary-retry" || scenario === "http-summary-retry-warning") {
            output = { title: "재전송 질문", start: retry, segments: [{ kind: "call", from: retry, to: send }],
              overview: { followUp: true, steps: [{ location: retry, label: "재전송" }, { location: send, label: "사진 전송" }],
                links: [{ segments: [0], label: "기존 전송 재사용", focus: true }] } };
            if (scenario === "http-summary-retry-warning") {
              output.segments.push({ kind: "call", from: send, to: client("missingHandler", 4) });
            }
          }
        }
        const result = JSON.stringify(output);
        const item = { id: turn.id + "-answer", type: "agentMessage", phase: "final_answer",
          text: answer + "\n" + (scenario === "foreign" ? "[[worldmap-flow:00000000-0000-4000-8000-000000000000]]" : marker[0]) + "\n" + result };
        if (scenario === "explanation") {
          await complete(thread, turn, answer);
          return;
        }
        const sendItem = () => notify("item/completed", { ...turnParams, item });
        const finish = async () => {
          turn.status = scenario === "cancelled" ? "interrupted" : "completed";
          await writeFile(storage, JSON.stringify(threads));
          notify("turn/completed", { threadId: thread.id, turn });
        };
        notify("item/agentMessage/delta", { ...turnParams, itemId: item.id, delta: answer });
        if (scenario === "result-first") {
          notify("item/agentMessage/delta", { ...turnParams, itemId: item.id, delta: "\n[[worldmap-f" });
          notify("item/agentMessage/delta", { ...turnParams, itemId: item.id, delta: item.text.slice(answer.length + 13) });
          sendItem();
        } else if (scenario === "completion-first" || scenario === "superseded" || scenario === "http-delayed") {
          await finish();
        } else {
          turn.items.push(item);
          await finish();
          return;
        }
        await record({ method: "flow-half", scenario });
        const release = async () => {
          const deadline = Date.now() + 8_000;
          while (!await control("release-" + scenario) && Date.now() < deadline) await wait(25);
          assert.ok(await control("release-" + scenario));
          turn.items.push(item);
          if (scenario === "result-first") await finish();
          sendItem();
          sendItem();
          await record({ method: "flow-released", scenario });
        };
        void release().catch(error => {
          process.stderr.write(String(error));
          process.exit(1);
        });
        return;
      }
      if (text === "상위 대화 검증") {
        assert.equal(thread.phaseId, undefined);
        await complete(thread, turn, "상위 계획 문맥");
        return;
      }
      if (text.startsWith("선택 단계 검증 ")) {
        assert.equal(thread.phaseId, text.slice("선택 단계 검증 ".length));
        await record({ method: "phase-context", threadId: thread.id, phaseId: thread.phaseId });
        const reply = () => complete(thread, turn, `검증한 단계 ${thread.phaseId}`);
        if (thread.phaseId === "limit") {
          const waitForRelease = async () => {
            const deadline = Date.now() + 8_000;
            while (!await control("release-phase-reply") && Date.now() < deadline) await wait(25);
            assert.ok(await control("release-phase-reply"));
            await reply();
            await record({ method: "phase-reply", phaseId: thread.phaseId });
          };
          void waitForRelease().catch(error => {
            process.stderr.write(String(error));
            process.exit(1);
          });
        } else await reply();
        return;
      }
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
      if (text === "이 변경을 이제 코드에 반영해 줘." || text === "전체 범위 준비 검증" || text.startsWith("범위 구현 검증 ")) {
        const requested = text.startsWith("범위 구현 검증 ") ? text.slice("범위 구현 검증 ".length) : undefined;
        const phase = requested === "전체" ? null : requested;
        const scope = requested === undefined ? thread.preparation : thread.scopes.find(scope => scope.phase === phase);
        assert.ok(scope);
        const { route, planVersion } = scope;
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
        const response = await fetch(url, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
          body: JSON.stringify({ planVersion }) });
        if (response.status === 409 && requested !== undefined) {
          const { error } = await response.json();
          await complete(thread, turn, error);
          return;
        }
        assert.equal(response.status, 202);
        const deadline = Date.now() + 5_000;
        current = await view();
        while (current.status === "preparing" && Date.now() < deadline) {
          await wait(40);
          current = await view();
        }
        if (current.status === "failed") {
          await complete(thread, turn, current.error);
          return;
        }
        assert.equal(current.status, "ready");
        await record({ method: "implementation-prepared", threadId: thread.id, planVersion,
          executedPhase: phase, conversationPhase: thread.phaseId });
        if (requested !== undefined) {
          const task = JSON.parse(await readFile(join(thread.cwd, "worldmap-task.json"), "utf8"));
          const selected = phase === null ? task.phases : task.phases.filter(entry => entry.id === phase);
          const workspace = join(thread.cwd, current.workspaces[0].path);
          for (const entry of selected) {
            const plan = JSON.parse(await readFile(join(thread.cwd, entry.file), "utf8"));
            await writeFile(join(workspace, "verified-" + entry.id), plan.summary);
          }
          if (phase === "limit" && !await control("release-implementation")) {
            const message = { id: turn.id + "-working", type: "agentMessage", phase: "commentary", text: "첫 단계 실행 중" };
            turn.items.push(message);
            notify("item/completed", { ...turnParams, item: message });
            const release = async () => {
              const deadline = Date.now() + 8_000;
              while (!await control("release-implementation") && Date.now() < deadline) await wait(25);
              assert.ok(await control("release-implementation"));
              await complete(thread, turn, "첫 단계 구현 확인");
            };
            void release().catch(error => { process.stderr.write(String(error)); process.exit(1); });
            return;
          }
          await complete(thread, turn, requested + " 구현 확인");
          return;
        }
        await complete(thread, turn, "이 작업의 전용 공간을 준비했습니다.");
        return;
      }
      if (text === "단계별 PR 마무리 검증") {
        assert.ok(thread.canTrackRemote && dirname(thread.cwd) === join(root, "tasks"));
        await complete(thread, turn, "단계별 PR의 병합 확인을 요청했습니다.\n\n[[worldmap-remote-finish-ready]]");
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
      } else if (thread.cwd === project) {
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
