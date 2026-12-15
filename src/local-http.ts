import type { IncomingMessage, ServerResponse } from "node:http";

export class RequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export function json(response: ServerResponse, code: number, value: unknown): void {
  response.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(value));
}

export async function readJsonInput(request: IncomingMessage, limit = 16_384): Promise<Record<string, unknown>> {
  if (!request.headers["content-type"]?.startsWith("application/json")) {
    throw new RequestError(415, "JSON 형식으로 요청해 주세요.");
  }
  const parts = [];
  let bytes = 0;
  for await (const part of request) {
    bytes += part.length;
    if (bytes > limit) throw new RequestError(413, "입력이 너무 큽니다.");
    parts.push(part);
  }
  let data;
  try { data = JSON.parse(Buffer.concat(parts).toString("utf8")); } catch {
    throw new RequestError(400, "입력의 JSON 형식을 확인해 주세요.");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new RequestError(400, "입력의 JSON 형식을 확인해 주세요.");
  return data as Record<string, unknown>;
}
