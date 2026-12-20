import { spawn } from "node:child_process";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { FinishBusy, finishKey, readFinishFile, withFinishLock } from "./finish-record.js";

type Descriptor = { port: number; secret: string; pid?: number; run?: string; codexApproval?: true };

async function serverDescriptor(project: string): Promise<Descriptor | undefined> {
  const descriptor = await readFinishFile<Descriptor>(join(project, ".worldmap", "mcp", "server.json"));
  if (descriptor && Number.isSafeInteger(descriptor.port) && descriptor.port >= 1024 && descriptor.port <= 65535 &&
      typeof descriptor.secret === "string" && /^[a-f0-9]{64}$/.test(descriptor.secret) &&
      (descriptor.run === undefined || typeof descriptor.run === "string" && /^[a-f0-9-]{36}$/.test(descriptor.run))) return descriptor;
}

async function projectPortResponds(port: number, projectId: string, legacy: boolean, descriptor?: Descriptor) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}${legacy ? "/" : "/api/mcp/health"}`, {
      method: "HEAD", redirect: "error", signal: AbortSignal.timeout(700), headers: { "X-World-Map-Project": projectId },
    });
    return response.headers.get("X-World-Map-Project") === projectId && (legacy || response.status === 204) &&
      (!descriptor || response.headers.get("X-World-Map-Run") === (descriptor.run ?? null));
  } catch { return false; }
}

export async function readyServer(project: string, projectId: string): Promise<Descriptor | undefined> {
  const descriptor = await serverDescriptor(project);
  if (!descriptor) return;
  if (await projectPortResponds(descriptor.port, projectId, descriptor.pid === undefined, descriptor)) return descriptor;
}

export async function startMapServer(project: string, projectId: string): Promise<Descriptor> {
  const existing = await readyServer(project, projectId);
  if (existing) return existing;
  const config = join(project, ".worldmap");
  await mkdir(config, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  if (await realpath(config) !== config) throw new Error("World Map 설정 폴더의 실제 경로를 확인해 주세요.");
  const key = finishKey("world-map:mcp-start");
  const deadline = Date.now() + 15_000;
  do {
    try {
      return await withFinishLock(config, key, async () => {
        const ready = await readyServer(project, projectId);
        if (ready) return ready;
        const browserPort = await readFinishFile<number>(join(config, "browser-port"), 16).catch(() => undefined);
        if (browserPort !== undefined && Number.isSafeInteger(browserPort) && browserPort >= 1024 && browserPort <= 65535 &&
            await projectPortResponds(browserPort, projectId, true)) {
          throw new Error("실행 중인 World Map을 종료한 뒤 현재 패키지의 MCP로 다시 열어 주세요.");
        }
        const entry = fileURLToPath(new URL("./server.js", import.meta.url));
        const child = spawn(process.execPath, [entry, "--mcp-start"], {
          cwd: project, detached: true, stdio: "ignore", windowsHide: true,
        });
        let exited = false;
        child.once("error", () => { exited = true; });
        child.once("exit", () => { exited = true; });
        child.unref();
        try {
          while (!exited && Date.now() < deadline) {
            const descriptor = await readyServer(project, projectId);
            if (descriptor) return descriptor;
            await pause(100);
          }
          throw new Error("World Map 서버를 시작하지 못했습니다. 프로젝트 폴더와 실행 권한을 확인해 주세요.");
        } catch (error) {
          if (!exited) child.kill("SIGTERM");
          throw error;
        }
      });
    } catch (error) {
      if (!(error instanceof FinishBusy)) throw error;
      await pause(100);
    }
  } while (Date.now() < deadline);
  throw new Error("같은 프로젝트의 World Map 서버를 시작하는 중입니다. 잠시 뒤 다시 요청해 주세요.");
}
