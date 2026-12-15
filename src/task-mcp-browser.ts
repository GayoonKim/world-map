type ToolInput = Record<string, unknown>;
type Tool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean };
  execute(input: ToolInput): Promise<{ isError: boolean; content: { type: "text"; text: string }[] }>;
};
type ModelContext = { registerTool(tool: Tool, options: { signal: AbortSignal }): void | Promise<void> };

const identifier = { type: "string", minLength: 1 };
const strings = { type: "array", items: identifier };
const commonPlan = {
  type: "object",
  required: ["schemaVersion", "id", "title", "workspaces", "phases", "review"],
  properties: {
    schemaVersion: { type: "integer", const: 2 },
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
    review: { type: "object", required: ["change", "approach", "examples", "acceptance"], properties: {
      problem: identifier, intent: identifier, change: identifier,
      approach: { type: "object", required: ["technology", "method", "reason"], properties: {
        technology: identifier, method: identifier, reason: identifier,
      } },
      examples: { ...strings, minItems: 1 }, acceptance: { ...strings, minItems: 1 },
    } },
  },
};
const phasePlan = {
  type: "object",
  required: ["id", "summary", "changes"],
  properties: {
    id: identifier,
    summary: { ...identifier, description: "이 단계의 변경 범위와 수정할 파일 또는 모듈" },
    workspaces: strings,
    changes: { type: "array", items: { type: "object", required: ["id", "reason"], properties: {
      id: identifier, reason: identifier,
    } } },
    tests: { type: "array", items: { type: "object", required: ["name", "steps", "expected"], properties: {
      name: identifier, steps: identifier, expected: identifier,
    } } },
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

export function connectTaskTools(graphFetch: (path: string, init?: RequestInit) => Promise<Response>, tools: {
  readTask: () => Promise<unknown>;
  readPull: () => Promise<unknown>;
  showFlow: (input: ToolInput) => unknown;
}): void {
  const modelContext = (document as Document & { modelContext?: ModelContext }).modelContext;
  if (!modelContext) return;
  const controller = new AbortController();
  window.addEventListener("pagehide", event => { if (!event.persisted) controller.abort(); });

  function register(name: string, description: string, inputSchema: Tool["inputSchema"], readOnly: boolean,
    run: (input: ToolInput) => Promise<unknown>) {
    const tool: Tool = {
      name, description, inputSchema,
      annotations: { readOnlyHint: readOnly, destructiveHint: false },
      async execute(input) {
        try {
          return { isError: false, content: [{ type: "text", text: JSON.stringify(await run(input)) }] };
        } catch (error) {
          const message = error instanceof Error ? error.message : "World Map 작업 요청을 처리할 수 없습니다.";
          return { isError: true, content: [{ type: "text", text: message }] };
        }
      },
    };
    void Promise.resolve().then(() => modelContext!.registerTool(tool, { signal: controller.signal })).catch(error => {
      console.warn("World Map 작업 도구를 연결할 수 없습니다.", error);
    });
  }

  register("read_selected_task", "현재 World Map 탭의 등록 저장소 ID와 선택한 작업 또는 하위 단계의 계획을 읽습니다.",
    { type: "object", additionalProperties: false }, true, tools.readTask);
  register("read_selected_pr", "현재 World Map 탭에서 강조한 PR의 상태, 보류 사유와 검토 쟁점을 읽습니다.",
    { type: "object", additionalProperties: false }, true, tools.readPull);
  register("show_code_flow", "코드 흐름 질문에 답할 때 원문에서 확인한 함수 위치와 연결을 현재 World Map 탭의 전체 코드 지도에 표시합니다.", {
    type: "object", required: ["title", "start"], additionalProperties: false,
    properties: { title: identifier, start: flowLocation, end: flowLocation,
      references: { type: "array", items: flowLocation, maxItems: 48 },
      segments: { type: "array", items: flowSegment, minItems: 1, maxItems: 48 },
    },
  }, false, async input => tools.showFlow(input));
  register("create_task_plan", "합의한 설계의 새 세부 구현 계획을 작성해 달라는 요청에 답할 때 사용합니다. 공통 계획과 하위 단계 전체를 이 World Map 탭의 진행 중 작업에 저장합니다.", {
    type: "object", required: ["task", "phases"], additionalProperties: false,
    properties: { task: commonPlan, phases: { type: "array", minItems: 1, items: phasePlan } },
  }, false, async input => {
    const response = await graphFetch("/api/tasks", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? "작업 계획을 저장할 수 없습니다.");
    return result;
  });
}
