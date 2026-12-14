import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { lstat, unlink } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname } from "node:path";
import { ChatService, validCompletionRequest } from "./chat.js";
import { handleChatRequest } from "./chat-http.js";
import { controlSocket, openHostedTransport } from "./codex-transport.js";
import { json, readJsonInput, RequestError } from "./local-http.js";
import { openTaskCatalogAt, type TaskCatalog } from "./tasks.js";

interface Channel {
  origin: string;
  taskRoot?: string;
}

export async function startChatServer(project: string, root: string) {
  const channels = new Map<string, Channel>();
  const catalogs = new Map<string, Promise<TaskCatalog>>();
  const listeners = new Map<ServerResponse, Channel>();
  let pending = 0;
  let lastRequest = Date.now();
  let origin: string;
  const chats = new ChatService(project, (target, all, completion, flow) => {
    const data = { taskId: target?.id ?? null, taskKey: target?.key ?? null, phaseId: target?.phaseId ?? null, all, completion, flow };
    const message = `event: chat\ndata: ${JSON.stringify(data)}\n\n`;
    for (const [listener, channel] of listeners) {
      if (all || !target || channel.taskRoot === dirname(target.folder)) listener.write(message);
    }
  }, signal => openHostedTransport(root, signal));

  function catalogFor(folder: string): Promise<TaskCatalog> {
    let catalog = catalogs.get(folder);
    if (!catalog) {
      catalog = openTaskCatalogAt(folder, () => {}, undefined, { observePullReviews: false }).catch(error => {
        catalogs.delete(folder);
        throw error;
      });
      catalogs.set(folder, catalog);
    }
    return catalog;
  }

  function serve(route: (request: IncomingMessage, response: ServerResponse) => Promise<void>) {
    return createServer((request, response) => {
      pending++;
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("X-Content-Type-Options", "nosniff");
      void route(request, response).catch(error => {
        if (response.headersSent || response.destroyed) { response.destroy(); return; }
        if (error instanceof RequestError) json(response, error.status, { error: error.message });
        else json(response, 500, { error: "AI 대화 요청을 처리할 수 없습니다." });
      }).finally(() => { pending--; });
    });
  }

  const http = serve(async (request, response) => {
    if (request.headers.host !== new URL(origin).host) throw new RequestError(403, "AI 대화 서버의 로컬 주소를 확인해 주세요.");
    const url = new URL(request.url ?? "/", origin);
    const match = /^\/([a-f0-9]{64})(\/api\/(?:chat|events))$/.exec(url.pathname);
    const channel = match ? channels.get(match[1]) : undefined;
    if (!match || !channel || request.headers.origin !== channel.origin) {
      throw new RequestError(403, "이 World Map 화면의 대화 연결을 확인해 주세요.");
    }
    lastRequest = Date.now();
    response.setHeader("Access-Control-Allow-Origin", channel.origin);
    response.setHeader("Vary", "Origin");
    if (request.method === "OPTIONS") {
      response.writeHead(204, { "Access-Control-Allow-Methods": "GET, POST", "Access-Control-Allow-Headers": "Content-Type" });
      response.end();
      return;
    }
    if (match[2] === "/api/events" && request.method === "GET") {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      listeners.set(response, channel);
      response.write(": connected\n\n");
      const heartbeat = setInterval(() => response.write(": heartbeat\n\n"), 15_000);
      response.once("close", () => { clearInterval(heartbeat); listeners.delete(response); });
      return;
    }
    if (match[2] === "/api/chat" && (request.method === "GET" || request.method === "POST")) {
      const catalog = channel.taskRoot && url.searchParams.has("task") ? await catalogFor(channel.taskRoot) : undefined;
      await handleChatRequest(chats, catalog, channel.taskRoot, url, request, response);
      return;
    }
    throw new RequestError(404, "AI 대화 요청의 경로를 확인해 주세요.");
  });

  const control = serve(async (request, response) => {
    if (request.method !== "POST") throw new RequestError(404, "대화 연결 경로를 확인해 주세요.");
    const body = await readJsonInput(request);
    if (request.url === "/implementation") {
      if (!Array.isArray(body.paths) || !body.paths.length || !body.paths.every(path => typeof path === "string")) {
        throw new RequestError(400, "구현 작업 공간을 확인해 주세요.");
      }
      if (body.request === undefined) {
        json(response, 200, { status: chats.implementationBusy(body.paths) ? "busy" : "idle" });
      } else {
        if (!validCompletionRequest(body.request) || typeof body.version !== "string") {
          throw new RequestError(400, "구현을 요청한 대화를 확인해 주세요.");
        }
        json(response, 200, { status: chats.claimImplementation(body.request, body.paths, body.version) });
      }
      return;
    }
    if (request.url !== "/connect") throw new RequestError(404, "대화 연결 경로를 확인해 주세요.");
    if (typeof body.origin !== "string" || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(body.origin) ||
        (body.taskRoot !== undefined && typeof body.taskRoot !== "string")) {
      throw new RequestError(400, "World Map의 로컬 주소와 작업 경로를 확인해 주세요.");
    }
    lastRequest = Date.now();
    let key = [...channels].find(([, channel]) => channel.origin === body.origin && channel.taskRoot === body.taskRoot)?.[0];
    if (!key) {
      key = randomBytes(32).toString("hex");
      channels.set(key, { origin: body.origin, taskRoot: body.taskRoot });
    }
    json(response, 200, { base: `${origin}/${key}` });
  });

  const close = async () => {
    for (const listener of listeners.keys()) listener.end();
    chats.close();
    await Promise.all([control, http].map(server => new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    })));
    await Promise.allSettled([...catalogs.values()].map(async catalog => (await catalog).close()));
  };

  try {
    const socket = controlSocket(root);
    const prior = await lstat(socket).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (prior) {
      if (!prior.isSocket() || prior.uid !== process.getuid!()) throw new Error("AI 대화 서버의 소켓을 확인해 주세요.");
      await unlink(socket);
    }
    const listened = once(http, "listening");
    http.listen(0, "127.0.0.1");
    await listened;
    const address = http.address();
    if (!address || typeof address === "string") throw new Error("AI 대화 서버 주소를 확인할 수 없습니다.");
    origin = `http://127.0.0.1:${address.port}`;
    const ready = once(control, "listening");
    control.listen(socket);
    await ready;
  } catch (error) {
    await close();
    throw error;
  }
  return { active: () => pending !== 0 || listeners.size !== 0 || Date.now() - lastRequest < 5_000, close };
}
