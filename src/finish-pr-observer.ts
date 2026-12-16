import { mkdir, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { watch } from "chokidar";
import {
  finishAck, finishFolder, finishRoot, readFinish, readFinishFile, taskKey, writeFinishFile,
  type FinishAck, type FinishRecord, type Publication,
} from "./finish-record.js";
import type { CompletedTask } from "./plan.js";

export async function observeFinishPr(config: string, options: {
  changed(): void;
  completed(task: CompletedTask): void;
  active(key: string): boolean;
  sync(id: string, commits: string[]): Promise<Publication>;
  current(id: string, published: Publication): Promise<boolean>;
  blocked(record: FinishRecord): Promise<boolean>;
}) {
  const root = finishRoot(config);
  await mkdir(root, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  if (await realpath(root) !== root) throw new Error("PR 마무리 기록의 실제 경로를 확인해 주세요.");
  const states = new Map<string, FinishRecord>();
  const work = new Map<string, Promise<void>>();
  const again = new Set<string>();
  const shown = new Set<string>();
  let closed = false;

  function refresh(key: string) {
    if (closed || !taskKey(key)) return;
    if (work.has(key)) { again.add(key); return; }
    const run = async () => {
      const state = await readFinish(config, key);
      const previous = states.get(key);
      if (!state) {
        if (previous) {
          states.delete(key);
          shown.delete(previous.request);
          options.changed();
        }
        return;
      }
      if (JSON.stringify(state) !== JSON.stringify(previous)) {
        states.set(key, state);
        options.changed();
      }
      const path = join(finishFolder(config, key), "ack.json");
      const previousAck = await readFinishFile<FinishAck>(path);
      const ack: FinishAck = { request: state.request, attempt: state.attempt, version: state.version, map: state.map };
      if (state.state === "completed") {
        if (options.active(state.task.key)) return;
        if (!state.operationId && !shown.has(state.request)) {
          shown.add(state.request);
          options.completed(state.task);
        }
        ack.completed = true;
      } else if (Object.keys(state.map).length) {
        try {
          if (finishAck(state, previousAck) && previousAck?.publications && (await Promise.all(
            Object.entries(previousAck.publications).map(([id, value]) => options.current(id, value)),
          )).every(Boolean)) return;
          ack.publications = Object.fromEntries(await Promise.all(Object.entries(state.map).map(async ([id, commits]) =>
            [id, await options.sync(id, commits)] as const)));
        } catch (error) {
          ack.error = error instanceof Error ? error.message : "병합 커밋의 지도 반영을 확인해 주세요.";
        }
      } else return;
      if (closed || JSON.stringify(ack) === JSON.stringify(previousAck)) return;
      const current = await readFinish(config, key);
      if (!current || !finishAck(current, ack) || current.state !== state.state) return;
      await writeFinishFile(path, ack);
    };
    const job = run().catch(error => console.error("PR 마무리 기록을 읽지 못했습니다.", error.message)).finally(() => {
      work.delete(key);
      if (again.delete(key)) refresh(key);
    });
    work.set(key, job);
  }

  const watcher = watch(root, {
    depth: 1, followSymlinks: false, usePolling: true, interval: 250,
    ignored(path) {
      if (path === root) return false;
      if (dirname(path) === root) return !taskKey(basename(path));
      return basename(path) !== "state.json";
    },
  });
  function onRecord(path: string) {
    if (basename(path) === "state.json" && dirname(dirname(path)) === root) refresh(basename(dirname(path)));
  }
  watcher.on("add", onRecord).on("change", onRecord).on("unlink", onRecord);
  watcher.on("error", error => console.error("PR 마무리 기록 감시를 확인해 주세요.", error));

  return {
    status(task: string) {
      const record = [...states.values()].find(state => state.task.key === task && state.state !== "completed");
      return record && { merged: record.pulls.length, required: record.required, error: record.error };
    },
    catalogChanged() {
      for (const [key, state] of states) if (state.state === "completed") refresh(key);
    },
    async current(key: string, request: string, id: string, publication: string) {
      if (!taskKey(key)) return false;
      const record = await readFinish(config, key);
      if (!record || record.request !== request || !Object.hasOwn(record.map, id) || await options.blocked(record)) return false;
      const ack = await readFinishFile<FinishAck>(join(finishFolder(config, key), "ack.json"));
      const result = ack?.publications?.[id];
      return Boolean(finishAck(record, ack) && result?.publication === publication && await options.current(id, result!));
    },
    async close() {
      closed = true;
      await watcher.close();
      await Promise.allSettled(work.values());
    },
  };
}
