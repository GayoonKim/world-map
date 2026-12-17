import { appendFileSync, existsSync } from "node:fs";
import { rename } from "node:fs/promises";
import { join, relative } from "node:path";
import { FSWatcher, watch as watchFiles } from "chokidar";

let stalled = 0;

export function watch(root, options) {
  const gate = process.env.WORLDMAP_TEST_WATCH_GATE;
  const stall = process.env.WORLDMAP_TEST_WATCH_STALL;
  const pathsLog = process.env.WORLDMAP_TEST_WATCH_PATHS;
  const replacement = process.env.WORLDMAP_TEST_RULE_BEFORE_WATCH;
  const fail = (watcher) => watcher.emit("error", new Error("검증용 파일 감시 오류"));
  if (stall && existsSync(stall)) {
    appendFileSync(stall, Date.now() + "\n");
    const watcher = new FSWatcher(options);
    if (++stalled === 1) setTimeout(() => watcher.emit("ready"), 1_400).unref();
    return watcher;
  }
  if (gate && existsSync(gate)) {
    appendFileSync(gate, "attempt\n");
    const watcher = new FSWatcher(options);
    queueMicrotask(() => fail(watcher));
    return watcher;
  }
  const replaceBeforeWatching = replacement && existsSync(replacement);
  const watcher = replaceBeforeWatching ? new FSWatcher(options) : watchFiles(root, options);
  if (replaceBeforeWatching) {
    // 감시 연결 전에 끝난 저장의 알림이 도착하지 않는 조건을 재현한다.
    const emit = watcher.emit.bind(watcher);
    watcher.emit = (event, ...args) => {
      if (event === "all" && relative(root, args[1]) === ".worldmapignore") return false;
      return emit(event, ...args);
    };
    void rename(replacement, join(root, ".worldmapignore")).then(
      () => watcher.add(root),
      error => watcher.emit("error", error),
    );
  }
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
