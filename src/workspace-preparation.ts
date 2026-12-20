import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { RequestError } from "./local-http.js";
import type { WorkspacePreparationView } from "./plan.js";
import { isProtected } from "./sources.js";
import type { PreparationPlan } from "./tasks.js";
import { includesCommit } from "./remote-sync.js";
import { sha, writeFinishFile } from "./finish-record.js";

type Git = (repository: string, ...args: string[]) => Promise<string>;
type Verify = (worktree: string, repository: string) => Promise<{ dev: number; ino: number }>;
type Status = WorkspacePreparationView["status"];
export type CleanupTarget = { id: string; tip: string; mergedHead: boolean };
type PreparationRecord = { status: Exclude<Status, "review">; error?: string };
export type PreparationBases = Record<string, string>;
type ApproveBases = () => Promise<PreparationBases | undefined>;
const rmdirEmpty = (path: string) => rmdir(path).then(() => true, () => false);
const identity = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

async function missing(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
}

async function readRecord(path: string): Promise<string | undefined> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!file) return;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 8192) throw new Error("작업 공간 준비 기록을 확인해 주세요.");
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

export function workspacePreparation(
  config: string, repositoryPath: (id: string) => string | undefined, git: Git, verify: Verify, changed: (task: string) => void,
  exclusive?: (id: string, run: () => Promise<void>, wait?: boolean) => Promise<void>,
) {
  const directory = join(config, "workspace-preparation");
  const running = new Map<string, Promise<void>>();
  const statePath = (plan: PreparationPlan) => join(directory, plan.planVersion + ".json");
  const workspaces = (plan: PreparationPlan) => plan.targets.map(target => join(plan.folder, target.path));
  const preparing = (plan: PreparationPlan) => workspaces(plan).some(path => running.has(path));

  async function state(path: string, value?: PreparationRecord, preserveCurrent = false): Promise<PreparationRecord | undefined> {
    if (!value && !await missing(directory)) return;
    if (value) await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    if (await realpath(directory) !== directory || !(await lstat(directory)).isDirectory()) {
      throw new Error("작업 공간 준비 기록의 실제 경로를 확인해 주세요.");
    }
    if (!value) {
      const text = await readRecord(path);
      return text ? JSON.parse(text) as PreparationRecord : undefined;
    }
    const temporary = join(directory, randomUUID() + ".tmp");
    try {
      await writeFile(temporary, JSON.stringify(value) + "\n", { mode: 0o600, flag: "wx" });
      if (preserveCurrent) {
        await link(temporary, path).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        });
      } else await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  const basesPath = (version: string) => join(directory, version + ".bases.json");

  async function readBases(version: string): Promise<PreparationBases | undefined> {
    if (!await missing(directory)) return;
    if (await realpath(directory) !== directory || !(await lstat(directory)).isDirectory()) {
      throw new Error("작업 공간 기준 기록 폴더를 확인해 주세요.");
    }
    const data = await readRecord(basesPath(version));
    if (!data) return;
    const bases: unknown = JSON.parse(data);
    if (typeof bases !== "object" || !bases || Array.isArray(bases) || !Object.values(bases).every(sha)) {
      throw new Error("고정한 작업 공간 기준 커밋을 확인해 주세요.");
    }
    return bases as PreparationBases;
  }

  async function pinnedPlan(plan: PreparationPlan): Promise<PreparationPlan> {
    const single = plan.targets.every(target => target.phaseId !== undefined) && !plan.coveredPhases;
    const versions = await Promise.all((plan.coveredPhases ?? []).map(async ({ id, version }) =>
      [id, await readBases(version)] as const));
    const scoped = new Map(versions);
    const bases = single ? await readBases(plan.planVersion) : undefined;
    return { ...plan, targets: plan.targets.map(target => {
      const pinned = bases ?? scoped.get(target.phaseId ?? "");
      if (!pinned) return target;
      if (!Object.hasOwn(pinned, target.repositoryId)) throw new Error("고정한 기준과 수정할 저장소가 일치하지 않습니다.");
      return { ...target, baseCommit: pinned[target.repositoryId] };
    }) };
  }

  async function resolve(plan: PreparationPlan, bases?: PreparationBases) {
    const folder = await lstat(plan.folder);
    if (!folder.isDirectory() || await realpath(plan.folder) !== plan.folder) throw new Error("작업 폴더의 실제 경로를 확인해 주세요.");
    const targetPlan = bases
      ? { ...plan, targets: plan.targets.map(target => ({ ...target, baseCommit: bases[target.repositoryId] })) }
      : await pinnedPlan(plan);
    return targetPlan.targets.map(target => {
      const repository = repositoryPath(target.repositoryId);
      if (!repository) throw new Error(target.repositoryId + " 저장소를 등록한 뒤 다시 시도해 주세요.");
      const worktree = join(plan.folder, target.path);
      if (worktree === plan.folder || isProtected(plan.folder, worktree)) {
        throw new Error("작업 공간의 경로를 확인해 주세요. " + target.path);
      }
      const id = identity([plan.folder, folder.dev, folder.ino, plan.id, target.id, target.repositoryId, repository, target.path, target.baseCommit]);
      return { ...target, repository, worktree, id, branch: "worldmap/" + id };
    });
  }

  type Target = Awaited<ReturnType<typeof resolve>>[number];
  const attemptPath = (target: Target) => join(directory, target.id + ".attempt");
  const readyPath = (target: Target) => join(directory, target.id + ".ready");
  const started = async (target: Target) => await readRecord(attemptPath(target)) === target.id + "\n";

  async function verifyRepository(target: Target): Promise<void> {
    if (await realpath(target.repository) !== target.repository ||
        await realpath(await git(target.repository, "rev-parse", "--show-toplevel")) !== target.repository) {
      throw new Error("등록된 Git 저장소의 최상위 폴더를 확인해 주세요.");
    }
  }

  async function checkParents(folder: string, path: string, create = false) {
    let parent = folder;
    for (const part of relative(folder, dirname(path)).split(sep).filter(Boolean)) {
      parent = join(parent, part);
      let info = await missing(parent);
      if (!info && create) {
        await mkdir(parent, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        });
        info = await lstat(parent);
      }
      if (!info) return;
      if (!info.isDirectory() || await realpath(parent) !== parent) {
        throw new Error("작업 공간의 경로가 다른 폴더로 이어집니다. " + relative(folder, parent));
      }
    }
  }

  async function marker(target: Target) {
    await verifyRepository(target);
    const worktree = await verify(target.worktree, target.repository);
    const commonOutput = await git(target.repository, "rev-parse", "--path-format=absolute", "--git-common-dir");
    const adminOutput = await git(target.worktree, "rev-parse", "--absolute-git-dir");
    const common = await realpath(commonOutput);
    const admin = await realpath(adminOutput);
    if (dirname(admin) !== join(common, "worktrees")) throw new Error("전용 작업 공간의 Git 등록 위치를 확인해 주세요.");
    const { dev, ino } = await lstat(admin);
    return { path: join(admin, "worldmap-workspace-id"), stamp: identity([target.id, worktree, dev, ino]) + "\n" };
  }

  async function seal(path: string, stamp: string): Promise<void> {
    await writeFile(path, stamp, { mode: 0o600, flag: "wx" }).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST" || await readRecord(path) !== stamp) throw error;
    });
  }

  async function owns(target: Target, mode: "inspect" | "resume" | "created" = "inspect") {
    if (!await missing(target.worktree)) return false;
    const { path, stamp } = await marker(target);
    const branch = await git(target.worktree, "symbolic-ref", "-q", "HEAD").catch(() => "");
    if (branch !== "refs/heads/" + target.branch) throw new Error("기존 폴더는 이 계획의 전용 작업 공간이 아닙니다. " + target.path);
    const finished = await readRecord(readyPath(target));
    const stored = await readRecord(path);
    if (finished && (finished !== stamp || stored !== stamp)) {
      throw new Error("이미 준비한 작업 공간의 식별값이 바뀌었습니다. " + target.path);
    }
    if (stored === stamp) {
      if (!await git(target.worktree, "merge-base", "--is-ancestor", target.baseCommit, "HEAD").then(() => true, () => false)) {
        throw new Error("작업 공간이 승인한 기준 커밋에서 이어지지 않습니다. " + target.path);
      }
    } else if (mode === "created" && !finished && stored === undefined && await git(target.worktree, "rev-parse", "HEAD") === target.baseCommit) {
      await seal(path, stamp);
    } else throw new Error("기존 작업 공간의 생성 기록을 확인해 주세요. " + target.path);
    if (mode !== "inspect" && !finished) await seal(readyPath(target), stamp);
    return Boolean(finished || mode !== "inspect");
  }

  async function view(plan: PreparationPlan): Promise<WorkspacePreparationView> {
    const pinned = await pinnedPlan(plan);
    const workspaces = pinned.targets.map(target => ({
      repository: basename(repositoryPath(target.repositoryId) ?? target.repositoryId), path: target.path, baseCommit: target.baseCommit,
      phaseId: target.phaseId,
    }));
    const result = (status: Status, error?: string) => ({ planVersion: plan.planVersion, workspaces, status, error });
    if (preparing(plan)) return result("preparing");
    const path = statePath(plan);
    const current = await state(path);
    const legacy = !current && plan.legacyPlanVersion && plan.legacyPlanVersion !== plan.planVersion
      ? await state(join(directory, plan.legacyPlanVersion + ".json")) : undefined;
    const record = current ?? legacy;
    if (!record) return result("review");
    try {
      const candidates = await resolve(plan);
      for (const target of candidates) if (!await started(target) || !await owns(target)) {
        return result("failed", record.error ?? "준비가 끝나지 않은 작업 공간이 있습니다. 작업을 다시 이어 주세요.");
      }
      if (legacy) await state(path, { status: "ready" }, true);
      if (preparing(plan)) return result("preparing");
      return result("ready");
    } catch {
      return result("failed", record.error ?? "작업 공간의 위치와 Git 등록을 확인한 뒤 다시 시도해 주세요.");
    }
  }

  async function saveBases(plan: PreparationPlan, bases: PreparationBases, recheck: () => Promise<void>) {
    const keys = new Set(plan.targets.map(target => target.repositoryId));
    if (keys.size !== Object.keys(bases).length ||
        [...keys].some(id => !Object.hasOwn(bases, id) || !sha(bases[id]))) {
      throw new Error("승인한 작업 공간 기준과 수정할 저장소가 일치하지 않습니다.");
    }
    const existing = await readBases(plan.planVersion);
    if (existing) {
      if (Object.keys(existing).length !== keys.size || [...keys].some(id => existing[id] !== bases[id])) {
        throw new Error("이미 승인한 이 단계의 작업 공간 기준을 사용해 주세요.");
      }
      return;
    }
    for (const target of await resolve(plan, bases)) {
      if (await missing(target.worktree) && !await owns(target)) {
        throw new Error("기존 작업 공간의 생성 기록을 확인해 주세요. " + target.path);
      }
    }
    const path = basesPath(plan.planVersion);
    await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    await recheck();
    await writeFinishFile(path, bases);
  }

  async function approve(plan: PreparationPlan, getPlan: () => Promise<PreparationPlan>, approveBases?: ApproveBases) {
    if (preparing(plan)) return view(plan);
    const path = statePath(plan);
    const currentPlan = async () => {
      if ((await getPlan()).planVersion !== plan.planVersion) {
        throw new Error("검토한 뒤 계획이 바뀌었습니다. 최신 계획을 확인하고 다시 승인해 주세요.");
      }
    };
    let enteredPreparation = false;
    let failed: string | undefined;
    const preparation = async () => {
      if (approveBases) {
        await currentPlan();
        const bases = await approveBases();
        if (bases) await saveBases(plan, bases, currentPlan);
      }
      await state(path, { status: "preparing" });
      enteredPreparation = true;
      await currentPlan();
      for (const path of plan.otherLayoutPaths ?? []) {
        if (await missing(join(plan.folder, path))) {
          throw new Error("다른 PR 제출 방식으로 사용한 작업 공간이 있습니다. 기존 변경과 브랜치를 확인해 주세요.");
        }
      }
      const candidates = await resolve(plan);
      // 모든 기준과 경로를 확인한 뒤 저장소에 첫 변경을 만든다.
      for (const target of candidates) {
        try {
          await checkParents(plan.folder, target.worktree);
          await verifyRepository(target);
          if (await git(target.repository, "cat-file", "-t", target.baseCommit) !== "commit") throw new Error();
        } catch (error) {
          throw new Error(basename(target.repository) + "의 기준 커밋과 작업 공간 경로를 확인해 주세요. " +
            (error instanceof Error && error.message.startsWith("작업 공간") ? error.message : target.path));
        }
      }
      for (const target of candidates) {
        await currentPlan();
        try {
          await verifyRepository(target);
          const priorAttempt = await started(target);
          const existing = await missing(target.worktree);
          if (existing && !priorAttempt) throw new Error("이미 있는 폴더는 작업 공간으로 인수할 수 없습니다.");
          if (!existing && await readRecord(readyPath(target))) throw new Error("이미 준비한 작업 공간의 위치를 확인해 주세요.");
          if (priorAttempt && existing && await owns(target, "resume")) continue;
          const ref = await git(target.repository, "show-ref", "--verify", "--hash", "refs/heads/" + target.branch).catch(() => "");
          if (ref) throw new Error("동일한 이름의 작업 브랜치를 확인해 주세요.");
          await checkParents(plan.folder, target.worktree, true);
          await currentPlan();
          if (!priorAttempt) await writeFile(attemptPath(target), target.id + "\n", { mode: 0o600, flag: "wx" });
          if (approveBases) await currentPlan();
          await git(target.repository, "worktree", "add", "--quiet", "-b", target.branch, "--", target.worktree, target.baseCommit);
          if (!await owns(target, "created")) throw new Error("생성한 작업 공간을 확인해 주세요.");
        } catch (error) {
          const detail = error instanceof Error && !("code" in error) ? error.message : "Git 작업 공간을 만들 수 없습니다. 경로와 쓰기 권한을 확인해 주세요.";
          throw new Error(basename(target.repository) + " / " + target.path + " / " + detail);
        }
      }
      await currentPlan();
      for (const { version } of plan.coveredPhases ?? []) await state(join(directory, version + ".json"), { status: "ready" });
      await state(path, { status: "ready" });
    };
    const job = (exclusive ? exclusive(plan.id, preparation, Boolean(approveBases)) : preparation()).catch(async error => {
      const detail = error instanceof Error && !("code" in error) ? error.message : "작업 공간 준비 기록과 경로의 쓰기 권한을 확인해 주세요.";
      failed = detail;
      if (enteredPreparation || !approveBases) await state(path, { status: "failed", error: detail });
    }).catch(() => { console.error("작업 공간 준비 상태를 저장할 수 없습니다."); }).finally(() => {
      for (const path of workspaces(plan)) running.delete(path);
      changed(plan.id);
    });
    for (const path of workspaces(plan)) running.set(path, job);
    changed(plan.id);
    if (approveBases) await job;
    const result = await view(plan);
    return failed ? { ...result, status: "failed" as const, error: failed } : result;
  }

  function localFiles(worktree: string): Promise<string> {
    return git(worktree, "status", "--porcelain", "--untracked-files=all", "--ignored=matching");
  }

  async function inspectCleanup(plan: PreparationPlan, commits?: ReadonlyMap<string, { tip: string; heads: string[] }>): Promise<CleanupTarget[]> {
    if (preparing(plan)) throw new Error("작업 공간 준비가 끝난 뒤 정리할 수 있습니다.");
    const results = [];
    for (const target of await resolve(plan)) {
      await checkParents(plan.folder, target.worktree);
      if (!await started(target) || !await owns(target)) throw new Error("정리할 전용 작업 공간의 소유권을 확인해 주세요.");
      if (await localFiles(target.worktree)) {
        throw new Error("전용 작업 공간의 미커밋 변경과 Git에서 제외한 파일을 확인해 주세요.");
      }
      const tip = await git(target.worktree, "rev-parse", "HEAD");
      if (!commits) {
        results.push({ id: target.id, tip, mergedHead: false });
        continue;
      }
      const proof = commits.get(target.repositoryId);
      if (!proof) throw new Error("전용 작업 공간의 변경이 공개된 브랜치에 반영됐는지 확인해 주세요.");
      const ancestor = await includesCommit(target.repository, tip, proof.tip);
      const mergedHead = !ancestor && proof.heads.includes(tip);
      if (!ancestor && !mergedHead) throw new Error("전용 작업 공간에 병합을 확인하지 못한 로컬 커밋이 있습니다.");
      results.push({ id: target.id, tip, mergedHead });
    }
    return results;
  }

  async function alreadyRemoved(plan: PreparationPlan, cleanup: CleanupTarget[]): Promise<boolean> {
    const targets = await resolve(plan);
    for (const target of targets) {
      await checkParents(plan.folder, target.worktree);
      await verifyRepository(target);
      if (await missing(target.worktree) || await git(target.repository, "show-ref", "--verify", "--hash",
        "refs/heads/" + target.branch).catch(() => "")) return false;
    }
    if (targets.length !== cleanup.length || targets.some(target => !cleanup.some(item => item.id === target.id))) {
      throw new Error("이전에 정리한 전용 작업 공간과 최신 계획을 대조해 주세요.");
    }
    return true;
  }

  async function removePrepared(plan: PreparationPlan, cleanup: CleanupTarget[], recheck: () => Promise<void>) {
    if (preparing(plan)) throw new Error("작업 공간 준비가 끝난 뒤 정리할 수 있습니다.");
    const targets = await resolve(plan);
    if (targets.length !== cleanup.length) throw new Error("정리 대상 작업 공간이 바뀌었습니다.");
    const selected = [];
    for (const target of targets) {
      const expected = cleanup.find(item => item.id === target.id);
      if (!expected) throw new Error("정리 대상 작업 공간의 이전 기록을 확인해 주세요.");
      await checkParents(plan.folder, target.worktree);
      await verifyRepository(target);
      const current = await missing(target.worktree);
      const ref = "refs/heads/" + target.branch;
      const branchTip = await git(target.repository, "show-ref", "--verify", "--hash", ref).catch(() => "");
      if (branchTip && branchTip !== expected.tip) throw new Error("정리 전에 작업 브랜치의 커밋이 바뀌었습니다.");
      if (current && (!await owns(target) || branchTip !== expected.tip || await localFiles(target.worktree))) {
        throw new Error("정리 전에 전용 작업 공간이나 로컬 파일이 바뀌었습니다.");
      }
      selected.push({ target, expected, current, ref, branchTip });
    }
    for (const { target, expected, current, ref, branchTip } of selected) {
      await recheck();
      if (current) {
        if (!await owns(target) || await git(target.worktree, "rev-parse", "HEAD") !== expected.tip || await localFiles(target.worktree)) {
          throw new Error("삭제 직전에 전용 작업 공간이 바뀌었습니다.");
        }
        await git(target.repository, "worktree", "remove", "--", target.worktree);
      }
      if (branchTip) {
        await recheck();
        const list = (await git(target.repository, "worktree", "list", "--porcelain")).split("\n");
        if (list.includes("branch " + ref) || list.includes("worktree " + target.worktree)) {
          throw new Error("다른 작업에서 같은 브랜치나 전용 작업 공간을 사용하고 있습니다.");
        }
        if (expected.mergedHead) await git(target.repository, "update-ref", "-d", ref, expected.tip);
        else await git(target.repository, "branch", "-d", "--", target.branch);
      }
      let parent = dirname(target.worktree);
      while (parent !== plan.folder) {
        if (!await rmdirEmpty(parent)) break;
        parent = dirname(parent);
      }
    }
  }

  return {
    view,
    inspectCleanup,
    alreadyRemoved,
    removePrepared,
    pinnedBases: (plan: PreparationPlan) => readBases(plan.planVersion),
    async approve(plan: PreparationPlan, planVersion: string, getPlan: () => Promise<PreparationPlan>, approveBases?: ApproveBases) {
      if (planVersion !== plan.planVersion) throw new RequestError(409, "검토한 뒤 계획이 바뀌었습니다. 최신 계획을 확인하고 다시 승인해 주세요.");
      return approve(plan, getPlan, approveBases);
    },
    async wait(plan: PreparationPlan) {
      await Promise.all(workspaces(plan).map(path => running.get(path)));
      return view(plan);
    },
    async close() { await Promise.allSettled(new Set(running.values())); },
  };
}
