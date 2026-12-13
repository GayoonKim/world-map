import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, realpath, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { validCompletionRequest } from "./chat.js";
import { RequestError } from "./local-http.js";
import { commonPlanName, isPhaseFile, type CompletedTask } from "./plan.js";
import { pullPollingMilliseconds } from "./pull-query-budget.js";
import { pullQueryQueue, PullRetryError, type PullRetry } from "./pull-query-queue.js";
import { mergedPullBatch, type MergedPull, type PullLookup, type PullReference, type RemoteBranch } from "./remote-sync.js";
import { readSource } from "./sources.js";
import { taskThreadFileName, type CompletionPlan, type PreparationPlan, type TaskCatalog } from "./tasks.js";
import type { CleanupTarget } from "./workspace-preparation.js";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
type Ticket = { key: string; id: string; planVersion: string; phaseVersions?: ReadonlyMap<string, string>;
  expires?: number };
type Published = { tip: string; publication: string };
type FileReceipt = { name: string; digest: string };
type Removal = { targets: CleanupTarget[]; files: (FileReceipt & { phaseId?: string })[];
  groups: { id: string; merges: string[] }[];
};
type Record = {
  key: string; id: string; phaseId?: string; request: string; version: string; relinkVersion?: string; summary: CompletedTask;
  state: "waiting" | "cleaning" | "files" | "completed"; removal?: Removal; folder: string; dev: number; ino: number;
  phaseWorktrees?: string[];
  pulls?: FileReceipt[];
};
type UnconfirmedPull = { target: PullLookup; query?: Promise<MergedPull | undefined> };
type Job = {
  record: Record; work?: Promise<void>; error?: string; merged?: number; retries?: Map<string, PullRetry>;
  unconfirmed?: Map<string, UnconfirmedPull>;
};
type PullRound = Map<string, Promise<MergedPull | undefined>>;

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const concurrentPullBatches = 8;
const pullKey = (ref: PullReference, branch: string) => JSON.stringify([ref.repository, ref.number, branch]);
const isPullReceiptName = (value: unknown): value is string =>
  typeof value === "string" && /^worldmap-merged-pr-[a-f0-9]{64}\.json$/.test(value);
const pullSaveError = "PR 병합 확인 기록을 저장하지 못했습니다. 작업 폴더와 World Map의 저장 경로를 확인해 주세요.";
const planChangedError = "마무리 요청 이후 계획이 바뀌었습니다. 최신 계획에 연결된 PR을 확인하고 다시 요청해 주세요.";
class PullLinksChanged extends Error {}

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

