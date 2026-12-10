import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { constants as os } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import koffi from "koffi";
import WebSocket from "ws";

export const unavailable = "Codex App Server에 연결할 수 없습니다. Codex 설치와 연결 상태를 확인해 주세요.";
export const independentCodexSupported = process.platform === "darwin" || process.platform === "linux";
const lockExclusive = 2;
const lockNonblocking = 4;

export interface CodexTransport {
  write(line: string): void;
  close(): void;
  listen(message: (line: string) => void, disconnected: () => void): void;
}

export async function projectEndpoint(project: string): Promise<string> {
  const hash = createHash("sha256").update(project).digest("hex").slice(0, 32);
  const root = join("/tmp", `worldmap-codex-${process.getuid!()}-${hash}`);
  await mkdir(root, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  const info = await lstat(root);
  if (!info.isDirectory() || info.uid !== process.getuid!() || (info.mode & 0o077) !== 0) throw new Error(unavailable);
  return await realpath(root);
}

export async function acquireHostLock(root: string) {
  const handle = await open(join(root, "host"), constants.O_NOFOLLOW | constants.O_CREAT | constants.O_RDWR, 0o600);
  const library = koffi.load(null);
  try {
    const flock = library.func("int flock(int fd, int operation)");
    if (flock(handle.fd, lockExclusive | lockNonblocking) === 0) return handle;
    const error = koffi.errno();
    if (error !== os.errno.EWOULDBLOCK && error !== os.errno.EAGAIN) throw new Error(unavailable);
  } catch (error) {
    await handle.close();
    throw error;
  } finally {
    library.unload();
  }
  await handle.close();
}

export function appSocket(root: string): string {
  return join(root, "app.sock");
}

export async function openSocket(root: string): Promise<CodexTransport> {
  const socket = new WebSocket(`ws+unix://${appSocket(root)}:/`, { handshakeTimeout: 1_000, maxPayload: 8_000_000 });
  socket.on("error", () => {});
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  return {
    write(line) {
      if (socket.readyState !== WebSocket.OPEN) throw new Error(unavailable);
      socket.send(line);
    },
    close() { socket.terminate(); },
    listen(message, disconnected) {
      socket.on("message", data => message(String(data)));
      socket.once("close", disconnected);
      if (socket.readyState !== WebSocket.OPEN) queueMicrotask(disconnected);
    },
  };
}

export function openStdio(project: string): CodexTransport {
  const child = spawn("codex", ["app-server", "--listen", "stdio://"], { cwd: project, stdio: "pipe" });
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  return {
    write(line) {
      if (child.stdin.destroyed) throw new Error(unavailable);
      child.stdin.write(line + "\n");
    },
    close() {
      lines.close();
      child.stdin.destroy();
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    },
    listen(message, disconnected) {
      lines.on("line", message);
      child.on("error", disconnected);
      child.on("exit", disconnected);
      child.stdin.on("error", disconnected);
    },
  };
}

function spawnHost(project: string): void {
  const entry = fileURLToPath(new URL("./codex-host.js", import.meta.url));
  const host = spawn(process.execPath, [entry, project], { cwd: project, stdio: "ignore", detached: true });
  host.on("error", () => {});
  host.unref();
}

export function controlSocket(root: string): string {
  return join(root, "control.sock");
}

function connectionUnavailable(error: unknown): boolean {
  return ["ENOENT", "ECONNREFUSED", "ECONNRESET"].includes((error as NodeJS.ErrnoException).code ?? "");
}

async function connectOrStart<T>(project: string, connect: () => Promise<T>, signal: AbortSignal): Promise<T> {
  const deadline = Date.now() + 7_000;
  let nextLaunchAt = 0;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    try { return await connect(); }
    catch (error) {
      if (!connectionUnavailable(error)) throw error;
      if (Date.now() >= nextLaunchAt) {
        spawnHost(project);
        nextLaunchAt = Date.now() + 1_000;
      }
    }
    await wait(100, undefined, { signal });
  }
  throw new Error(unavailable);
}

function controlRequest(root: string, path: string, input: object, signal: AbortSignal): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    const body = JSON.stringify(input);
    const call = request({
      socketPath: controlSocket(root), path, method: "POST", signal,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => {
        if (response.statusCode !== 200) { reject(new Error(unavailable)); return; }
        try { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
        catch { reject(new Error(unavailable)); }
      });
    });
    call.setTimeout(3_000, () => call.destroy(new Error(unavailable)));
    call.on("error", reject);
    call.end(body);
  });
}

export async function connectChatServer(project: string, origin: string, taskRoot: string | undefined, signal: AbortSignal) {
  const root = await projectEndpoint(project);
  return connectOrStart(project, () => controlRequest(root, "/connect", { origin, taskRoot }, signal), signal);
}

export async function implementationStatus(project: string, paths: string[], request?: string, version?: string) {
  const root = await projectEndpoint(project);
  try {
    const result = await controlRequest(root, "/implementation", { paths, request, version }, AbortSignal.timeout(3_000));
    const status = (result as { status?: unknown })?.status;
    if (status === "busy" || status === "idle" || status === "claimed" || status === "missing") return status;
  } catch (error) {
    if (request === undefined && connectionUnavailable(error) && !await lstat(appSocket(root)).catch(cause => {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    })) return "idle";
  }
  throw new Error("대화 서버에서 실행 중인 작업을 확인할 수 없습니다.");
}

export async function openHostedTransport(root: string, signal: AbortSignal): Promise<CodexTransport> {
  const deadline = Date.now() + 7_000;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    try { return await openSocket(root); }
    catch (error) {
      if (!connectionUnavailable(error)) throw error;
      await wait(100, undefined, { signal });
    }
  }
  throw new Error(unavailable);
}
