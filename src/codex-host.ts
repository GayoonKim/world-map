import { spawn } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { CodexPipe } from "./codex.js";
import { startChatServer } from "./chat-server.js";
import { acquireHostLock, appSocket, openSocket, projectEndpoint } from "./codex-transport.js";

type Threads = { data?: string[] };
type Status = { thread?: { status?: { type?: string } } };

async function run(project: string): Promise<void> {
  const root = await projectEndpoint(project);
  const owner = await acquireHostLock(root);
  if (!owner) return;

  const child = spawn("codex", ["app-server", "--listen", `unix://${appSocket(root)}`], { cwd: project, stdio: "ignore" });
  const closed = new AbortController();
  const finished = new Promise<void>(resolve => {
    const done = () => { closed.abort(); resolve(); };
    child.once("exit", done);
    child.once("error", done);
  });
  const stop = () => { if (!closed.signal.aborted) child.kill("SIGTERM"); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  let idleSince: number | undefined;

  let chat: Awaited<ReturnType<typeof startChatServer>> | undefined;
  try {
    chat = await startChatServer(project, root);
    while (!closed.signal.aborted) {
      await wait(5_000, undefined, { signal: closed.signal });
      if (chat.active()) {
        idleSince = undefined;
        continue;
      }
      let pipe: CodexPipe | undefined;
      try {
        const observer = new CodexPipe(await openSocket(root), () => {}, () => {});
        pipe = observer;
        await observer.initialize();
        const threads = await observer.request("thread/loaded/list", {}) as Threads;
        if (!Array.isArray(threads.data)) throw new Error();
        const states = await Promise.all(threads.data.map(threadId =>
          observer.request("thread/read", { threadId, includeTurns: false }) as Promise<Status>));
        const idle = states.every(state => ["idle", "notLoaded"].includes(state.thread?.status?.type ?? ""));
        idleSince = idle ? idleSince ?? Date.now() : undefined;
        if (!chat.active() && idleSince !== undefined && Date.now() - idleSince >= 60_000) {
          stop();
          await finished;
        }
      } catch {
        idleSince = undefined;
      } finally {
        pipe?.close();
      }
    }
  } catch (error) {
    if (!closed.signal.aborted) throw error;
  } finally {
    await chat?.close();
    stop();
    await finished;
    await owner.close();
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}

const project = process.argv[2];
if (project) await run(project);
