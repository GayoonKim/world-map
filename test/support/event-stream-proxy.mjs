import { once } from "node:events";
import { createServer, request } from "node:http";

export async function startEventStreamProxy(origin, { retryInterval } = {}) {
  const upstream = new URL(origin);
  const activeStreams = new Set();
  const pendingStreams = new Map();
  let interrupted = false;
  let rejectReconnects = false;

  function forward(input, output, stream = false) {
    const headers = { ...input.headers, host: upstream.host };
    if (headers.origin === `http://${input.headers.host}`) headers.origin = upstream.origin;
    const outgoing = request({ hostname: upstream.hostname, port: upstream.port, path: input.url,
      method: input.method, headers }, (incoming) => {
      output.writeHead(incoming.statusCode, incoming.headers);
      if (stream && retryInterval !== undefined) output.write(`retry: ${retryInterval}\n\n`);
      incoming.on("error", () => output.destroy());
      incoming.pipe(output);
    });
    outgoing.on("error", () => output.destroy());
    output.once("close", () => outgoing.destroy());
    input.pipe(outgoing);
  }

  function forwardStream(input, output) {
    activeStreams.add(output);
    output.once("close", () => activeStreams.delete(output));
    forward(input, output, true);
  }

  const proxy = createServer((input, output) => {
    if (!input.url?.split("?", 1)[0].endsWith("/api/events")) return forward(input, output);
    if (!interrupted) return forwardStream(input, output);
    if (rejectReconnects) return output.socket.resetAndDestroy();
    // 재연결 요청은 서버에 전달하지 않고 연결 복구까지 대기시킨다.
    pendingStreams.set(output, input);
    output.once("close", () => pendingStreams.delete(output));
  });

  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  return {
    url: `http://127.0.0.1:${proxy.address().port}`,
    interrupt({ reject = false } = {}) {
      interrupted = true;
      rejectReconnects = reject;
      for (const output of activeStreams) output.destroy();
    },
    restore() {
      interrupted = false;
      for (const [output, input] of pendingStreams) {
        pendingStreams.delete(output);
        forwardStream(input, output);
      }
    },
    async stop() {
      const closed = once(proxy, "close");
      proxy.close();
      proxy.closeAllConnections();
      await closed;
    },
  };
}
