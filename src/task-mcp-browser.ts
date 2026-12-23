import { commonPlan, flowInput, phasePlan } from "./mcp-contract.js";

type ToolInput = Record<string, unknown>;
type Tool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean };
  execute(input: ToolInput): Promise<{ isError: boolean; content: { type: "text"; text: string }[] }>;
};
type ModelContext = { registerTool(tool: Tool, options: { signal: AbortSignal }): void | Promise<void> };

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
  register("show_code_flow", "코드 흐름 질문에 답할 때 원문에서 확인한 함수 위치와 연결을 현재 World Map 탭의 전체 코드 지도에 표시합니다. 관련 폴더, 파일, 함수만 펼쳐 보는 요청에는 hierarchy 배치를 사용하세요.",
    flowInput, false, async input => tools.showFlow(input));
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
