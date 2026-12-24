import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, realpath, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { RequestError } from "./local-http.js";
import { commonPlanName, isPhaseFile, type CompletedTask } from "./plan.js";
import { pullReviewFile } from "./pr-review.js";
import { pullPollingMilliseconds } from "./pull-query-budget.js";
import { pullQueryQueue, PullRetryError, type PullRetry } from "./pull-query-queue.js";
import { mergedPullBatch, type MergedPull, type PullLookup, type PullReference, type RemoteBranch } from "./remote-sync.js";
import { readSource } from "./sources.js";
import { taskThreadFileName, type CompletionPlan, type PreparationPlan, type TaskCatalog } from "./tasks.js";
import type { CleanupTarget } from "./workspace-preparation.js";

const validCompletionRequest = (value: unknown): value is string => typeof value === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
type Ticket = { key: string; id: string; planVersion: string; phaseVersions?: ReadonlyMap<string, string>;
  expires?: number };
type Published = { tip: string; publication: string };
type FileReceipt = { name: string; digest: string };
type Removal = { targets: CleanupTarget[]; files: (FileReceipt & { phaseId?: string })[];
  groups: { id: string; merges: string[] }[]; reviewDigest?: string | null; pinnedPulls?: FileReceipt[];
};
type Record = {
  key: string; id: string; phaseId?: string; request: string; version: string; relinkVersion?: string; summary: CompletedTask;
  state: "waiting" | "cleaning" | "files" | "completed"; removal?: Removal; folder: string; dev: number; ino: number;
  phaseWorktrees?: string[];
  pulls?: FileReceipt[];
  reviewRequirement?: "v3" | "present";
  reviewParked?: true;
  cleanupOperation?: string;
};
type UnconfirmedPull = { target: PullLookup; query?: Promise<MergedPull | undefined> };
type Job = {
  record: Record; work?: Promise<void>; error?: string; removing?: boolean; merged?: number; retries?: Map<string, PullRetry>;
  unconfirmed?: Map<string, UnconfirmedPull>;
};
type PullRound = Map<string, Promise<MergedPull | undefined>>;

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const concurrentPullBatches = 8;
const pullKey = (ref: PullReference, branch: string) => JSON.stringify([ref.repository, ref.number, branch]);
const isPullReceiptName = (value: unknown): value is string =>
  typeof value === "string" && /^worldmap-merged-pr-[a-f0-9]{64}\.json$/.test(value);
const pullReceiptName = (ref: PullReference, branch: string) =>
  "worldmap-merged-pr-" + digest(pullKey(ref, branch)) + ".json";
const validPullReceipts = (receipts: unknown): receipts is FileReceipt[] => Array.isArray(receipts) &&
  receipts.every(item => isPullReceiptName(item?.name) && typeof item.digest === "string" && /^[a-f0-9]{64}$/.test(item.digest));
const groupsBasis = (groups: Removal["groups"]) =>
  groups.map(({ id, merges }) => JSON.stringify([id, [...new Set(merges)].sort()])).sort().join("\n");
const pullSaveError = "PR 병합 확인 기록을 저장하지 못했습니다. 작업 폴더와 World Map의 저장 경로를 확인해 주세요.";
const reviewChangedError = "정리 중 PR 검토 기록이 바뀌었습니다. 남은 작업 파일을 보존했습니다. 상위 작업의 검토 기록을 확인해 주세요.";
const planChangedError = "마무리 요청 이후 계획이 바뀌었습니다. 최신 계획에 연결된 PR을 확인하고 다시 요청해 주세요.";
function requiredReview(prior: Record["reviewRequirement"], observed: CompletionPlan["reviewState"]): Record["reviewRequirement"] {
  if (prior === "v3" || observed === "v3") return "v3";
  return prior ?? (observed === "unreadable" ? "present" : undefined);
}
class PullLinksChanged extends Error {}
class ReviewPreserved extends Error {}

