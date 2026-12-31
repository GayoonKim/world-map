import type { PhaseScope, TaskPreview } from "./plan.js";

export const mapViewLeaseMilliseconds = 12_000;

export function selectedChecks(preview: TaskPreview, phaseId?: string) {
  return phaseId === undefined ? preview.jointChecks : preview.jointChecks?.filter(check => check.phaseIds.includes(phaseId));
}

export function phaseLocations(phase: PhaseScope, registered: ReadonlySet<string> | ReadonlyMap<string, string>) {
  const locations = new Set(phase.repositoryIds.map(id => registered.has(id) ? id : ""));
  if (!locations.size) locations.add("");
  return locations;
}

const identifier = { type: "string", minLength: 1 };
const strings = { type: "array", items: identifier };
const approach = { type: "object", required: ["technology", "method", "reason"], properties: {
  technology: identifier, method: identifier, reason: identifier,
} };
const tests = { type: "array", items: { type: "object", required: ["name", "steps", "expected"], properties: {
  name: identifier, steps: identifier, expected: identifier, basis: identifier,
} } };
export const registerPlanDescription = "사용자가 World Map 등록을 요청한 경우에만 합의한 공통 계획과 전체 단계 계획을 저장합니다. 새 계획은 schemaVersion 3으로 작성하고 공통 계획과 각 단계에 개발자 관점과 완료 기준을 적습니다.";
export const commonPlan = {
  type: "object",
  required: ["schemaVersion", "id", "title", "workspaces", "phases", "review"],
  properties: {
    schemaVersion: { type: "integer", enum: [2, 3], description: "새 계획은 3을 사용합니다. 2는 기존 설명형 계획입니다." },
    id: { ...identifier, description: "계획의 고정 작업 ID. 같은 요청을 재시도할 때 유지합니다." },
    title: identifier,
    workspaces: { type: "array", items: { type: "object", required: ["id", "repositoryId", "path"], properties: {
      id: identifier, repositoryId: identifier, path: { ...identifier, description: "작업 폴더 기준 상대 경로" },
    } } },
    implementation: { type: "array", items: { type: "object", required: ["workspace", "baseCommit"], properties: {
      workspace: identifier, baseCommit: { ...identifier, description: "실제 확인한 Git 기준 커밋의 전체 ID" },
    } } },
    delivery: { type: "string", enum: ["shared", "separate"] },
    phases: { type: "array", minItems: 1, items: { type: "object", required: ["id", "title", "file"], properties: {
      id: identifier, title: identifier, file: { ...identifier, pattern: "^worldmap-plan-[A-Za-z0-9_-]+\\.json$" },
      dependsOn: strings,
    } } },
    jointChecks: { type: "array", items: { type: "object", required: ["id", "title", "phaseIds", "tests"], properties: {
      id: identifier, title: identifier, phaseIds: { ...strings, minItems: 1, uniqueItems: true },
      tests: { ...tests, minItems: 1 },
    } } },
    review: { type: "object", required: ["change", "acceptance"], properties: {
      problem: { ...identifier, description: "버전 3에서 필수인 해결할 문제와 근거" },
      intent: identifier, change: identifier,
      insight: { ...identifier, description: "버전 3에서 필수인 개발자 관점입니다. 결과를 바꾸는 조건이나 예외를 설명합니다." },
      approach: { ...approach, description: "버전 2에서는 필수입니다. 버전 3에서는 필요한 기술 제약이 있을 때만 작성합니다." }, tests,
      examples: { ...strings, minItems: 1, description: "버전 2에서는 필수이며 버전 3에서는 선택입니다." },
      acceptance: { ...strings, minItems: 1 },
    } },
  },
};
export const phasePlan = {
  type: "object",
  required: ["id", "summary", "changes"],
  properties: {
    id: identifier,
    summary: { ...identifier, description: "이 단계에서 사용자가 겪는 상황과 달라지는 결과" },
    workspaces: { ...strings, description: "여러 저장소가 참여하면 담당 작업 공간 ID를 하나만 지정합니다." },
    insight: { ...identifier, description: "버전 3에서는 이 단계에서 결과를 바꾸는 조건이나 예외를 적습니다." },
    acceptance: { ...strings, minItems: 1, description: "버전 3에서는 이 단계의 완료 기준을 하나 이상 적습니다." },
    approach: { ...approach, description: "여러 저장소가 참여하는 버전 2에서만 필수입니다." },
    changes: { type: "array", items: { type: "object", required: ["id", "reason"], properties: {
      id: identifier, reason: { ...identifier, description: "사용자가 확인할 수 있는 동작과 결과" },
    } } },
    tests,
  },
};
const flowLocation = {
  type: "object", required: ["repository", "path"], properties: {
    repository: { ...identifier, description: "World Map에 등록된 저장소 ID" },
    path: { ...identifier, description: "저장소 기준 소스 파일 경로" },
    symbol: identifier,
    line: { type: "integer", minimum: 1 },
  },
};
const flowSegment = {
  type: "object", required: ["kind", "from", "to"], properties: {
    kind: { type: "string", enum: ["call", "request", "response"] },
    from: flowLocation, to: flowLocation, label: identifier,
    request: flowLocation, route: flowLocation,
    requestSegment: { type: "integer", minimum: 0, description: "응답에 대응하는 앞선 요청의 0부터 시작하는 위치" },
  },
};

