import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import koffi from "koffi";
import type { CompletedTask } from "./plan.js";
import type { MergedPull } from "./remote-sync.js";

export const sha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
export const taskKey = (value: unknown): value is string => typeof value === "string" && /^task-[a-f0-9]{64}$/.test(value);
export const finishKey = (id: string) => "task-" + createHash("sha256").update(id).digest("hex");
export const finishRoot = (config: string) => join(config, "finish-pr");
export const finishFolder = (config: string, key: string) => join(finishRoot(config), key);

export type Publication = { tip: string; publication: string };
export type FinishRecord = {
  task: CompletedTask;
  id: string;
  request: string;
  attempt: string;
  operationId?: string;
  version: string;
  scopes: Record<string, { plan: string; completion: string; approvedVersion?: string; pulls: string[] }>;
  approvals: Record<string, { head: string; branch: string; completion: string; attempted?: boolean }>;
  pulls: MergedPull[];
  required: number;
  map: Record<string, string[]>;
  state: "waiting" | "removing" | "completed";
  error?: string;
};
export type FinishAck = {
  request: string;
  attempt: string;
  version: string;
  map: Record<string, string[]>;
  publications?: Record<string, Publication>;
  error?: string;
  completed?: boolean;
};

async function directory(path: string, create: boolean): Promise<boolean> {
  if (create) await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info) return false;
  if (!info.isDirectory() || await realpath(path) !== path) throw new Error("PR 마무리 기록 경로를 확인해 주세요.");
  return true;
}

export async function readFinishFile<T>(path: string, maxBytes = 1_048_576): Promise<T | undefined> {
  return readRecordFile<T>(path, maxBytes);
}

export async function readRecordFile<T>(path: string, maxBytes = 1_048_576): Promise<T | undefined> {
  if (!await directory(dirname(path), false)) return;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!file) return;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maxBytes) throw new Error("기록 파일의 형식과 크기를 확인해 주세요.");
    return JSON.parse(await file.readFile("utf8")) as T;
  } finally { await file.close(); }
}

export async function writeFinishFile(path: string, value: unknown): Promise<void> {
  await writeRecordFile(path, value);
}

export async function writeRecordFile(path: string, value: unknown,
  verify?: (temporary: string) => Promise<void>): Promise<void> {
  if (!await directory(dirname(path), false)) throw new Error("기록 폴더를 확인해 주세요.");
  const temporary = join(dirname(path), randomUUID() + ".tmp");
  try {
    await writeFile(temporary, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 });
    if (verify) await verify(temporary);
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

export async function readFinish(config: string, key: string): Promise<FinishRecord | undefined> {
  if (!taskKey(key)) throw new Error("PR을 마무리할 작업을 확인해 주세요.");
  const record = await readFinishFile<FinishRecord>(join(finishFolder(config, key), "state.json"));
  if (!record) return;
  if (typeof record.id !== "string" || finishKey(record.id) !== key || typeof record.task?.key !== "string" ||
      (!/^[a-f0-9-]{36}$/.test(record.request) || !/^[a-f0-9-]{36}$/.test(record.attempt)) || !["waiting", "removing", "completed"].includes(record.state) ||
      !record.scopes || !record.approvals || !Array.isArray(record.pulls) ||
      !Number.isSafeInteger(record.required) || record.required < 1 ||
      !record.map || typeof record.map !== "object" || Array.isArray(record.map) ||
      Object.values(record.map).some(commits => !Array.isArray(commits) || !commits.length || !commits.every(sha))) {
    throw new Error("PR 마무리 기록을 확인해 주세요.");
  }
  return record;
}

export class FinishBusy extends Error {
  constructor() { super("같은 작업에서 마무리 또는 구현 준비를 진행 중입니다. 끝난 뒤 다시 시도해 주세요."); }
}

// Keep the lock file at a stable inode. The OS releases the lock if the process exits.
export async function withFinishLock<T>(config: string, key: string, run: () => Promise<T>, shared = false): Promise<T> {
  if (!taskKey(key)) throw new Error("PR을 마무리할 작업을 확인해 주세요.");
  await directory(config, false);
  const locks = join(config, "finish-pr-locks");
  await directory(locks, true);
  return withRecordLock(join(locks, key + ".lock"), run, shared);
}

export async function withRecordLock<T>(path: string, run: () => Promise<T>, shared = false): Promise<T> {
  if (process.platform === "win32") {
    const library = koffi.load("kernel32.dll");
    const openExclusive = library.func("intptr_t __stdcall CreateFileW(str16, uint32, uint32, void *, uint32, uint32, void *)");
    const close = library.func("int __stdcall CloseHandle(intptr_t)");
    try {
      const handle = openExclusive(path, 0x80000000, shared ? 1 : 0, null, 4, 0x00200080, null);
      if (handle === -1 || handle === -1n) throw new FinishBusy();
      try { return await run(); } finally { close(handle); }
    } finally { library.unload(); }
  }
  const library = koffi.load(null);
  const flock = library.func("int flock(int, int)");
  try {
    const file = await open(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    try {
      if (!(await file.stat()).isFile() || flock(file.fd, (shared ? 1 : 2) | 4) !== 0) throw new FinishBusy();
      return await run();
    } finally { await file.close(); }
  } finally { library.unload(); }
}

export async function prepareFinishFolder(config: string, key: string): Promise<string> {
  if (!taskKey(key)) throw new Error("PR을 마무리할 작업을 확인해 주세요.");
  await directory(finishRoot(config), true);
  const folder = finishFolder(config, key);
  await directory(folder, true);
  return folder;
}

export function finishAck(record: FinishRecord, ack: FinishAck | undefined): boolean {
  const basis = (map: FinishRecord["map"]) => JSON.stringify(Object.keys(map).sort().map(id => [id, [...map[id]].sort()]));
  return Boolean(ack?.request === record.request && ack.version === record.version && ack.attempt === record.attempt && ack.map && basis(ack.map) === basis(record.map));
}