async function saveFile(path: string, content: string, replace = true, recheck?: () => Promise<void>) {
  const temporary = join(dirname(path), randomUUID() + ".tmp");
  try {
    await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
    if (replace) {
      await recheck?.();
      await rename(temporary, path);
    } else await link(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

function describesPull(content: string, ref: PullReference, branch: string) {
  try {
    const pull = JSON.parse(content) as Partial<MergedPull> | null;
    return pull?.repository === ref.repository && pull.number === ref.number && pull.base === branch;
  } catch { return false; }
}

export const completionSlot = (key: string, id: string, phaseId?: string) =>
  digest(JSON.stringify(phaseId === undefined ? [key, id] : [key, id, phaseId]));

export function remoteCompletion(config: string, catalog: () => TaskCatalog | undefined, dependencies: {
  busy(plan: CompletionPlan): Promise<boolean>;
  remote(id: string): RemoteBranch | undefined;
  sync(id: string, commits: string[]): Promise<Published>;
  current(id: string, published: Published): Promise<boolean>;
  cleanup(plan: CompletionPlan, refs?: ReadonlyMap<string, { tip: string; heads: string[] }>): Promise<CleanupTarget[]>;
  alreadyRemoved(plan: CompletionPlan, targets: CleanupTarget[]): Promise<boolean>;
  remove(plan: CompletionPlan, targets: CleanupTarget[], recheck: () => Promise<void>): Promise<void>;
  changed(key: string, id: string): void;
  suppliedPull?: (ref: PullReference, branch: string) => MergedPull | undefined;
  exclusive?: (id: string, run: () => Promise<void>) => Promise<void>;
  register?: (id: string, run: () => Promise<void>) => Promise<void>;
  transferred?: (id: string) => Promise<boolean>;
}) {
  const directory = join(config, "remote-completion");
  const tickets = new Map<string, Ticket>();
  const active = new Map<string, Job>();
  const resuming = new Set<string>();
  const arming = new Map<string, Promise<void>>();
  const pulls = dependencies.suppliedPull ? undefined :
    pullQueryQueue(concurrentPullBatches, (targets, control) => mergedPullBatch(config, targets, control));
  let closed = false;
  const slot = completionSlot;
  const path = (key: string, id: string, phaseId?: string) => join(directory, slot(key, id, phaseId) + ".json");
  const phasesFor = (key: string, id: string) => catalog()?.taskContext(key, id)?.phaseVersions?.keys() ?? [];
  const busy = (job: Job) => job.record.phaseId === undefined &&
    [...tickets.values()].some(ticket => (ticket.expires === undefined || ticket.expires > Date.now()) &&
      ticket.key === job.record.key && ticket.id === job.record.id);

  function claimCleanup(job: Job): boolean {
    if (closed || busy(job)) return false;
    if (job.record.phaseId === undefined) job.removing = true;
    return true;
  }

  async function folder(create = false) {
    if (create) await mkdir(directory, { mode: 0o700 }).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
    const info = await lstat(directory).catch(error => {
      if (!missing(error)) throw error;
    });
    if (!info) return false;
    if (!info.isDirectory() || await realpath(directory) !== directory) throw new Error("마무리 기록의 저장 경로를 확인해 주세요.");
    return true;
  }

  async function load(key: string, id: string, phaseId?: string): Promise<Record | undefined> {
    if (!await folder()) return;
    const handle = await open(path(key, id, phaseId), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
      if (!missing(error)) throw error;
    });
    if (!handle) return;
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > 1_048_576) throw new Error("마무리 기록을 확인해 주세요.");
      const record = JSON.parse(await handle.readFile("utf8")) as Record;
      if (record.key !== key || record.id !== id || record.phaseId !== phaseId || !validCompletionRequest(record.request) ||
          !["waiting", "cleaning", "files", "completed"].includes(record.state) ||
          (record.relinkVersion !== undefined && (typeof record.relinkVersion !== "string" || !/^[a-f0-9]{64}$/.test(record.relinkVersion))) ||
          (record.reviewRequirement !== undefined && !["v3", "present"].includes(record.reviewRequirement)) ||
          (record.reviewParked !== undefined && record.reviewParked !== true) ||
          (record.cleanupOperation !== undefined && !validCompletionRequest(record.cleanupOperation)) ||
          (record.removal !== undefined && !Array.isArray(record.removal?.files)) ||
          (record.removal?.pinnedPulls !== undefined && !validPullReceipts(record.removal.pinnedPulls)) ||
          (record.removal?.reviewDigest != null &&
            (typeof record.removal.reviewDigest !== "string" || !/^[a-f0-9]{64}$/.test(record.removal.reviewDigest))) ||
          (record.pulls !== undefined && !validPullReceipts(record.pulls))) {
        throw new Error("마무리 기록을 확인해 주세요.");
      }
      if (record.removal) {
        record.removal.files = record.removal.files.filter(item => item.name !== taskThreadFileName(record.id, item.phaseId));
      }
      // 공통 계획이 남아 있으면 임시 종료 전 저장된 완료 기록에서 정리를 재개한다.
      if (record.phaseId === undefined && record.state === "completed" && await sameFolder(record) &&
          await fileDigest(record.folder, commonPlanName) !== undefined) record.state = "files";
      return record;
    } finally { await handle.close(); }
  }

  async function save(record: Record) {
    await folder(true);
    await saveFile(path(record.key, record.id, record.phaseId), JSON.stringify(record) + "\n");
  }

  async function sameFolder(record: Record) {
    if (dirname(record.folder) !== catalog()?.root || basename(record.folder) !== record.key) return false;
    const info = await lstat(record.folder).catch(error => {
      if (!missing(error)) throw error;
    });
    return Boolean(info?.isDirectory() && info.dev === record.dev && info.ino === record.ino &&
      await realpath(record.folder) === record.folder);
  }

  async function checkFolder(record: Record) {
    if (!await sameFolder(record)) throw new Error("마무리 요청 당시의 작업 폴더를 확인해 주세요.");
  }

  async function readPlan(record: Record, followPullLinks = false): Promise<CompletionPlan> {
    await checkFolder(record);
    const plan = await catalog()?.completion(record.key, record.id, record.phaseId);
    if (!plan || plan.folder !== record.folder) throw new Error(planChangedError);
    const sameVersion = plan.completionVersion === record.version;
    const canRelink = record.relinkVersion !== undefined && record.relinkVersion === plan.relinkVersion;
    if (record.relinkVersion !== undefined && !canRelink) throw new Error(planChangedError);
    if (record.state === "waiting" && followPullLinks &&
        ((canRelink && !sameVersion) || (sameVersion && record.relinkVersion === undefined))) {
      await save({ ...record, version: plan.completionVersion, relinkVersion: plan.relinkVersion });
      record.version = plan.completionVersion;
      record.relinkVersion = plan.relinkVersion;
    } else if (!sameVersion) {
      if (record.state === "waiting" && canRelink) throw new PullLinksChanged();
      throw new Error(planChangedError);
    }
    return plan;
  }

  async function rememberReview(record: Record, state: CompletionPlan["reviewState"]) {
    if (record.phaseId !== undefined) return;
    const reviewRequirement = requiredReview(record.reviewRequirement, state);
    if (reviewRequirement === record.reviewRequirement) return;
    await save({ ...record, reviewRequirement });
    record.reviewRequirement = reviewRequirement;
  }

  async function reviewBeforeCleanup(record: Record, merged?: readonly MergedPull[]): Promise<string | null> {
    if (record.phaseId !== undefined) return null;
    await checkFolder(record);
    const verdict = await catalog()?.completionReview(record.key, record.id, merged).catch(error => {
      throw new ReviewPreserved((error as Error).message);
    });
    if (!verdict) throw new ReviewPreserved(reviewChangedError);
    await rememberReview(record, verdict.state);
    if (verdict.error) throw new ReviewPreserved(verdict.error);
    if ((record.reviewRequirement && verdict.digest === null) ||
        (record.reviewRequirement === "v3" && verdict.state !== "v3")) throw new ReviewPreserved(reviewChangedError);
    return verdict.digest;
  }

  async function verifyReviewReceipt(record: Record) {
    if (record.phaseId !== undefined) return;
    const current = await fileDigest(record.folder, pullReviewFile).catch(async () => {
      await rememberReview(record, "unreadable");
      throw new ReviewPreserved(reviewChangedError);
    });
    const checked = record.removal!.reviewDigest;
    if (current !== (checked ?? undefined) || (record.reviewRequirement && !current)) {
      if (current) await rememberReview(record, "unreadable");
      throw new ReviewPreserved(reviewChangedError);
    }
  }

  async function fileDigest(work: string, name: string): Promise<string | undefined> {
    const file = join(work, name);
    const content = await readSource(work, file).catch(error => {
      if (!missing(error)) throw error;
    });
    return content === undefined ? undefined : digest(content);
  }

  function requestPull(job: Job, key: string, target: PullLookup, round: PullRound) {
    if (dependencies.suppliedPull) return Promise.resolve(dependencies.suppliedPull(target.ref, target.branch));
    const query = pulls!.request(key, target, job.retries?.get(key), round.get(key));
    round.set(key, query);
    return query;
  }

  function rememberRetry(job: Job, key: string, error: unknown) {
    if (error instanceof PullRetryError && error.retry.failures >= (job.retries?.get(key)?.failures ?? 0)) {
      (job.retries ??= new Map()).set(key, error.retry);
    }
  }

  function rememberUnconfirmed(job: Job, key: string, target: PullLookup) {
    if (job.record.state === "waiting") (job.unconfirmed ??= new Map()).set(key, { target });
  }

  async function confirmedPull(job: Job, receipts: ReadonlyMap<string, FileReceipt>, ref: PullReference, branch: string,
    round: PullRound, registered: () => void): Promise<{ pull: MergedPull; receipt?: FileReceipt } | undefined> {
    const record = job.record;
    const key = pullKey(ref, branch);
    const name = pullReceiptName(ref, branch);
    const file = join(record.folder, name);
    const stored = receipts.get(name);
    const read = () => readSource(record.folder, file).catch(() => undefined);
    let cached: string | undefined;
    let query: Promise<MergedPull | undefined>;
    try {
      cached = stored ? await read() : undefined;
      if (stored && cached !== undefined && digest(cached) === stored.digest) {
        const recorded = JSON.parse(cached) as MergedPull;
        const supplied = dependencies.suppliedPull?.(ref, branch);
        if (dependencies.suppliedPull && (recorded.head !== supplied?.head || recorded.merge !== supplied?.merge)) {
          throw new Error("저장한 병합 기록과 승인된 PR의 실제 병합 결과를 다시 확인해 주세요.");
        }
        job.retries?.delete(key);
        job.unconfirmed?.delete(key);
        return { pull: recorded };
      }
      const open = job.unconfirmed?.get(key);
      query = open?.query ?? requestPull(job, key, { ref, branch }, round);
      if (open) open.query = query;
    } finally { registered(); }
    let pull: MergedPull | undefined;
    try {
      pull = await query;
      job.retries?.delete(key);
    } catch (error) {
      rememberRetry(job, key, error);
      rememberUnconfirmed(job, key, { ref, branch });
      throw error;
    }
    if (!pull) {
      rememberUnconfirmed(job, key, { ref, branch });
      return;
    }
    job.unconfirmed?.delete(key);
    // 이미 정리 중인 작업은 저장된 파일 목록으로 이어가므로 새 병합 확인 파일을 만들지 않는다.
    if (record.removal) return { pull };
    await checkFolder(record);
    const content = JSON.stringify(pull) + "\n";
    const existing = await read();
    if (existing !== content) {
      if (existing !== undefined && (!stored || existing !== cached || !describesPull(existing, ref, branch))) {
        throw new Error("PR 병합 확인 파일과 같은 이름의 작업 파일이 있습니다. 기존 파일을 다른 위치로 옮긴 뒤 다시 확인해 주세요.");
      }
      await saveFile(file, content, existing !== undefined, async () => {
        if (await read() !== existing) throw new Error(pullSaveError);
      }).catch(() => { throw new Error(pullSaveError); });
    }
    return { pull, receipt: { name, digest: digest(content) } };
  }

  async function filesToRemove(plan: CompletionPlan, pulls: readonly FileReceipt[]) {
    if (plan.phaseId !== undefined) return [];
    const files: Removal["files"] = [];
    for (const receipt of new Map(pulls.map(item => [item.name, item])).values()) {
      if (await fileDigest(plan.folder, receipt.name).catch(() => undefined) === receipt.digest) files.push(receipt);
    }
    for (const name of new Set([...plan.phases.map(({ file }) => file), commonPlanName])) {
      const value = await fileDigest(plan.folder, name);
      if (!value) throw new Error("마무리할 계획 파일을 확인해 주세요.");
      files.push({ name, digest: value });
    }
    return files;
  }

  async function verifyFiles(record: Record, allowUpdatedPlans = false): Promise<boolean> {
    await checkFolder(record);
    let plansIntact = true;
    for (const item of record.removal!.files) {
      if (item.name !== commonPlanName && !isPhaseFile(item.name) && !isPullReceiptName(item.name)) throw new Error("정리할 작업 기록을 확인해 주세요.");
      const planFile = item.name === commonPlanName || isPhaseFile(item.name);
      const now = await fileDigest(record.folder, item.name);
      if (now && now !== item.digest && !(allowUpdatedPlans && planFile)) {
        throw new Error("정리 중 작업 기록이 바뀌었습니다. 현재 작업의 계획과 대화를 확인해 주세요.");
      }
      if (!now && planFile) plansIntact = false;
    }
    return plansIntact;
  }

  async function finishFiles(job: Job): Promise<boolean> {
    const record = job.record;
    await verifyFiles(record);
    await verifyReviewReceipt(record);
    if (!claimCleanup(job)) return false;
    await save({ ...record, state: "completed" });
    for (const item of record.removal!.files) {
      const now = await fileDigest(record.folder, item.name);
      if (!now) continue;
      if (now !== item.digest) throw new Error("삭제 직전에 작업 기록이 바뀌었습니다.");
      await verifyReviewReceipt(record);
      await unlink(join(record.folder, item.name)).catch(error => { if (!missing(error)) throw error; });
    }
    record.state = "completed";
    job.removing = false;
    if (record.phaseId === undefined) await rmdir(record.folder).catch(() => {});
    return true;
  }

  function planPullReceipts(plan: CompletionPlan, receipts: readonly FileReceipt[]) {
    const targets = completionTargets(plan);
    const byName = new Map(receipts.map(receipt => [receipt.name, receipt]));
    return plan.references.map(ref => {
      const branch = targets.get(ref.repository)!.remote.branch;
      const name = pullReceiptName(ref, branch);
      const receipt = byName.get(name);
      if (!receipt) throw new ReviewPreserved("PR 병합 확인 근거가 바뀌었습니다. 기존 계획과 병합 기록을 확인해 주세요.");
      return { ref, branch, receipt };
    });
  }

  async function readMergedReceipts(plan: CompletionPlan, receipts: readonly FileReceipt[]) {
    return Promise.all(planPullReceipts(plan, receipts).map(async ({ ref, branch, receipt }) => {
      const name = receipt.name;
      const content = await readSource(plan.folder, join(plan.folder, name)).catch(() => undefined);
      if (!content || digest(content) !== receipt.digest || !describesPull(content, ref, branch)) {
        throw new ReviewPreserved("PR 병합 확인 근거가 바뀌었습니다. 기존 계획과 병합 기록을 확인해 주세요.");
      }
      return JSON.parse(content) as MergedPull;
    }));
  }

  async function finishPublishedFiles(job: Job) {
    const record = job.record;
    const snapshots = await Promise.all(record.removal!.groups.map(async ({ id, merges }) =>
      ({ id, published: await dependencies.sync(id, merges) })));
    if (record.phaseWorktrees) {
      await checkFolder(record);
      for (const path of record.phaseWorktrees) {
        if (await lstat(join(record.folder, path)).catch(error => { if (!missing(error)) throw error; })) {
          throw new Error("정리한 세부 계획의 전용 작업 공간이 다시 생겼습니다. 로컬 변경을 확인해 주세요.");
        }
      }
      const current = await Promise.all(snapshots.map(({ id, published }) => dependencies.current(id, published)));
      if (!current.every(Boolean)) throw new Error("지도 공개본이 바뀌었습니다. 다음 확인에서 다시 점검합니다.");
    }
    if (closed || busy(job)) return;
    if (await verifyFiles(record)) {
      const plan = await readPlan(record);
      await rememberReview(record, plan.reviewState);
      if (record.reviewParked && !record.phaseWorktrees && !await dependencies.alreadyRemoved(plan, record.removal!.targets)) {
        throw new Error("이전에 정리한 전용 작업 공간이나 브랜치가 다시 생겼습니다. 로컬 변경을 확인해 주세요.");
      }
      const merged = record.phaseId === undefined && plan.reviewState === "v3"
        ? await readMergedReceipts(plan, record.removal!.pinnedPulls ?? record.pulls ?? []) : undefined;
      const reviewDigest = await reviewBeforeCleanup(record, merged);
      if (record.removal!.reviewDigest !== reviewDigest) {
        const removal = { ...record.removal!, reviewDigest };
        await save({ ...record, removal });
        record.removal = removal;
      }
    } else {
      await verifyReviewReceipt(record);
    }
    if (!await finishFiles(job)) return;
    job.error = undefined;
    dependencies.changed(record.key, record.id);
  }

  async function finishSeparateTask(job: Job, plan: CompletionPlan) {
    const record = job.record;
    const completed = await Promise.all(plan.phases.map(({ id }) => {
      const phase = active.get(slot(record.key, record.id, id))?.record;
      return phase ?? load(record.key, record.id, id);
    }));
    if (completed.some(phase => phase?.state !== "completed")) return;

    const mergesByRepository = new Map<string, Set<string>>();
    for (const phase of completed) {
      if (!phase?.removal) throw new Error("세부 계획의 완료 기록을 확인해 주세요.");
      await readPlan(phase).catch(() => {
        throw new Error("완료한 세부 계획의 기록이 현재 계획과 다릅니다. 완료 당시의 세부 계획을 확인해 주세요.");
      });
      for (const { id, merges } of phase.removal.groups) {
        const commits = mergesByRepository.get(id) ?? new Set<string>();
        for (const merge of merges) commits.add(merge);
        mergesByRepository.set(id, commits);
      }
    }
    const pulls = completed.flatMap(phase => phase?.pulls ?? []);
    const merged = plan.reviewState === "v3" ? await readMergedReceipts(plan, pulls) : undefined;
    const reviewDigest = await reviewBeforeCleanup(record, merged);
    const removal = { targets: [], files: await filesToRemove(plan, pulls), reviewDigest,
      pinnedPulls: plan.reviewState === "v3" ? planPullReceipts(plan, pulls).map(({ receipt }) => receipt) : undefined,
      groups: [...mergesByRepository].map(([id, merges]) => ({ id, merges: [...merges] })) };
    await readPlan(record);
    if (closed || busy(job) || await dependencies.busy(plan)) return;
    await save({ ...record, state: "files", removal, pulls });
    record.state = "files";
    record.removal = removal;
    record.pulls = pulls;
    await finishPublishedFiles(job);
  }

  function completionTargets(plan: CompletionPlan) {
    const targets = new Map(plan.targets.map(target => {
      const remote = dependencies.remote(target.repositoryId);
      if (!remote) throw new Error("수정한 저장소의 지도용 폴더와 자동 갱신 기준 브랜치를 지정해 주세요.");
      return [remote.repository, { id: target.repositoryId, remote }] as const;
    }));
    if (plan.references.some(ref => !targets.has(ref.repository)) ||
        [...targets.keys()].some(repository => !plan.references.some(ref => ref.repository === repository))) {
      throw new Error("계획의 수정 저장소와 연결된 PR의 저장소를 대조해 주세요.");
    }
    return targets;
  }

  async function reapproveParkedCleanup(record: Record, plan: CompletionPlan, request: string, summary: CompletedTask): Promise<Record> {
    const prior = record.removal;
    if (!prior || plan.folder !== record.folder) throw new RequestError(409, planChangedError);
    const planFiles = new Set([commonPlanName, ...plan.phases.map(phase => phase.file)]);
    const originalPlans = prior.files.filter(file => file.name === commonPlanName || isPhaseFile(file.name));
    if (originalPlans.length !== planFiles.size || originalPlans.some(file => !planFiles.has(file.name)) ||
        !await verifyFiles(record, true)) {
      throw new RequestError(409, "원래 계획 파일이 모두 남아 있어야 다시 마무리할 수 있습니다. 남은 파일은 보존했습니다.");
    }

    if (record.state === "files" && record.phaseWorktrees) {
      const targets = plan.targets.map(target => target.path).sort();
      if (JSON.stringify(targets) !== JSON.stringify([...record.phaseWorktrees].sort())) {
        throw new RequestError(409, "이전에 정리한 전용 작업 공간과 최신 계획을 대조해 주세요.");
      }
      for (const { id } of plan.phases) {
        const scoped = active.get(slot(record.key, record.id, id))?.record ?? await load(record.key, record.id, id);
        const latest = await catalog()?.completion(record.key, record.id, id);
        if (!scoped?.removal || scoped.state !== "completed" || !await sameFolder(scoped) || !latest ||
            !await dependencies.alreadyRemoved(latest, scoped.removal.targets)) {
          throw new RequestError(409, "이전에 정리한 단계별 작업 공간과 최신 계획을 대조해 주세요.");
        }
      }
    } else if (record.state === "files" && !await dependencies.alreadyRemoved(plan, prior.targets)) {
      throw new RequestError(409, "이전에 정리한 전용 작업 공간과 최신 계획을 대조해 주세요.");
    }

    const pinnedPulls = prior.pinnedPulls ?? prior.files.filter(item => isPullReceiptName(item.name));
    if (plan.references.length !== new Set(pinnedPulls.map(item => item.name)).size) {
      throw new RequestError(409, "이전에 확인한 PR과 최신 계획의 연결을 대조해 주세요.");
    }
    const merged = await readMergedReceipts(plan, pinnedPulls);
    const groups = [...completionTargets(plan)].map(([repository, target]) => ({
      id: target.id, merges: merged.filter(pull => pull.repository === repository).map(pull => pull.merge),
    }));
    if (groupsBasis(groups) !== groupsBasis(prior.groups)) {
      throw new RequestError(409, "원래 PR의 병합 결과와 지도 공개 근거를 확인해 주세요.");
    }

    const files = await Promise.all(prior.files.map(async item => {
      if (!planFiles.has(item.name)) return item;
      const value = await fileDigest(plan.folder, item.name);
      if (!value) throw new RequestError(409, "마무리할 계획 파일을 확인해 주세요.");
      return { ...item, digest: value };
    }));
    await checkFolder(record);
    const latest = await catalog()?.completion(record.key, record.id);
    if (!latest || latest.completionVersion !== plan.completionVersion || latest.planVersion !== plan.planVersion) {
      throw new RequestError(409, planChangedError);
    }
    return { ...record, request, version: plan.completionVersion, relinkVersion: plan.relinkVersion, summary,
      removal: { ...prior, files, pinnedPulls } };
  }

  function discardObsoletePulls(job: Job, plan: CompletionPlan, targets: ReturnType<typeof completionTargets>) {
    if (!job.retries?.size && !job.unconfirmed?.size) return;
    const needed = new Set(plan.references.map(ref => pullKey(ref, targets.get(ref.repository)!.remote.branch)));
    for (const checks of [job.retries, job.unconfirmed]) {
      if (checks) for (const key of checks.keys()) if (!needed.has(key)) checks.delete(key);
    }
  }

  async function refreshUnconfirmedPulls(job: Job, work: Promise<void>, round: PullRound) {
    const record = job.record;
    if (!job.unconfirmed?.size || record.state !== "waiting" || busy(job)) return;
    // 단계의 마지막 응답을 기다리는 동안 아직 병합이 확인되지 않은 PR은 다음 주기에 등록한다.
    // 병합 결과의 저장과 작업 정리는 단계의 실행에서 최신 계획을 다시 대조한 뒤 진행한다.
    let plan: CompletionPlan;
    try {
      plan = await readPlan(record);
      if (await dependencies.busy(plan)) return;
      discardObsoletePulls(job, plan, completionTargets(plan));
    } catch {
      return;
    }
    if (job.work !== work) return run(job, round);
    if (closed || record.state !== "waiting" || busy(job)) return;
    for (const [key, pending] of job.unconfirmed) {
      if (pending.query) continue;
      const query = requestPull(job, key, pending.target, round);
      pending.query = query;
      const current = () => job.unconfirmed?.get(key) === pending && pending.query === query;
      void query.then(pull => {
        if (pull || !current()) return;
        job.retries?.delete(key);
        pending.query = undefined;
      }, error => {
        if (!current()) return;
        rememberRetry(job, key, error);
        pending.query = undefined;
      });
    }
  }

  async function process(job: Job, round: PullRound, registered: () => void) {
    const record = job.record;
    if (closed || busy(job)) return;
    if (record.state === "files") {
      registered();
      return finishPublishedFiles(job);
    }
    const plan = await readPlan(record, true);
    await rememberReview(record, plan.reviewState);
    if (await dependencies.busy(plan)) return;
    if (record.phaseWorktrees) {
      registered();
      return finishSeparateTask(job, plan);
    }

    const targets = completionTargets(plan);
    const branchFor = (ref: PullReference) => targets.get(ref.repository)!.remote.branch;
    discardObsoletePulls(job, plan, targets);
    const receipts = new Map(record.pulls?.map(item => [item.name, item]));
    let unregistered = plan.references.length;
    if (!unregistered) registered();
    const results = await Promise.allSettled(plan.references.map(ref =>
      confirmedPull(job, receipts, ref, branchFor(ref), round, () => {
        if (--unregistered === 0) registered();
      })));
    let changed = false;
    for (const result of results) {
      const receipt = result.status === "fulfilled" ? result.value?.receipt : undefined;
      if (!receipt || receipt.digest === receipts.get(receipt.name)?.digest) continue;
      receipts.set(receipt.name, receipt);
      changed = true;
    }
    if (changed) {
      const pulls = [...receipts.values()];
      await save({ ...record, pulls }).catch(() => { throw new Error(pullSaveError); });
      record.pulls = pulls;
    }
    const prs = results.map(result => result.status === "fulfilled" ? result.value?.pull : undefined);
    const allMerged = prs.every((pr): pr is MergedPull => Boolean(pr));
    await readPlan(record);
    const merged = prs.filter(Boolean).length;
    if (merged !== job.merged) {
      job.merged = merged;
      dependencies.changed(record.key, record.id);
    }
    const failed = results.find(result => result.status === "rejected");
    if (failed) throw failed.reason;
    if (!allMerged || closed || busy(job)) {
      if (job.error) {
        job.error = undefined;
        dependencies.changed(record.key, record.id);
      }
      return;
    }

    const reviewDigest = await reviewBeforeCleanup(record, prs);

    // PR에 반영된 head는 정리 준비와 대조한다. 실제 삭제는 검색 공개 뒤 다시 검사한다.
    const groups = [...targets].map(([repository, entry]) => {
      const pulls = prs.filter(pr => pr.repository === repository);
      return { id: entry.id, merges: pulls.map(pr => pr.merge), heads: pulls.map(pr => pr.head) };
    });
    const published = new Map<string, Published>();
    const prepare = record.removal ? Promise.resolve(record.removal) : Promise.all([
      dependencies.cleanup(plan),
      filesToRemove(plan, record.pulls ?? []),
    ]).then(([targets, files]) => ({ targets, files, groups: groups.map(({ id, merges }) => ({ id, merges })), reviewDigest,
      pinnedPulls: plan.reviewState === "v3" ? planPullReceipts(plan, record.pulls ?? []).map(({ receipt }) => receipt) : undefined }));
    const syncing = Promise.all(groups.map(async group => {
      published.set(group.id, await dependencies.sync(group.id, group.merges));
    }));
    const [prepared, mapped] = await Promise.allSettled([prepare, syncing]);
    if (mapped.status === "rejected") throw mapped.reason;
    if (prepared.status === "rejected") throw prepared.reason;

    const recheck = async (destructive = true) => {
      if (closed || busy(job) || await dependencies.busy(plan) || !(await Promise.all([...published].map(([id, result]) => dependencies.current(id, result)))).every(Boolean)) {
        throw new Error("작업을 사용 중이거나 지도 공개본이 바뀌었습니다. 다음 확인에서 다시 점검합니다.");
      }
      const latest = await readPlan(record);
      await rememberReview(record, latest.reviewState);
      if (record.phaseId === undefined && latest.reviewState && await reviewBeforeCleanup(record, prs) !== reviewDigest) {
        throw new ReviewPreserved(reviewChangedError);
      }
      if (record.state === "cleaning" && record.reviewParked && record.removal) {
        const pinned = record.removal.pinnedPulls ?? record.removal.files.filter(item => isPullReceiptName(item.name));
        const previous = await readMergedReceipts(latest, pinned);
        if (previous.some((pull, index) => pull.head !== prs[index].head || pull.merge !== prs[index].merge)) {
          throw new ReviewPreserved(reviewChangedError);
        }
      }
      if (record.removal) await verifyReviewReceipt(record);
      else if (record.phaseId === undefined && (await fileDigest(record.folder, pullReviewFile) ?? null) !== reviewDigest) {
        throw new ReviewPreserved(reviewChangedError);
      }
      if (destructive && !claimCleanup(job)) throw new Error("작업을 사용 중입니다. 다음 확인에서 다시 점검합니다.");
    };
    if (record.removal && record.removal.reviewDigest !== reviewDigest) {
      if (!await verifyFiles(record)) throw new ReviewPreserved(reviewChangedError);
      const removal = { ...record.removal, reviewDigest };
      await save({ ...record, removal });
      record.removal = removal;
    }
    await recheck(false);
    if (!record.removal) {
      const confirmed = await dependencies.cleanup(plan, new Map(groups.map(group => [
        group.id, { tip: published.get(group.id)!.tip, heads: group.heads },
      ])));
      if (confirmed.some(target => prepared.value.targets.find(item => item.id === target.id)?.tip !== target.tip)) {
        throw new Error("정리 준비 이후 전용 작업 공간이 바뀌었습니다.");
      }
      await save({ ...record, state: "cleaning", removal: { ...prepared.value, targets: confirmed } });
      record.state = "cleaning";
      record.removal = { ...prepared.value, targets: confirmed };
    }
    await verifyFiles(record);
    await dependencies.remove(plan, record.removal.targets, recheck);
    await recheck();
    await save({ ...record, state: "files" });
    record.state = "files";
    if (!await finishFiles(job)) return;
    job.error = undefined;
    dependencies.changed(record.key, record.id);
  }

  function run(job: Job, round: PullRound = new Map()): Promise<void> | undefined {
    if (closed || job.record.state === "completed" || arming.has(slot(job.record.key, job.record.id))) return;
    if (job.work) return refreshUnconfirmedPulls(job, job.work, round);
    let registered!: () => void;
    const registration = new Promise<void>(resolve => { registered = resolve; });
    const execute = async () => {
      if (!await dependencies.transferred?.(job.record.id)) await process(job, round, registered);
    };
    job.work = (dependencies.exclusive ? dependencies.exclusive(job.record.id, execute) : execute()).catch(async error => {
      if (error instanceof PullLinksChanged) {
        if (job.error !== undefined || job.merged !== undefined) {
          job.error = undefined;
          job.merged = undefined;
          dependencies.changed(job.record.key, job.record.id);
        }
        return;
      }
      const message = error instanceof RequestError || error instanceof Error && !("code" in error)
        ? error.message : "작업 마무리를 이어가지 못했습니다. 작업 폴더와 접근 권한을 확인해 주세요.";
      const { record } = job;
      const newlyParked = error instanceof ReviewPreserved && record.phaseId === undefined &&
        (record.state === "cleaning" || record.state === "files") && !record.reviewParked;
      if (error instanceof ReviewPreserved) {
        job.removing = false;
        if (newlyParked) {
          try {
            await save({ ...record, reviewParked: true });
            record.reviewParked = true;
          } catch {
            job.error = "검토 때문에 보존한 마무리 상태를 저장하지 못했습니다. 저장 경로와 권한을 확인해 주세요.";
            dependencies.changed(record.key, record.id);
            return;
          }
        }
      }
      if (message !== job.error || newlyParked) {
        job.error = message;
        dependencies.changed(job.record.key, job.record.id);
      }
    }).finally(() => {
      registered();
      job.work = undefined;
      const { key, id, phaseId, state } = job.record;
      if (!dependencies.suppliedPull && phaseId !== undefined && state === "completed") {
        const parent = active.get(slot(key, id));
        if (parent?.record.phaseWorktrees) run(parent, round);
      }
    });
    return registration;
  }

  let collecting = false;
  const timer = dependencies.suppliedPull ? undefined : setInterval(() => {
    for (const [request, ticket] of tickets) {
      if (ticket.expires !== undefined && ticket.expires <= Date.now()) tickets.delete(request);
    }
    if (collecting) return;
    collecting = true;
    const round: PullRound = new Map();
    void Promise.all([...active.values()].map(job => run(job, round))).then(() => {
      collecting = false;
      pulls?.poll();
    });
  }, pullPollingMilliseconds).unref();

  function checkPreparation(plan: PreparationPlan) {
    const { key, id } = plan;
    if ([...active.values()].some(({ record }) => record.key === key && record.id === id &&
        (record.state === "cleaning" || record.state === "files") &&
        (record.phaseId === undefined || plan.targets.some(target => target.phaseId === record.phaseId)))) {
      throw new RequestError(409, "이 작업의 마무리 상태를 먼저 확인해 주세요.");
    }
  }

  const canResumeCleanup = (record: Record) => Boolean(record.removal &&
    (record.state === "cleaning" || record.state === "files"));
  const cleanupVersion = (record: Record) => digest(JSON.stringify(record));

  const api = {
    checkPreparation,
    async readCleanup(key: string, id: string, phases: string[]) {
      if (await dependencies.transferred?.(id)) return [];
      const records = await Promise.all([...phases, undefined].map(phaseId => load(key, id, phaseId)));
      return records.flatMap(record => record && canResumeCleanup(record) ? [{
        phaseId: record.phaseId, state: record.state, cleanupVersion: cleanupVersion(record),
        merged: record.removal!.groups.flatMap(({ id, merges }) => merges.map(commit => ({ repositoryId: id, commit }))),
      }] : []);
    },
    async resumeCleanup(key: string, id: string, phaseId: string | undefined, version: string, operationId: string) {
      const resume = async () => {
        if (closed || await dependencies.transferred?.(id)) throw new RequestError(409, "같은 작업의 새 PR 마무리 상태를 먼저 확인해 주세요.");
        const record = await load(key, id, phaseId);
        if (!record || (record.cleanupOperation !== operationId &&
            (!canResumeCleanup(record) || cleanupVersion(record) !== version))) {
          throw new RequestError(409, "이전 정리 기록이 바뀌었습니다. 현재 정리 대상을 다시 읽어 주세요.");
        }
        if (record.state === "completed") return;
        if (!catalog()?.list().tasks.some(task => task.id === id && task.key === key)) {
          throw new RequestError(409, "이전 정리 대상 작업을 다시 확인해 주세요.");
        }
        if (record.cleanupOperation !== operationId) {
          await save({ ...record, cleanupOperation: operationId });
          record.cleanupOperation = operationId;
        }
        await process({ record }, new Map(), () => {});
        if (!await load(key, id, phaseId).then(current => current?.state === "completed")) {
          throw new RequestError(409, "병합과 지도 공개 근거를 모두 확인할 때 정리를 이어갈 수 있습니다.");
        }
      };
      if (dependencies.register) await dependencies.register(id, resume);
      else await resume();
      return { cleanup: "completed", taskId: id, phaseId, taskCompleted: phaseId === undefined };
    },
    async pending(key: string, id: string, phases: string[]) {
      const job = slot(key, id);
      if (arming.has(job) || resuming.has(job)) return true;
      const records = await Promise.all([undefined, ...phases].map(phase => load(key, id, phase)));
      return records.some(record => record && record.state !== "completed");
    },
    pendingPull(ref: PullReference, branch: string) {
      return pulls?.request(pullKey(ref, branch), { ref, branch, verifyTarget: true }) ?? Promise.resolve(undefined);
    },
    prepare(key: string, id: string, request: string) {
      const target = catalog()?.taskContext(key, id);
      if (!target || !target.planVersion) return;
      const activeJob = active.get(slot(key, id));
      if (activeJob && (activeJob.removing ||
          (!activeJob.record.reviewParked && ["cleaning", "files"].includes(activeJob.record.state)))) {
        throw new RequestError(409, "이 작업의 마무리 상태를 먼저 확인해 주세요.");
      }
      const existing = tickets.get(request);
      if (existing) {
        if (existing.key === key && existing.id === id) return;
        throw new RequestError(409, "이 대화 요청은 이미 등록됐습니다.");
      }
      tickets.set(request, { key, id, planVersion: target.planVersion, phaseVersions: target.phaseVersions,
        expires: Date.now() + 30 * 60_000 });
    },
    checkImplementation(plan: PreparationPlan, phaseId?: string) {
      checkPreparation(plan);
      if (phaseId !== undefined || plan.targets.some(target => target.phaseId !== undefined)) {
        throw new RequestError(409, "Codex에서 해당 단계의 작업 공간 준비를 승인해 주세요.");
      }
    },
    start(key: string, id: string, request: string) {
      const ticket = tickets.get(request);
      if (ticket?.key === key && ticket.id === id) delete ticket.expires;
    },
    async arm(key: string, id: string, request: string, remote: boolean) {
      const ticket = tickets.get(request);
      if (!ticket || ticket.key !== key || ticket.id !== id) {
        if (remote) throw new RequestError(409, "현재 작업의 마무리 요청을 다시 확인해 주세요.");
        return;
      }
      const jobs: Job[] = [];
      const jobKey = slot(key, id);
      const registerJobs = async () => {
        if (!remote) return;
        if (await dependencies.transferred?.(id)) throw new RequestError(409, "이 작업은 finish-pr로 마무리해 주세요.");
        const catalogNow = catalog();
        const task = catalogNow?.list().tasks.find(item => item.id === id && item.key === key);
        const split = catalogNow?.taskContext(key, id)?.delivery === "separate";
        if (!task || !catalogNow) throw new RequestError(409, "현재 진행 중인 작업을 다시 선택해 주세요.");
        const parent = active.get(jobKey);
        if (parent?.work) await parent.work;
        const priorParent = parent?.record ?? await load(key, id);
        if (priorParent?.reviewParked && (priorParent.state === "cleaning" || priorParent.state === "files")) {
          const plan = await catalogNow.completion(key, id);
          if (ticket.expires !== undefined || plan.planVersion !== ticket.planVersion) {
            throw new RequestError(409, "현재 대화에서 최신 완료 요청을 확인해 주세요.");
          }
          const record = await reapproveParkedCleanup(priorParent, plan, request, { key, title: task.title, summary: plan.summary });
          await save(record);
          const job = { record };
          jobs.push(job);
          active.set(jobKey, job);
          return;
        }
        const scopes = split ? [...phasesFor(key, id), undefined] : [undefined];
        for (const phaseId of scopes) {
          const scoped = slot(key, id, phaseId);
          const previous = active.get(scoped);
          if (previous?.work) await previous.work;
          const priorRecord = previous?.record ?? await load(key, id, phaseId);
          if (priorRecord && priorRecord.state !== "waiting" && !(phaseId !== undefined && priorRecord.state === "completed")) {
            if (split) continue;
            throw new RequestError(409, "이 작업의 마무리 상태를 먼저 확인해 주세요.");
          }
          const plan = await catalogNow.completion(key, id, phaseId).catch(error => {
            if (!split) throw error;
          });
          const reviewed = phaseId === undefined ? ticket.planVersion : ticket.phaseVersions?.get(phaseId);
          if (!plan || plan.planVersion !== reviewed) {
            if (split) continue;
            throw new RequestError(409, "현재 작업 계획과 PR을 다시 확인해 주세요.");
          }
          if (phaseId !== undefined && priorRecord?.state === "completed") {
            if (plan.completionVersion === priorRecord.version) continue;
            await checkFolder(priorRecord);
            if (!priorRecord.removal) throw new RequestError(409, "세부 계획의 완료 기록을 확인해 주세요.");
            if (ticket.expires !== undefined) throw new RequestError(409, "현재 대화에서 최신 완료 요청을 확인해 주세요.");
            if (await dependencies.alreadyRemoved(plan, priorRecord.removal.targets)) {
              const merged = await readMergedReceipts(plan, priorRecord.pulls ?? []);
              const groups = [...completionTargets(plan)].map(([repository, target]) => ({
                id: target.id, merges: merged.filter(pull => pull.repository === repository).map(pull => pull.merge),
              }));
              const basis = (values: Removal["groups"]) =>
                values.map(({ id, merges }) => JSON.stringify([id, [...merges].sort()])).sort().join("\n");
              if (basis(groups) !== basis(priorRecord.removal.groups)) {
                throw new RequestError(409, "완료한 세부 계획의 PR과 지도 공개 근거를 확인해 주세요.");
              }
              const record: Record = { ...priorRecord, request, version: plan.completionVersion, relinkVersion: plan.relinkVersion,
                state: "files", phaseWorktrees: plan.targets.map(({ path }) => path) };
              await save(record);
              const job = { record };
              jobs.push(job);
              active.set(scoped, job);
              continue;
            }
          }
          const phaseWorktrees = split && phaseId === undefined ? plan.targets.map(({ path }) => path) : undefined;
          const { dev, ino } = await lstat(plan.folder);
          const title = phaseId === undefined ? task.title : task.phases.find(phase => phase.id === phaseId)!.title;
          const pulls = priorRecord?.folder === plan.folder && priorRecord.dev === dev && priorRecord.ino === ino
            ? priorRecord.pulls : undefined;
          const record: Record = { key, id, phaseId, request, version: plan.completionVersion, relinkVersion: plan.relinkVersion,
            summary: { key, title, summary: plan.summary }, state: "waiting", folder: plan.folder, dev, ino, phaseWorktrees, pulls,
            reviewRequirement: phaseId === undefined ? requiredReview(priorRecord?.reviewRequirement, plan.reviewState) : undefined };
          await save(record);
          const job = { record };
          jobs.push(job);
          active.set(scoped, job);
        }
        if (!jobs.length) throw new RequestError(409, "현재 작업 계획과 PR을 다시 확인해 주세요.");
      };
      const register = (arming.get(jobKey) ?? Promise.resolve()).catch(() => {}).then(() =>
        remote && dependencies.register ? dependencies.register(id, registerJobs) : registerJobs());
      arming.set(jobKey, register);
      try { await register; }
      finally {
        if (arming.get(jobKey) === register) arming.delete(jobKey);
        tickets.delete(request);
        dependencies.changed(key, id);
        if (!dependencies.suppliedPull) for (const job of jobs) run(job);
      }
    },
    async resume(key: string, id: string, request: string) {
      if (await dependencies.transferred?.(id)) return;
      const keyId = slot(key, id);
      if (resuming.has(keyId) || arming.has(keyId)) return;
      const context = catalog()?.taskContext(key, id);
      if (!context && !dependencies.suppliedPull) return;
      resuming.add(keyId);
      let resumed = false;
      try {
        for (const phaseId of [undefined, ...phasesFor(key, id)]) {
          const scoped = slot(key, id, phaseId);
          if (active.has(scoped)) continue;
          const record = await load(key, id, phaseId);
          if (!record || record.state === "completed") continue;
          // 파일 정리 중 중단된 경우 삭제한 단계 대신 저장된 정리 기록과 남은 파일을 대조합니다.
          if (!context && (record.state !== "files" || !record.removal)) continue;
          await checkFolder(record);
          record.request = request;
          await save(record);
          const job = { record };
          active.set(scoped, job);
          if (!dependencies.suppliedPull) run(job);
          resumed = true;
        }
        return resumed ? request : undefined;
      } finally { resuming.delete(keyId); }
    },
    async view(key: string, id: string, request: string) {
      const ticket = tickets.get(request);
      if (ticket?.key === key && ticket.id === id) return { status: "pending" };
      const jobs = [];
      for (const phaseId of [undefined, ...phasesFor(key, id)]) {
        const job = active.get(slot(key, id, phaseId));
        const record = job?.record ?? await load(key, id, phaseId);
        if (record?.request === request) jobs.push({ record, error: job?.error, merged: job?.merged });
      }
      if (!jobs.length) return;
      const parent = jobs.find(job => job.record.phaseId === undefined);
      const pending = jobs.find(job => job.record.phaseId !== undefined && job.record.state !== "completed") ??
        jobs.find(job => job.record.state !== "completed");
      const first = pending ?? jobs[0];
      return { status: pending ? "pending" : "completed", summary: pending ? undefined : parent?.record.summary,
        error: parent?.error ?? first.error, merged: first.merged };
    },
    async close() {
      closed = true;
      clearInterval(timer);
      pulls?.close();
      await Promise.allSettled(arming.values());
      await Promise.all([...active.values()].map(job => job.work));
    },
  };
  return {
    ...api,
    async advance(key: string, id: string, request: string, phaseId?: string) {
      if (!dependencies.suppliedPull) throw new Error("로컬 마무리 실행을 확인해 주세요.");
      const parent = await load(key, id);
      if (parent?.state === "completed") return { completed: true };
      await api.resume(key, id, request);
      if (!parent || parent.state === "waiting") {
        api.prepare(key, id, request);
        api.start(key, id, request);
        await api.arm(key, id, request, true);
      }
      for (const phaseId of [...phasesFor(key, id), undefined]) {
        const job = active.get(slot(key, id, phaseId));
        if (!job) continue;
        run(job);
        await job.work;
        if (job.error) return { completed: false, error: job.error, removing: job.record.state === "cleaning" || job.record.state === "files" };
      }
      const current = active.get(slot(key, id))?.record;
      return { completed: current?.state === "completed", removing: current?.state === "cleaning" || current?.state === "files",
        phaseCompleted: phaseId !== undefined && active.get(slot(key, id, phaseId))?.record.state === "completed" };
    },
  };
}