export function remoteCompletion(config: string, catalog: () => TaskCatalog | undefined, dependencies: {
  busy(plan: CompletionPlan): Promise<boolean>;
  remote(id: string): RemoteBranch | undefined;
  sync(id: string, commits: string[]): Promise<Published>;
  current(id: string, published: Published): Promise<boolean>;
  cleanup(plan: CompletionPlan, refs?: ReadonlyMap<string, { tip: string; heads: string[] }>): Promise<CleanupTarget[]>;
  remove(plan: CompletionPlan, targets: CleanupTarget[], recheck: () => Promise<void>): Promise<void>;
  changed(key: string, id: string): void;
}) {
  const directory = join(config, "remote-completion");
  const tickets = new Map<string, Ticket>();
  const active = new Map<string, Job>();
  const resuming = new Set<string>();
  const arming = new Map<string, Promise<void>>();
  const pulls = pullQueryQueue(concurrentPullBatches, (targets, control) => mergedPullBatch(config, targets, control));
  let closed = false;
  const slot = (key: string, id: string, phaseId?: string) =>
    digest(JSON.stringify(phaseId === undefined ? [key, id] : [key, id, phaseId]));
  const path = (key: string, id: string, phaseId?: string) => join(directory, slot(key, id, phaseId) + ".json");
  const phasesFor = (key: string, id: string) => catalog()?.chatTarget(key, id)?.phaseVersions?.keys() ?? [];
  const busy = (job: Job) => job.record.phaseId === undefined &&
    [...tickets.values()].some(ticket => (ticket.expires === undefined || ticket.expires > Date.now()) &&
      ticket.key === job.record.key && ticket.id === job.record.id);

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
          (record.pulls !== undefined && (!Array.isArray(record.pulls) ||
            record.pulls.some(item => !isPullReceiptName(item?.name) || typeof item.digest !== "string" ||
              !/^[a-f0-9]{64}$/.test(item.digest))))) {
        throw new Error("마무리 기록을 확인해 주세요.");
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

  async function fileDigest(work: string, name: string): Promise<string | undefined> {
    const file = join(work, name);
    const content = await readSource(work, file).catch(error => {
      if (!missing(error)) throw error;
    });
    return content === undefined ? undefined : digest(content);
  }

  function requestPull(job: Job, key: string, target: PullLookup, round: PullRound) {
    const query = pulls.request(key, target, job.retries?.get(key), round.get(key));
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
    const name = "worldmap-merged-pr-" + digest(key) + ".json";
    const file = join(record.folder, name);
    const stored = receipts.get(name);
    const read = () => readSource(record.folder, file).catch(() => undefined);
    let cached: string | undefined;
    let query: Promise<MergedPull | undefined>;
    try {
      cached = stored ? await read() : undefined;
      if (stored && cached !== undefined && digest(cached) === stored.digest) {
        job.retries?.delete(key);
        job.unconfirmed?.delete(key);
        return { pull: JSON.parse(cached) as MergedPull };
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
    const bindings = [
      { name: taskThreadFileName(plan.id) },
      ...plan.phases.map(({ id }) => ({ name: taskThreadFileName(plan.id, id), phaseId: id })),
    ];
    for (const binding of bindings) {
      const value = await fileDigest(plan.folder, binding.name);
      if (value) files.push({ ...binding, digest: value });
    }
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

  async function verifyFiles(record: Record) {
    await checkFolder(record);
    for (const item of record.removal!.files) {
      if (item.name !== commonPlanName && item.name !== taskThreadFileName(record.id, item.phaseId) &&
          !isPhaseFile(item.name) && !isPullReceiptName(item.name)) throw new Error("정리할 작업 기록을 확인해 주세요.");
      const now = await fileDigest(record.folder, item.name);
      if (now && now !== item.digest) throw new Error("정리 중 작업 기록이 바뀌었습니다. 현재 작업의 계획과 대화를 확인해 주세요.");
    }
  }

  async function finishFiles(record: Record) {
    await verifyFiles(record);
    await save({ ...record, state: "completed" });
    for (const item of record.removal!.files) {
      const now = await fileDigest(record.folder, item.name);
      if (!now) continue;
      if (now !== item.digest) throw new Error("삭제 직전에 작업 기록이 바뀌었습니다.");
      await unlink(join(record.folder, item.name)).catch(error => { if (!missing(error)) throw error; });
    }
    record.state = "completed";
    if (record.phaseId === undefined) await rmdir(record.folder).catch(() => {});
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
    await finishFiles(record);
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
    const removal = { targets: [], files: await filesToRemove(plan, pulls),
      groups: [...mergesByRepository].map(([id, merges]) => ({ id, merges: [...merges] })) };
    await readPlan(record);
    if (closed || busy(job) || await dependencies.busy(plan)) return;
    await save({ ...record, state: "files", removal });
    record.state = "files";
    record.removal = removal;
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
    if (job.error) {
      job.error = undefined;
      dependencies.changed(record.key, record.id);
    }
    if (!allMerged || closed || busy(job)) return;

    // PR에 반영된 head는 정리 준비와 대조한다. 실제 삭제는 검색 공개 뒤 다시 검사한다.
    const groups = [...targets].map(([repository, entry]) => {
      const pulls = prs.filter(pr => pr.repository === repository);
      return { id: entry.id, merges: pulls.map(pr => pr.merge), heads: pulls.map(pr => pr.head) };
    });
    const published = new Map<string, Published>();
    const prepare = record.removal ? Promise.resolve(record.removal) : Promise.all([
      dependencies.cleanup(plan),
      filesToRemove(plan, record.pulls ?? []),
    ]).then(([targets, files]) => ({ targets, files, groups: groups.map(({ id, merges }) => ({ id, merges })) }));
    const syncing = Promise.all(groups.map(async group => {
      published.set(group.id, await dependencies.sync(group.id, group.merges));
    }));
    const [prepared, mapped] = await Promise.allSettled([prepare, syncing]);
    if (mapped.status === "rejected") throw mapped.reason;
    if (prepared.status === "rejected") throw prepared.reason;

    const recheck = async () => {
      if (closed || busy(job) || await dependencies.busy(plan) || !(await Promise.all([...published].map(([id, result]) => dependencies.current(id, result)))).every(Boolean)) {
        throw new Error("작업을 사용 중이거나 지도 공개본이 바뀌었습니다. 다음 확인에서 다시 점검합니다.");
      }
      await readPlan(record);
    };
    await recheck();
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
    await finishFiles(record);
    job.error = undefined;
    dependencies.changed(record.key, record.id);
  }

  function run(job: Job, round: PullRound = new Map()): Promise<void> | undefined {
    if (closed || job.record.state === "completed" || arming.has(slot(job.record.key, job.record.id))) return;
    if (job.work) return refreshUnconfirmedPulls(job, job.work, round);
    let registered!: () => void;
    const registration = new Promise<void>(resolve => { registered = resolve; });
    job.work = process(job, round, registered).catch(error => {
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
      if (message !== job.error) {
        job.error = message;
        dependencies.changed(job.record.key, job.record.id);
      }
    }).finally(() => {
      registered();
      job.work = undefined;
      const { key, id, phaseId, state } = job.record;
      if (phaseId !== undefined && state === "completed") {
        const parent = active.get(slot(key, id));
        if (parent?.record.phaseWorktrees) run(parent, round);
      }
    });
    return registration;
  }

  let collecting = false;
  const timer = setInterval(() => {
    for (const [request, ticket] of tickets) {
      if (ticket.expires !== undefined && ticket.expires <= Date.now()) tickets.delete(request);
    }
    if (collecting) return;
    collecting = true;
    const round: PullRound = new Map();
    void Promise.all([...active.values()].map(job => run(job, round))).then(() => {
      collecting = false;
      pulls.poll();
    });
  }, pullPollingMilliseconds).unref();

  return {
    prepare(key: string, id: string, request: string) {
      const target = catalog()?.chatTarget(key, id);
      if (!target || !target.planVersion) return;
      if (["cleaning", "files"].includes(active.get(slot(key, id))?.record.state ?? "")) {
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
    checkImplementation(plan: PreparationPlan, phaseId: string | undefined, request?: string) {
      const { key, id, planVersion } = plan;
      if ([...active.values()].some(({ record }) => record.key === key && record.id === id &&
          (record.state === "cleaning" || record.state === "files") &&
          (record.phaseId === undefined || plan.targets.some(target => target.phaseId === record.phaseId)))) {
        throw new RequestError(409, "이 작업의 마무리 상태를 먼저 확인해 주세요.");
      }
      if (request === undefined && phaseId === undefined && plan.targets.every(target => target.phaseId === undefined)) return;
      const ticket = request === undefined ? undefined : tickets.get(request);
      const reviewed = phaseId === undefined ? ticket?.planVersion : ticket?.phaseVersions?.get(phaseId);
      if (!ticket || ticket.key !== key || ticket.id !== id || ticket.expires !== undefined || reviewed !== planVersion) {
        throw new RequestError(409, "현재 대화에서 검토한 구현 범위와 최신 계획을 확인해 주세요.");
      }
    },
    cancel(key: string, id: string, request: string) {
      const ticket = tickets.get(request);
      if (ticket?.key === key && ticket.id === id && ticket.expires !== undefined) {
        tickets.delete(request);
        dependencies.changed(key, id);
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
      const register = (arming.get(jobKey) ?? Promise.resolve()).catch(() => {}).then(async () => {
        if (!remote) return;
        const catalogNow = catalog();
        const task = catalogNow?.list().tasks.find(item => item.id === id && item.key === key);
        const split = catalogNow?.chatTarget(key, id)?.delivery === "separate";
        if (!task || !catalogNow) throw new RequestError(409, "현재 진행 중인 작업을 다시 선택해 주세요.");
        const scopes = split ? [...phasesFor(key, id), undefined] : [undefined];
        for (const phaseId of scopes) {
          const scoped = slot(key, id, phaseId);
          const previous = active.get(scoped);
          if (previous?.work) await previous.work;
          const priorRecord = previous?.record ?? await load(key, id, phaseId);
          if (priorRecord && priorRecord.state !== "waiting") {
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
          const phaseWorktrees = split && phaseId === undefined ? plan.targets.map(({ path }) => path) : undefined;
          const { dev, ino } = await lstat(plan.folder);
          const title = phaseId === undefined ? task.title : task.phases.find(phase => phase.id === phaseId)!.title;
          const pulls = priorRecord?.folder === plan.folder && priorRecord.dev === dev && priorRecord.ino === ino
            ? priorRecord.pulls : undefined;
          const record: Record = { key, id, phaseId, request, version: plan.completionVersion, relinkVersion: plan.relinkVersion,
            summary: { key, title, summary: plan.summary }, state: "waiting", folder: plan.folder, dev, ino, phaseWorktrees, pulls };
          await save(record);
          const job = { record };
          jobs.push(job);
          active.set(scoped, job);
        }
        if (!jobs.length) throw new RequestError(409, "현재 작업 계획과 PR을 다시 확인해 주세요.");
      });
      arming.set(jobKey, register);
      try { await register; }
      finally {
        if (arming.get(jobKey) === register) arming.delete(jobKey);
        tickets.delete(request);
        dependencies.changed(key, id);
        for (const job of jobs) run(job);
      }
    },
    async resume(key: string, id: string, request: string) {
      const keyId = slot(key, id);
      if (resuming.has(keyId) || arming.has(keyId) || !catalog()?.chatTarget(key, id)) return;
      resuming.add(keyId);
      let resumed = false;
      try {
        for (const phaseId of [undefined, ...phasesFor(key, id)]) {
          const scoped = slot(key, id, phaseId);
          if (active.has(scoped)) continue;
          const record = await load(key, id, phaseId);
          if (!record || record.state === "completed") continue;
          await checkFolder(record);
          record.request = request;
          await save(record);
          const job = { record };
          active.set(scoped, job);
          run(job);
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
      pulls.close();
      await Promise.allSettled(arming.values());
      await Promise.all([...active.values()].map(job => job.work));
    },
  };
}
