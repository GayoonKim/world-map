import { createHash, randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { JsonSchemaType } from "@modelcontextprotocol/sdk/validation/types.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { worldMapTools, type McpApprovalMode } from "./mcp-contract.js";
import { readyServer, startMapServer } from "./mcp-launcher.js";
import { readFinishFile } from "./finish-record.js";

type OpenRequest = { requestId: string; connectionId?: string; reuseViewId?: string };
const openTool = worldMapTools.find(tool => tool.name === "open_world_map")!;
const validateOpen = new AjvJsonSchemaValidator().getValidator<OpenRequest>(openTool.inputSchema as JsonSchemaType);

async function checkRequestedTab(project: string, input: OpenRequest, client: string, approvalMode: McpApprovalMode) {
  if (!input.connectionId && !input.reuseViewId) return;
  const state = await readFinishFile<{
    views: Record<string, unknown>;
    links: { id: string; client: string; requestId: string; targetView?: string; viewId?: string; connected: boolean; approvalMode?: McpApprovalMode }[];
  }>(join(project, ".worldmap", "mcp", "views.json"), 32 * 1024 * 1024);
  if (state) {
    const link = input.connectionId && state.links.find(link => link.connected && link.id === input.connectionId);
    if (link && (link.approvalMode ?? "browser") !== approvalMode) {
      throw new Error("실행 승인 방식이 바뀌었습니다. 현재 설정으로 새 World Map 탭을 연결해 주세요.");
    }
    const viewId = input.connectionId ? link && link.viewId : input.reuseViewId;
    if (viewId && Object.hasOwn(state.views, viewId)) {
      const connected = state.links.find(link => link.connected && link.viewId === viewId);
      if (!input.connectionId && connected &&
          (connected.client !== client || connected.requestId !== input.requestId || connected.targetView !== viewId)) {
        throw new Error("이 탭은 이미 연결되어 있습니다. 현재 대화의 연결 ID를 사용해 주세요.");
      }
      return;
    }
  }
  throw new Error("이 프로젝트에 연결된 World Map 탭을 다시 확인해 주세요.");
}

async function projectDirectory(path: string) {
  const project = await realpath(path).catch(() => undefined);
  if (!project || !(await stat(project)).isDirectory()) throw new Error("World Map 프로젝트 폴더의 실제 경로를 확인해 주세요.");
  return project;
}

export async function runMcp(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: {
    project: { type: "string" }, approval: { type: "string" }, help: { type: "boolean" },
  } });
  const usage = "사용법: world-map mcp [--project World_Map_프로젝트_경로] [--approval codex]";
  if (values.help) { console.error(usage); return; }
  if (values.project === "" || (values.approval !== undefined && values.approval !== "codex")) throw new Error(usage);
  const approvalMode: McpApprovalMode = values.approval === "codex" ? "codex" : "browser";
  const fixedProject = values.project === undefined ? undefined : await projectDirectory(resolve(values.project));
  const clientSession = randomUUID();
  const instructions = [
    fixedProject ? "이 MCP는 등록된 World Map 프로젝트를 사용합니다." :
      "각 도구에 현재 에이전트 프로젝트 폴더의 절대 경로를 projectPath로 전달하세요. 프로젝트를 확인할 수 없으면 사용자에게 물어보세요.",
    "사용자가 World Map을 열어 달라면 open_world_map을 호출하세요. 실행 중인 서버가 없으면 World Map이 시작합니다. awaiting_tab이면 반환한 주소를 내장 브라우저에서 여세요.",
    "기존 World Map 탭은 현재 대화의 connectionId를 사용하거나, 사용자가 가리킨 미연결 탭의 wmView를 reuseViewId로 전달하세요. 같은 요청을 조회해 connected를 확인하세요.",
    "원격 저장소 URL을 지도에 추가해 달라는 요청에는 add_repository를 사용하세요.",
    "작업 이름을 명시하면 read_task로 프로젝트의 최신 계획을 읽으세요. 동명이면 대화에서 구분하고, 작업을 임의로 선택하지 마세요.",
    approvalMode === "codex"
      ? "준비, 로컬 완료와 보존 취소, PR 마무리는 Codex의 도구 승인을 받은 호출에서 실행합니다. get_operation_status로 결과를 확인해 대화에 전달하세요."
      : "구현 준비와 PR 마무리의 실행 승인은 연결한 World Map 탭에서 받습니다.",
  ].join(" ");
  const registeredTools = worldMapTools.filter(tool => approvalMode === "codex" ||
    (tool.name !== "read_pr_cleanup" && tool.name !== "resume_pr_cleanup")).map(tool => {
    if (approvalMode !== "codex") return tool;
    if (tool.name === "prepare_task") return { ...tool, description:
      "Codex에서 승인한 Worktree를 준비합니다. 이름으로 찾은 공유 작업 전체에는 read_task 응답의 task.id를 taskId로, planVersion과 target: task를 함께 전달합니다. 명시한 단계는 read_task에 taskId와 phaseId를 주고 반환된 prepareTarget을 사용합니다. 화면 선택형 준비는 selectionRevision과 phaseId를 사용합니다. get_operation_status로 결과를 확인합니다." };
    if (tool.name === "finish_pr") return { ...tool, description:
      "Codex에서 승인한 PR 커밋을 지정한 대상 브랜치에 병합합니다. 화면 선택 없이 단계를 지정하려면 read_task_pr에서 반환한 finishTarget으로 호출합니다. get_operation_status에서 실제 병합과 지도 반영 상태를 확인합니다." };
    return tool;
  });
  const tools = fixedProject ? registeredTools : registeredTools.map(tool => ({ ...tool, inputSchema: {
    ...tool.inputSchema,
    properties: { ...tool.inputSchema.properties, projectPath: { type: "string", minLength: 1, description: "현재 프로젝트 폴더의 절대 경로" } },
    required: [...tool.inputSchema.required, "projectPath"],
  } }));
  const server = new Server({ name: "world-map", version: "0.1.0" }, { capabilities: { tools: {} }, instructions });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    let value: Record<string, unknown>;
    let isError = false;
    try {
      const { projectPath, ...input } = params.arguments ?? {};
      let project = fixedProject;
      if (typeof projectPath === "string" && isAbsolute(projectPath)) project = await projectDirectory(projectPath);
      else if (projectPath !== undefined || !project) throw new Error("현재 프로젝트 폴더의 절대 경로를 projectPath에 지정해 주세요.");
      if (fixedProject && project !== fixedProject) throw new Error("등록된 World Map 프로젝트와 같은 폴더를 지정해 주세요.");
      const projectId = createHash("sha256").update(project).digest("hex");
      if (params.name === "open_world_map") {
        const validated = validateOpen(input);
        if (!validated.valid) throw new Error("World Map 도구 입력 형식을 확인해 주세요.");
        await checkRequestedTab(project, validated.data, clientSession, approvalMode);
      }
      const descriptor = params.name === "open_world_map" ? await startMapServer(project, projectId) : await readyServer(project, projectId);
      if (!descriptor) throw new Error("open_world_map으로 같은 프로젝트의 World Map을 먼저 열어 주세요.");
      if (approvalMode === "codex" && descriptor.codexApproval !== true) {
        throw new Error("Codex 실행 승인을 지원하는 World Map 서버로 다시 시작해 주세요.");
      }
      if (params.name === "add_repository" && descriptor.pid === undefined) {
        throw new Error("저장소를 추가하려면 실행 중인 World Map을 현재 패키지로 다시 시작해 주세요.");
      }
      const response = await fetch(`http://127.0.0.1:${descriptor.port}/api/mcp/tools`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000),
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + descriptor.secret, "X-World-Map-Project": projectId },
        body: JSON.stringify({ name: params.name, arguments: input, clientSession, approvalMode }),
      });
      if (response.headers.get("X-World-Map-Project") !== projectId) throw new Error("World Map 프로젝트 연결을 확인해 주세요.");
      value = await response.json() as Record<string, unknown>;
      isError = !response.ok;
    } catch (error) {
      isError = true;
      value = { code: "WORLD_MAP_UNAVAILABLE", error: error instanceof Error ? error.message : "World Map 연결을 확인해 주세요." };
    }
    const content = [{ type: "text" as const, text: JSON.stringify(value) }];
    const result = value.result;
    if (!isError && value.kind === "prepare_task" && value.status === "succeeded" && result &&
        typeof result === "object" && !Object.hasOwn(result, "phaseId")) {
      content.push({ type: "text", text: "공유 Worktree 준비가 끝났습니다. 앞서 read_task에서 읽은 계획과 이 응답의 result.worktrees를 사용하세요. 같은 계획은 처음 조회한 내용을 재사용하고, 준비만 요청받았다면 이 결과를 보고 마치세요." });
    }
    return { isError, structuredContent: value, content };
  });
  await server.connect(new StdioServerTransport());
}
