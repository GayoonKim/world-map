import { appendFileSync, existsSync } from "node:fs";
import { FSWatcher, watch as watchFiles } from "chokidar";

export function watch(root, options) {
  const gate = process.env.WORLDMAP_TEST_WATCH_GATE;
  const fail = (watcher) => watcher.emit("error", new Error("검증용 파일 감시 오류"));
  if (existsSync(gate)) {
    appendFileSync(gate, "attempt\n");
    const watcher = new FSWatcher(options);
    queueMicrotask(() => fail(watcher));
    return watcher;
  }
  const watcher = watchFiles(root, options);
  const timer = setInterval(() => {
    if (watcher.closed || existsSync(gate)) {
      clearInterval(timer);
      if (!watcher.closed) fail(watcher);
    }
  }, 20);
  timer.unref();
  return watcher;
}