export const flowInput = {
  type: "object", required: ["title", "start"], additionalProperties: false,
  properties: { title: identifier, start: flowLocation, end: flowLocation,
    layout: { type: "string", enum: ["hierarchy"], description: "폴더, 파일, 함수 순으로 펼치는 흐름 지도. 연결선의 설명은 생략합니다." },
    references: { type: "array", items: flowLocation, maxItems: 48,
      description: "hierarchy 배치에서 연결과 별개로 탐색할 관련 함수 또는 파일 위치" },
    segments: { type: "array", items: flowSegment, minItems: 1, maxItems: 48 },
  },
};

const id = { type: "string", minLength: 1, maxLength: 180 };
const uuid = { type: "string", pattern: "^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$" };
const version = { type: "string", pattern: "^[a-f0-9]{64}$" };
const head = { type: "string", pattern: "^[a-f0-9]{40}$" };
const pr = {
  repository: { type: "string", pattern: "^[a-zA-Z0-9-]+/(?!\\.{1,2}$)[a-zA-Z0-9_.-]+$", maxLength: 200 },
  number: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
};
function object(properties: Record<string, unknown>, required = Object.keys(properties)) {
  return { type: "object" as const, properties, required, additionalProperties: false };
}
const request = { requestId: uuid };
const connection = { connectionId: uuid };
const selection = { ...connection, selectionRevision: { type: "integer", minimum: 0 } };
const execution = { ...request, ...selection, taskId: id, planVersion: version };
const closure = { ...request, ...connection, taskId: id, closureVersion: version };
const evidence = object({ path: { type: "string", minLength: 1, maxLength: 1500 }, sha256: version });
const localResult = { oneOf: [
  object({ kind: { const: "commits" }, worktrees: { type: "array", minItems: 1, maxItems: 64, items: object({
    path: { type: "string", minLength: 1, maxLength: 1500 },
    commit: { type: "string", pattern: "^(?:[a-f0-9]{40}|[a-f0-9]{64})$" }, verification: evidence,
  }) } }),
  object({ kind: { const: "report" }, report: evidence, acceptance: { ...strings, minItems: 1, maxItems: 100 } }),
] };
function tool<Schema extends ReturnType<typeof object>>(name: string, description: string, inputSchema: Schema,
  readOnly = false, destructive = false) {
  return { name, description, inputSchema, annotations: { readOnlyHint: readOnly, destructiveHint: destructive } };
}
export const worldMapTools = [
  tool("open_world_map",
    "대화에 연결할 World Map을 엽니다. 해당 프로젝트 서버가 꺼져 있으면 시작합니다. 새 호출에 UUID requestId를 사용하고, 이미 연결된 탭은 connectionId로 재사용합니다. 이미 열린 미연결 탭을 재사용하려면 브라우저에서 사용자가 가리킨 탭의 URL에서 wmView 값을 읽고 reuseViewId로 지정하세요. awaiting_tab이면 반환한 URL을 앱의 내장 브라우저로 엽니다. 재사용할 때는 기존 탭에서 fragment만 바꿉니다. 같은 requestId로 다시 조회해 connected를 확인하세요. 주소에서 fragment가 지워지는 것은 정상 동작입니다.",
    object({ ...request, ...connection, reuseViewId: uuid }, ["requestId"])),
  tool("add_repository", "사용자가 지정한 HTTPS 또는 SSH Git 저장소를 복제해 같은 World Map 프로젝트의 지도에 추가합니다. 결과는 get_operation_status에서 확인합니다.",
    object({ ...connection, ...request, url: { type: "string", minLength: 1, maxLength: 2048 } })),
  tool("read_selected_task", "연결된 World Map 탭의 선택과 최신 작업 또는 단계 계획을 읽습니다.",
    object(connection), true),
  tool("read_task", "정확한 이름 또는 작업 ID로 최신 전체 계획을 읽습니다. 작업 ID와 phaseId를 주면 선행 PR과 Worktree 준비 승인 대상을 읽습니다. 동명이면 왼쪽 대화에서 대상을 확인해 주세요.",
    { ...object({ ...connection, title: identifier, taskId: id, phaseId: id }, ["connectionId"]),
      oneOf: [{ required: ["title"], not: { required: ["phaseId"] } }, { required: ["taskId"] }] }, true),
  tool("read_task_pr", "작업 ID와 단계 ID로 연결된 PR, 최신 검토와 검사 근거, 확정된 단계 병합을 읽습니다.",
    object({ ...connection, taskId: id, phaseId: id, pr: object(pr) }, ["connectionId", "taskId", "phaseId"]), true),
  tool("read_selected_pr", "탭에서 강조한 PR이나 선택한 작업에 이미 연결한 PR의 검토와 승인에 필요한 최신 식별값을 읽습니다.",
    object({ ...connection, pr: object(pr) }, ["connectionId"]), true),
  tool("create_task_plan", registerPlanDescription,
    object({ ...selection, task: commonPlan, phases: { type: "array", minItems: 1, items: phasePlan } })),
  tool("show_code_flow", "원문에서 확인한 코드 위치와 연결을 이 World Map 탭의 지도에 표시합니다. 관련 폴더, 파일, 함수만 펼쳐 보는 요청에는 hierarchy 배치를 사용하세요. 저장소별 publication을 먼저 읽어 주세요.",
    object({ ...selection, ...request, publications: { type: "object", minProperties: 1, additionalProperties: id }, flow: flowInput })),
  tool("prepare_task", "선택한 단계, Codex에서 명시한 단계 또는 전체 공유 Worktree를 준비합니다. 명시한 단계는 read_task의 준비 승인 대상을 사용합니다. 결과는 get_operation_status에서 확인합니다.",
    { ...object({ ...execution, phaseId: id, target: { enum: ["task", "phase"] }, preparationId: uuid },
      ["connectionId", "requestId", "taskId", "planVersion"]),
      oneOf: [
        { required: ["selectionRevision", "phaseId"], not: { anyOf: [{ required: ["target"] }, { required: ["preparationId"] }] } },
        { required: ["target"], properties: { target: { const: "task" } },
          not: { anyOf: [{ required: ["selectionRevision"] }, { required: ["phaseId"] }, { required: ["preparationId"] }] } },
        { required: ["target", "phaseId", "preparationId"], properties: { target: { const: "phase" } },
          not: { required: ["selectionRevision"] } },
      ] }),
  tool("complete_local_task", "Codex에서 승인한 PR 없는 작업을 닫고 확인한 로컬 커밋 또는 보고서를 원래 위치에 보존합니다. read_task의 closureVersion을 사용하고 결과는 get_operation_status에서 확인합니다.",
    object({ ...closure, result: localResult })),
  tool("cancel_local_task", "Codex에서 승인한 작업을 취소하고 계획, Worktree와 미커밋 변경을 원래 위치에 보존합니다. read_task의 closureVersion을 사용하고 결과는 get_operation_status에서 확인합니다.",
    object(closure)),
  tool("finish_pr", "검토한 PR의 병합과 정리를 승인합니다. 명시한 단계의 PR은 read_task_pr의 승인 대상으로 Codex에서 실행합니다. 결과는 get_operation_status에서 확인합니다.",
    { ...object({ ...execution, phaseId: id, target: { type: "string", const: "phase" }, completionVersion: version, localVerification: version,
      pr: object({ ...pr, head, base: head, baseRef: id }), mergeMethod: { type: "string", enum: ["merge", "squash", "rebase"] } },
    ["connectionId", "requestId", "taskId", "planVersion", "completionVersion", "pr", "mergeMethod"]),
      oneOf: [
        { required: ["selectionRevision"], not: { anyOf: [{ required: ["target"] }, { required: ["localVerification"] }] } },
        { required: ["target", "phaseId"], not: { required: ["selectionRevision"] } },
      ] }, false, true),
  tool("read_pr_cleanup", "이전 World Map 자체 대화에서 중단된 PR 정리 기록을 작업 ID로 읽습니다. 이미 병합한 기록과 재개 승인 대상을 반환합니다.",
    object({ ...connection, taskId: id }), true),
  tool("resume_pr_cleanup", "Codex에서 승인한 이전 PR 정리만 재개합니다. read_pr_cleanup이 반환한 resumeTarget을 사용하고 get_operation_status로 결과를 확인합니다.",
    object({ ...connection, ...request, taskId: id, phaseId: id, cleanupVersion: version }, ["connectionId", "requestId", "taskId", "cleanupVersion"]), false, true),
  tool("get_operation_status", "연결한 탭에서 요청한 작업의 승인, 실행 및 최종 결과를 조회합니다.",
    object({ ...connection, operationId: uuid }), true),
];

export type MapSelection = {
  taskId: string;
  phaseId?: string;
  repositoryId?: string;
  pr?: { repository: string; number: number };
} | null;

export type McpApprovalMode = "browser" | "codex";

export type MapTaskProgress = {
  taskKey: string;
  phaseId: string;
  status: "ready" | "completed";
};

export type LocalClosureKind = "complete_local_task" | "cancel_local_task";
export type MapOperation = {
  operationId: string;
  kind: "prepare_task" | "finish_pr" | "resume_pr_cleanup" | "show_code_flow" | "add_repository" | LocalClosureKind;
  status: "awaiting_approval" | "running" | "rejected" | "expired" | "failed" | "succeeded";
  title: string;
  details: string[];
  expiresAt?: number;
  approvalMode?: McpApprovalMode;
  result?: Record<string, unknown>;
  error?: string;
};

export type MapViewSnapshot = {
  viewId: string;
  selectionRevision: number;
  selection: MapSelection;
  connected: boolean;
  operations: MapOperation[];
  taskProgress?: MapTaskProgress[];
  flow?: Record<string, unknown>;
  flowOperationId?: string;
};
