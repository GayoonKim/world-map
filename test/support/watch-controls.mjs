import { appendFileSync, existsSync } from "node:fs";
import { join, relative } from "node:path";
import { FSWatcher, watch as watchFiles } from "chokidar";

export function watch(root, options) {
  const gate = process.env.WORLDMAP_TEST_WATCH_GATE;
  const pathsLog = process.env.WORLDMAP_TEST_WATCH_PATHS;
  const fail = (watcher) => watcher.emit("error", new Error("검증용 파일 감시 오류"));
  if (gate && existsSync(gate)) {
    appendFileSync(gate, "attempt\n");
    const watcher = new FSWatcher(options);
    queueMicrotask(() => fail(watcher));
    return watcher;
  }
  const watcher = watchFiles(root, options);
  if (pathsLog) watcher.once("ready", () => {
    const paths = Object.entries(watcher.getWatched()).flatMap(([folder, entries]) =>
      entries.map(entry => relative(root, join(folder, entry))));
    appendFileSync(pathsLog, JSON.stringify(paths) + "\n");
  });
  if (!gate) return watcher;
  const timer = setInterval(() => {
    if (watcher.closed || existsSync(gate)) {
      clearInterval(timer);
      if (!watcher.closed) fail(watcher);
    }
  }, 20);
  timer.unref();
  return watcher;
}
