import { createHash, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { readFinishFile } from "./finish-record.js";
import { worldMapTools } from "./mcp-contract.js";

export async function runMcp(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { project: { type: "string" }, help: { type: "boolean" } } });
  const usage = "사용법: world-map mcp --project World_Map_프로젝트_경로";
  if (values.help) { console.error(usage); return; }
  if (!values.project) throw new Error(usage);
  const project = await realpath(resolve(values.project));
  const projectId = createHash("sha256").update(project).digest("hex");
  const clientSession = randomUUID();
  const config = join(project, ".worldmap", "mcp");
  const instructions = [
    "사용자가 World Map을 열어 달라면 open_world_map으로 연결 주소를 받으세요. awaiting_tab이면 앱의 내장 브라우저로 그 주소를 여세요.",
    "기존 World Map 탭은 사용자가 가리킨 탭의 wmView를 reuseViewId로 전달하고 같은 탭을 사용하세요. 주소를 본 뒤 같은 requestId로 다시 조회해 connected를 확인하세요.",
    "이후 같은 대화의 connectionId를 사용하세요. 작업 실행 승인은 연결한 World Map 화면에서 받습니다.",
  ].join(" ");
  const server = new Server({ name: "world-map", version: "0.1.0" }, { capabilities: { tools: {} }, instructions });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: worldMapTools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    let value: Record<string, unknown>;
    let isError = false;
    try {
      const descriptor = await readFinishFile<{ port: number; secret: string }>(join(config, "server.json"));
      if (!descriptor || !Number.isSafeInteger(descriptor.port) || descriptor.port < 1024 || descriptor.port > 65535 ||
          !/^[a-f0-9]{64}$/.test(descriptor.secret)) throw new Error("같은 프로젝트에서 World Map을 먼저 실행해 주세요.");
      const response = await fetch("http://127.0.0.1:" + descriptor.port + "/api/mcp/tools", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000),
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + descriptor.secret, "X-World-Map-Project": projectId },
        body: JSON.stringify({ name: params.name, arguments: params.arguments ?? {}, clientSession }),
      });
      if (response.headers.get("X-World-Map-Project") !== projectId) throw new Error("World Map 프로젝트 연결을 확인해 주세요.");
      value = await response.json() as Record<string, unknown>;
      isError = !response.ok;
    } catch (error) {
      isError = true;
      value = { code: "WORLD_MAP_UNAVAILABLE", error: error instanceof Error ? error.message : "World Map 연결을 확인해 주세요." };
    }
    return { isError, structuredContent: value, content: [{ type: "text", text: JSON.stringify(value) }] };
  });
  await server.connect(new StdioServerTransport());
}
