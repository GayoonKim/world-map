import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { finishKey, readFinish, readFinishFile, withFinishLock, writeFinishFile } from "./finish-record.js";
import type { LocalClosureKind } from "./mcp-contract.js";
import type { WorkspacePreparationView } from "./plan.js";
import { git } from "./remote-sync.js";
import { isProtected } from "./sources.js";
import type { LocalClosurePlan, PreparationPlan, TaskCatalog } from "./tasks.js";

type Evidence = { path: string; sha256: string };
export type LocalCompletion = { kind: "commits"; worktrees: { path: string; commit: string; verification: Evidence }[] } |
  { kind: "report"; report: Evidence; acceptance: string[] };
export type LocalClosureInput = { taskId: string; taskKey: string; closureVersion: string; result?: LocalCompletion };
type LocalClosureRecord = {
  kind: LocalClosureKind; operationId: string; key: string; taskId: string; version: string; closedAt: string;
  result: { taskId: string; taskFolder: string; worktrees: string[]; outcome: "completed" | "cancelled"; evidence?: LocalCompletion };
};

const directory = (config: string) => join(config, "local-task-closure");
const recordPath = (config: string, id: string) => join(directory(config), finishKey(id) + ".json");

export function isLocalClosure(kind: string): kind is LocalClosureKind {
  return kind === "complete_local_task" || kind === "cancel_local_task";
}

export async function readLocalClosure(config: string, taskId: string): Promise<LocalClosureRecord | undefined> {
  const record = await readFinishFile<LocalClosureRecord>(recordPath(config, taskId));
  if (record && (record.taskId !== taskId || !isLocalClosure(record.kind) || record.result?.taskId !== taskId)) {
    throw new Error("로컬 작업 종료 기록을 확인해 주세요.");
  }
  return record;
}

async function evidenceFile(folder: string, evidence: Evidence, receipt = false) {
  const path = resolve(folder, evidence.path);
  const scoped = relative(folder, path);
  if (!scoped || scoped === ".." || scoped.startsWith(".." + sep) || isAbsolute(evidence.path) || isProtected(folder, path)) {
    throw new Error("검증 근거는 작업 폴더 안의 파일로 지정해 주세요.");
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (!before.isFile() || before.size === 0 || (receipt && before.size > 1_048_576) || await realpath(path) !== path) {
      throw new Error("검증 근거의 실제 파일을 확인해 주세요.");
    }
    const checksum = createHash("sha256");
    const chunks: Buffer[] = [];
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      checksum.update(chunk);
      if (receipt) chunks.push(chunk);
    }
    async function recheck() {
      const latest = await lstat(path);
      if (latest.dev !== before.dev || latest.ino !== before.ino || latest.size !== before.size ||
          latest.mtimeMs !== before.mtimeMs || latest.ctimeMs !== before.ctimeMs || await realpath(path) !== path) {
        throw new Error("검증 근거 파일이 바뀌었습니다. 다시 확인해 주세요.");
      }
    }
    if (checksum.digest("hex") !== evidence.sha256) throw new Error("검증 근거 파일이 바뀌었습니다. 다시 확인해 주세요.");
    await recheck();
    return { content: Buffer.concat(chunks), recheck };
  } finally { await file.close(); }
}

function paths(plan: LocalClosurePlan) {
  return (plan.preparation?.targets ?? []).map(target => join(plan.folder, target.path));
}

