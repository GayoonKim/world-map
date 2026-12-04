import { unavailable, type CodexTransport } from "./codex-transport.js";

type RpcId = string | number;
export type Rpc = { id?: RpcId; method?: string; params?: unknown; result?: unknown; error?: { code?: number } };
type Pending = { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> };

export class RpcError extends Error {
  constructor(readonly code?: number) { super("Codex 요청을 처리하지 못했습니다."); }
}

export class CodexPipe {
  private readonly pending = new Map<RpcId, Pending>();
  private nextId = 0;
  closed = false;

  constructor(private readonly transport: CodexTransport, event: (message: Rpc) => void, disconnected: () => void) {
    const fail = () => {
      if (this.closed) return;
      this.closed = true;
      this.transport.close();
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error(unavailable));
      }
      this.pending.clear();
      disconnected();
    };
    this.transport.listen(line => {
      let message: Rpc;
      try {
        if (line.length > 8_000_000) throw new Error();
        message = JSON.parse(line);
      } catch {
        fail();
        return;
      }
      if (!message || typeof message !== "object") return;
      if (typeof message.method === "string") {
        try { event(message); } catch { fail(); }
        return;
      }
      const pending = message.id === undefined ? undefined : this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id!);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new RpcError(message.error.code));
      else pending.resolve(message.result);
    }, fail);
  }

  async initialize(): Promise<void> {
    await this.request("initialize", { clientInfo: { name: "world_map", title: "World Map", version: "0.1.0" },
      capabilities: { experimentalApi: true } });
    this.write({ method: "initialized" });
  }

  request(method: string, params: object, disconnectOnTimeout = true): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(unavailable));
        if (disconnectOnTimeout) this.close();
      }, 12_000);
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ id, method, params }); }
      catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  answer(id: RpcId, result: object): void {
    this.write({ id, result });
  }

  unsupported(id: RpcId): void {
    this.write({ id, error: { code: -32601, message: "World Map에서 지원하지 않는 요청입니다." } });
  }

  private write(message: object): void {
    if (this.closed) throw new Error(unavailable);
    this.transport.write(JSON.stringify(message));
  }

  close(): void {
    this.transport.close();
  }
}