async function verifyCompletion(plan: LocalClosurePlan, result: LocalCompletion | undefined,
  prepared: (plan: PreparationPlan) => Promise<WorkspacePreparationView>) {
  if (!result) throw new Error("종료할 로컬 결과와 검증 근거를 지정해 주세요.");
  if (result.kind === "report") {
    if (plan.preparation || result.acceptance.length !== plan.acceptance.length ||
        plan.acceptance.some((criterion, index) => criterion !== result.acceptance[index])) {
      throw new Error("보고서 완료 기준을 현재 계획과 대조해 주세요.");
    }
    return [(await evidenceFile(plan.folder, result.report)).recheck];
  }
  const expected = paths(plan);
  const byPath = new Map(result.worktrees.map(tree => [tree.path, tree]));
  if (!plan.preparation || expected.length !== result.worktrees.length || !expected.every(path => byPath.has(path)) ||
      (await prepared(plan.preparation)).status !== "ready") {
    throw new Error("계획에 따라 준비한 모든 Worktree의 검증 결과를 지정해 주세요.");
  }
  return Promise.all(expected.map(async path => {
    const { commit, verification } = byPath.get(path)!;
    const { content, recheck } = await evidenceFile(plan.folder, verification, true);
    const check = JSON.parse(content.toString("utf8")) as { head?: string; checks?: { name?: string; exitCode?: number }[] };
    if (check?.head !== commit || !Array.isArray(check.checks) || !check.checks.length ||
        check.checks.some(item => typeof item?.name !== "string" || !item.name.trim() || item.exitCode !== 0)) {
      throw new Error("검증한 커밋과 통과한 로컬 검사 기록을 확인해 주세요.");
    }
    return async () => {
      const status = await git(path, "--no-optional-locks", "status", "--porcelain", "--untracked-files=all");
      if (status || await git(path, "rev-parse", "HEAD") !== commit) {
        throw new Error("검사 뒤 Worktree 또는 커밋이 바뀌었습니다. 다시 검증해 주세요.");
      }
      await recheck();
    };
  }));
}

export function closeLocalTask(config: string, catalog: TaskCatalog, kind: LocalClosureKind, operationId: string, input: LocalClosureInput,
  prepared: (plan: PreparationPlan) => Promise<WorkspacePreparationView>, blocked: (plan: LocalClosurePlan) => Promise<boolean>,
  isWorktree: (repositoryId: string, path: string) => Promise<boolean>) {
  const { taskId, taskKey, closureVersion, result } = input;
  const key = finishKey(taskId);
  return withFinishLock(config, key, async () => {
    const existing = await readLocalClosure(config, taskId);
    if (existing) {
      if (existing.operationId !== operationId) throw new Error("이미 종료된 작업입니다.");
      catalog.removeLocallyClosed(existing.key);
      return existing.result;
    }
    async function current() {
      const plan = await catalog.localClosure(taskId, taskKey);
      if (plan.version !== closureVersion) throw new Error("작업 계획이 바뀌었습니다. 최신 계획을 다시 승인해 주세요.");
      if (await readFinish(config, key) || await blocked(plan)) throw new Error("이 작업의 진행 중 실행이나 PR 마무리를 먼저 확인해 주세요.");
      if (kind === "complete_local_task" && plan.linkedPulls.length) throw new Error("연결된 PR은 PR 마무리 흐름으로 처리해 주세요.");
      return plan;
    }
    const plan = await current();
    const worktrees = (await Promise.all((plan.preparation?.targets ?? []).map(async target => {
      const path = join(plan.folder, target.path);
      return await isWorktree(target.repositoryId, path) ? path : undefined;
    }))).filter(path => path !== undefined);
    await mkdir(directory(config), { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    const latest = await current();
    if (kind === "complete_local_task") {
      const recheck = await verifyCompletion(latest, result, prepared);
      if ((await catalog.localClosure(taskId, taskKey)).version !== closureVersion) {
        throw new Error("작업 계획이 바뀌었습니다. 최신 계획을 다시 승인해 주세요.");
      }
      await Promise.all(recheck.map(verify => verify()));
    }
    const record: LocalClosureRecord = { kind, operationId, key: taskKey, taskId, version: closureVersion, closedAt: new Date().toISOString(),
      result: { taskId, taskFolder: plan.folder, worktrees, outcome: kind === "complete_local_task" ? "completed" : "cancelled", evidence: result } };
    await writeFinishFile(recordPath(config, taskId), record);
    catalog.removeLocallyClosed(taskKey);
    return record.result;
  });
}
