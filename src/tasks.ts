import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { watch } from "chokidar";
import { commonPlanName, isPhaseFile, parsePhasePlan, parseTaskPlan, phaseOrder } from "./plan.js";
import type { PhasePlan, PhasePreview, PullRequestReference, TaskItem, TaskList, TaskPlan, TaskPreview } from "./plan.js";
import { currentPull, holdView, parseReviewFile, pullKey, pullReviewFile, reviewView, stalePlanReview } from "./pr-review.js";
import type { CurrentPull, ReviewAssessment, ReviewFile, ReviewView } from "./pr-review.js";
import { isProtected, readSource } from "./sources.js";

interface TaskEntry {
  completionVersion?: string;
  item: TaskItem;
  plan?: TaskPlan;
  phases: Map<string, PhasePlan | string>;
  planVersion?: string;
  phaseVersions?: ReadonlyMap<string, string>;
  legacyPlanVersion?: string;
  reviewFile?: ReviewFile | string;
  pullReviews?: ReviewView[];
}

export interface PreparationPlan {
  key: string;
  id: string;
  folder: string;
  planVersion: string;
  legacyPlanVersion?: string;
  coveredVersions?: string[];
  otherLayoutPaths?: string[];
  targets: { id: string; repositoryId: string; path: string; baseCommit: string; phaseId?: string }[];
}

export interface CompletionPlan extends PreparationPlan {
  phaseId?: string;
  completionVersion: string;
  relinkVersion: string;
  summary: TaskItem["summary"];
  references: { repository: string; number: number }[];
  phases: { id: string; file: string }[];
}

export function taskThreadFileName(id: string, phaseId?: string): string {
  const key = phaseId === undefined ? id : JSON.stringify([id, phaseId]);
  const version = createHash("sha256").update(key).digest("hex");
  return phaseId === undefined ? `worldmap-codex-${version}.json` : `worldmap-codex-phase-${version}.json`;
}

export interface TaskChatTarget {
  key: string;
  id: string;
  folder: string;
  phaseId?: string;
  delivery?: TaskPlan["delivery"];
  planVersion?: string;
  phaseVersions?: ReadonlyMap<string, string>;
}

export interface TaskCatalog {
  readonly root: string;
  list(): TaskList;
  preview(task: string, listRevision: number): TaskPreview;
  preparation(key: string, id: string, phaseId?: string): Promise<PreparationPlan>;
  refreshPullReviews(): Promise<void>;
  review(key: string, id: string, ref: PullRequestReference): Promise<{ review: ReviewAssessment; prepared: PreparationPlan; planVersion: string } | undefined>;
  completion(key: string, id: string, phaseId?: string): Promise<CompletionPlan>;
  chatTarget(key: string, id: string, phaseId?: string): TaskChatTarget | undefined;
  close(): Promise<void>;
}

async function readJson(root: string, file: string, collect?: (source: string) => void): Promise<unknown> {
  let content;
  try { content = await readSource(root, file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw error;
    throw new Error("파일 경로와 읽기 권한을 확인해 주세요.");
  }
  collect?.(content);
  try { return JSON.parse(content); }
  catch { throw new Error("JSON 형식을 확인해 주세요."); }
}

async function taskFolder(project: string, config: string, argv: string[]): Promise<string> {
  const settings = join(config, "tasks-folder.json");
  const flag = argv.indexOf("--tasks-dir");
  if (flag !== -1) {
    const value = argv[flag + 1];
    if (!value?.trim() || value.startsWith("--") || argv.lastIndexOf("--tasks-dir") !== flag) {
      throw new Error("--tasks-dir 뒤에 작업 폴더 경로 하나를 지정해 주세요.");
    }
    const path = await realpath(resolve(project, value)).catch(() => undefined);
    if (!path || !(await lstat(path).catch(() => undefined))?.isDirectory()) {
      throw new Error("진행 중 작업을 담은 폴더의 경로와 읽기 권한을 확인해 주세요.");
    }
    const temporary = join(config, `tasks-folder-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify({ path }) + "\n", { mode: 0o600, flag: "wx" });
      await rename(temporary, settings);
    } finally {
      await rm(temporary, { force: true });
    }
    return path;
  }
  try {
    const stored = await readJson(config, settings) as { path?: unknown };
    if (typeof stored?.path !== "string" || resolve(stored.path) !== stored.path) {
      throw new Error("프로젝트에 저장한 작업 폴더 경로를 확인해 주세요.");
    }
    return stored.path;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const fallback = join(config, "tasks");
  await mkdir(fallback, { recursive: true, mode: 0o700 });
  return fallback;
}

function phaseSequence(plan: TaskPlan, phases: TaskEntry["phases"], chosen: string): PhasePlan[] {
  return phaseOrder(plan, chosen).map(({ id, file }) => {
    const phase = phases.get(id);
    if (typeof phase === "string") throw new Error(phase);
    if (!phase) throw new Error(`${file}을 확인할 수 없습니다.`);
    return phase;
  });
}

function references(entry: TaskEntry, phaseId?: string): PullRequestReference[] {
  const phases = phaseId === undefined ? [...entry.phases.values()] : [entry.phases.get(phaseId)];
  const linked = phases.flatMap(phase =>
    !phase || typeof phase === "string" ? [] : phase.changes.flatMap(change => change.pullRequests ?? []));
  return [...new Map(linked.map(ref => [pullKey(ref), { ...ref, repository: ref.repository.toLowerCase() }])).values()];
}

function planSource(value: unknown): string {
  return JSON.stringify(value, (_key, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
}

async function readTask(root: string, key: string, before?: TaskEntry): Promise<TaskEntry | undefined> {
  const fallback = before?.item ?? { key, title: key, phases: [] };
  const folder = join(root, key);
  const digest = createHash("sha256");
  const legacyDigest = createHash("sha256");
  let plan: TaskPlan;
  let identity: string;
  try {
    const { dev, ino } = await lstat(folder);
    identity = JSON.stringify([folder, dev, ino]);
    digest.update(identity);
    legacyDigest.update(identity);
    plan = parseTaskPlan(await readJson(root, join(folder, commonPlanName), source => {
      const record = JSON.stringify([commonPlanName, source]);
      digest.update(record);
      legacyDigest.update(record);
    }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    return { item: { ...fallback, error: `${commonPlanName}의 ${(error as Error).message}` }, phases: new Map() };
  }
  const phases = new Map<string, PhasePlan | string>();
  const phaseSources = new Map<string, string>();
  for (const { id, file } of plan.phases) {
    try {
      const value = await readJson(root, join(folder, file), source => {
        legacyDigest.update(JSON.stringify([file, source]));
      });
      phases.set(id, parsePhasePlan(value, id));
      const phase = value as { changes: Record<string, unknown>[] };
      const implementation = { ...phase, changes: phase.changes.map(({ pullRequests, ...change }) => change) };
      const source = planSource([file, implementation]);
      phaseSources.set(id, source);
      digest.update(source);
    } catch (error) {
      phases.set(id, (error as NodeJS.ErrnoException).code === "ENOENT"
        ? `${file}을 찾을 수 없습니다. 파일을 복원하거나 공통 계획의 참조를 수정해 주세요.`
        : `${file}의 ${(error as Error).message}`);
    }
  }
  const completionVersion = legacyDigest.copy().digest("hex");
  const hasImplementation = Boolean(plan.implementation?.length);
  const planVersion = hasImplementation ? digest.digest("hex") : undefined;
  const phaseVersions = new Map<string, string>();
  if (hasImplementation) {
    const common = planSource([identity, plan.id, plan.workspaces, plan.implementation, ...(plan.delivery ? [plan.delivery] : [])]);
    for (const { id } of plan.phases) {
      try {
        const scope = phaseOrder(plan, id);
        if (scope.every(phase => phaseSources.has(phase.id))) {
          const source = planSource(["phase", id, common, scope.map(phase => [phase, phaseSources.get(phase.id)])]);
          phaseVersions.set(id, createHash("sha256").update(source).digest("hex"));
        }
      } catch {}
    }
  }
  let reviewFile: ReviewFile | string | undefined;
  try {
    reviewFile = parseReviewFile(await readJson(root, join(folder, pullReviewFile)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") reviewFile = (error as Error).message;
  }
  const entry = { plan, phases, completionVersion, planVersion, phaseVersions, reviewFile,
    legacyPlanVersion: hasImplementation ? legacyDigest.digest("hex") : undefined, item: {
    key, id: plan.id, title: plan.title, phases: plan.phases.map(({ id, title }) => ({ id, title })),
    repositoryIds: Array.from(new Set(plan.workspaces.map(({ repositoryId }) => repositoryId))),
    hasImplementation, summary: { changes: [plan.review.change], locations: [] },
  } } satisfies TaskEntry;
  if (before && before.item.id === entry.item.id && reviewFile !== undefined &&
      JSON.stringify(references(before)) === JSON.stringify(references(entry))) {
    if (before.planVersion === planVersion) {
      return { ...entry, pullReviews: before.pullReviews, item: { ...entry.item, reviewStatus: before.item.reviewStatus } };
    }
    if (before.pullReviews?.length) {
      return { ...entry, pullReviews: before.pullReviews.map(stalePlanReview),
        item: { ...entry.item, reviewStatus: "hold" } };
    }
  }
  return entry;
}

function taskPreparation(entry: TaskEntry, folder: string, id: string, phaseId?: string): PreparationPlan {
  const { plan, item } = entry;
  if (plan?.id !== id || !plan.implementation?.length) {
    throw new Error("공통 계획에 수정 대상과 기준 커밋을 지정한 뒤 다시 시도해 주세요.");
  }
  const selected = phaseId === undefined ? plan.phases.map(phase => phase.id) : [phaseId];
  const phases = selected.map(id => phaseSequence(plan, entry.phases, id).at(-1)!);
  const planVersion = phaseId === undefined ? entry.planVersion : entry.phaseVersions?.get(phaseId);
  if (!planVersion) throw new Error("최신 구현 계획을 확인해 주세요.");
  const shared = plan.implementation.map(target => ({
    ...plan.workspaces.find(space => space.id === target.workspace)!, baseCommit: target.baseCommit,
  }));
  const separate = (id: string) => shared.map(target => ({
    ...target, phaseId: id, path: "worldmap-phase-" + createHash("sha256").update(id).digest("hex") + "/" + target.path,
  }));
  const split = plan.delivery === "separate";
  const targets = split ? phases.flatMap(({ id, workspaces }) => {
    const available = separate(id);
    if (workspaces === undefined && available.length === 1) return available;
    if (workspaces === undefined) throw new Error(`세부 계획 ${id}에 수정할 작업 공간을 지정해 주세요.`);
    const scoped = available.filter(target => workspaces.includes(target.id));
    if (scoped.length !== workspaces.length) {
      throw new Error(`세부 계획 ${id}의 작업 공간을 공통 계획의 수정 대상과 대조해 주세요.`);
    }
    return scoped;
  }) : shared;
  const otherLayoutPaths = (split ? shared : plan.phases.flatMap(phase => separate(phase.id))).map(target => target.path);
  if (split && shared.some(space => targets.some(target =>
      target.path === space.path || target.path.startsWith(space.path + "/") || space.path.startsWith(target.path + "/")))) {
    throw new Error("공유 작업 공간과 단계별 작업 공간의 경로를 구분해 주세요.");
  }
  const coveredVersions = split && phaseId === undefined
    ? selected.flatMap(id => entry.phaseVersions?.get(id) ?? []) : undefined;
  return { key: item.key, id, folder, planVersion, legacyPlanVersion: phaseId === undefined ? entry.legacyPlanVersion : undefined,
    targets, otherLayoutPaths, coveredVersions };
}

function reviewPhase(entry: TaskEntry, ref: PullRequestReference): string | undefined {
  if (entry.plan?.delivery !== "separate") return;
  const matching = entry.plan.phases.filter(phase => references(entry, phase.id).some(linked => pullKey(linked) === pullKey(ref)));
  if (matching.length !== 1) throw new Error("단계별 PR은 한 단계에만 연결해 주세요.");
  return matching[0].id;
}

type PlanApproval = (plan: PreparationPlan) => Promise<boolean>;

export async function openTaskCatalog(project: string, config: string, argv: string[], changed: () => void,
  approved: PlanApproval): Promise<TaskCatalog> {
  return openTaskCatalogAt(await taskFolder(project, config, argv), changed, approved);
}

export async function openTaskCatalogAt(root: string, changed: () => void, approved?: PlanApproval): Promise<TaskCatalog> {
  if (await realpath(root).catch(() => undefined) !== root || !(await lstat(root).catch(() => undefined))?.isDirectory()) {
    throw new Error("작업 폴더의 실제 경로와 읽기 권한을 확인해 주세요.");
  }
  let entries = new Map<string, TaskEntry>();
  let error: string | undefined;
  let revision = 0;
  let publishedRevision = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let first: number | undefined;
  let reading: Promise<void> = Promise.resolve();
  let closed = false;
  let remoteReading = false;
  let checkAgain = false;

  async function refreshPullReviews(): Promise<void> {
    if (remoteReading) { checkAgain = true; return; }
    const snapshot = entries;
    const candidates = [...snapshot].filter(([, entry]) => entry.reviewFile !== undefined && !entry.item.error);
    if (!candidates.length) return;
    remoteReading = true;
    try {
      const pulls = new Map<string, CurrentPull | undefined>();
      let updated = false;
      for (const [key, entry] of candidates) {
        const refs = references(entry);
        const assessments: { ref: PullRequestReference; assessment?: ReviewAssessment }[] =
          typeof entry.reviewFile === "string" ? refs.map(ref => ({ ref })) :
          entry.reviewFile!.reviews.flatMap(assessment => refs.some(ref => pullKey(ref) === pullKey(assessment))
            ? [{ ref: assessment, assessment }] : []);
        const next: ReviewView[] = [];
        for (const candidate of assessments) {
          if (closed || snapshot !== entries) return;
          const { ref } = candidate;
          if (!candidate.assessment) {
            next.push(holdView(ref, "PR 검토 기록을 읽을 수 없습니다. " + entry.reviewFile));
            continue;
          }
          const id = pullKey(ref);
          if (!pulls.has(id)) pulls.set(id, await currentPull(root, ref).catch(() => undefined));
          const remote = pulls.get(id);
          const { assessment } = candidate;
          const currentPlan = entry.planVersion === (entry.reviewFile as ReviewFile).planVersion;
          const view = remote
            ? reviewView(assessment, remote, currentPlan)
            : holdView(ref, "GitHub에서 PR의 최신 상태를 확인하지 못했습니다.");
          if (view) next.push(view);
          else if (remote?.open && !remote.draft && assessment.status === "pass" && approved) {
            const confirmed = await Promise.resolve().then(() =>
              approved(taskPreparation(entry, join(root, key), entry.plan!.id, reviewPhase(entry, ref)))).catch(() => false);
            if (!confirmed) {
              next.push({ ...holdView(ref, "현재 계획의 승인 기록을 확인하지 못했습니다."), title: remote.title });
            }
          }
        }
        if (closed || snapshot !== entries) return;
        if (JSON.stringify(entry.pullReviews ?? []) !== JSON.stringify(next)) {
          const status = next.find(review => review.status === "hold")?.status ?? next[0]?.status;
          entries.set(key, { ...entry, pullReviews: next, item: { ...entry.item, reviewStatus: status } });
          updated = true;
        }
      }
      if (updated) {
        publishedRevision++;
        changed();
      }
    } finally {
      remoteReading = false;
      if (!closed && checkAgain) {
        checkAgain = false;
        void refreshPullReviews();
      }
    }
  }

  const pullTimer = setInterval(() => void refreshPullReviews(), 30_000).unref();

  async function reload(number: number): Promise<void> {
    try {
      const folders = await readdir(root, { withFileTypes: true });
      const next = new Map<string, TaskEntry>();
      for (const folder of folders.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!folder.isDirectory() || isProtected(root, join(root, folder.name))) continue;
        const entry = await readTask(root, folder.name, entries.get(folder.name));
        if (entry) next.set(folder.name, entry);
      }
      const ids = new Map<string, TaskEntry>();
      for (const entry of next.values()) {
        if (!entry.plan) continue;
        const duplicate = ids.get(entry.plan.id);
        if (duplicate) {
          entry.item.error = duplicate.item.error = `작업 ID ${entry.plan.id}가 중복됩니다.`;
        }
        else ids.set(entry.plan.id, entry);
      }
      if (closed || number !== revision) return;
      entries = next;
      error = undefined;
    } catch {
      if (closed || number !== revision) return;
      error = "작업 목록을 확인할 수 없습니다. 작업 폴더와 읽기 권한을 확인해 주세요.";
    }
    publishedRevision++;
    changed();
    void refreshPullReviews();
  }

  const watcher = watch(root, {
    depth: 1, ignoreInitial: true, followSymlinks: false,
    ignored(path: string) {
      const scoped = relative(root, path);
      if (!scoped) return false;
      const parts = scoped.split(sep);
      if (parts[0] === ".." || isProtected(root, path) || parts.length > 2) return true;
      return parts.length === 2 && parts[1] !== commonPlanName && parts[1] !== pullReviewFile && !isPhaseFile(parts[1]);
    },
  });
  watcher.on("all", () => {
    const number = ++revision;
    const now = performance.now();
    first ??= now;
    clearTimeout(timer);
    timer = setTimeout(() => {
      first = undefined;
      reading = reading.then(() => reload(number));
    }, Math.max(0, Math.min(300, first + 2_000 - now)));
  });
  watcher.on("error", () => {
    revision++;
    clearTimeout(timer);
    first = undefined;
    error = "작업 폴더의 변경을 확인할 수 없습니다. 경로와 권한을 확인한 뒤 World Map을 다시 실행해 주세요.";
    publishedRevision++;
    changed();
  });
  try {
    await once(watcher, "ready");
    reading = reload(revision);
    await reading;
  } catch (error) {
    clearInterval(pullTimer);
    await watcher.close();
    throw error;
  }

  async function currentTask(key: string, id: string) {
    if (error || entries.get(key)?.plan?.id !== id || entries.get(key)?.item.error) {
      throw new Error("진행 중 작업과 계획을 다시 열어 주세요.");
    }
    const folder = join(root, key);
    if (await realpath(folder) !== folder) throw new Error("작업 폴더의 실제 경로를 확인해 주세요.");
    const entry = await readTask(root, key);
    if (entry?.plan?.id !== id) throw new Error("진행 중 작업과 계획을 다시 열어 주세요.");
    return { entry, folder };
  }

  async function preparation(key: string, id: string, phaseId?: string) {
    const { entry, folder } = await currentTask(key, id);
    return { entry, prepared: taskPreparation(entry, folder, id, phaseId) };
  }

  return {
    root,
    refreshPullReviews,
    list: () => ({ tasks: Array.from(entries.values(), ({ item }) => item), revision: publishedRevision, error }),
    chatTarget(key, id, phaseId) {
      const entry = entries.get(key);
      if (error || entry?.plan?.id !== id || entry.item.error) return;
      if (phaseId !== undefined && !entry.plan.phases.some(phase => phase.id === phaseId)) return;
      return { key, id, folder: join(root, key), phaseId, delivery: entry.plan.delivery,
        planVersion: entry.planVersion, phaseVersions: entry.phaseVersions };
    },
    preview(key, listRevision) {
      if (listRevision !== publishedRevision) return { stale: true };
      const entry = entries.get(key);
      if (!entry) return { error: "해당 작업을 찾을 수 없습니다." };
      if (entry.item.error || !entry.plan) return { error: entry.item.error };
      if (error) return { error };
      const plan = entry.plan;
      try {
        const phases: PhasePreview[] = plan.phases.map(({ id, title }) => {
          const phase = phaseSequence(plan, entry.phases, id).at(-1)!;
          const tests = phase.tests ?? (plan.phases.length === 1 ? plan.review.tests : undefined);
          return { id, title, summary: phase.summary, changes: phase.changes.map(({ id, reason }) => ({ id, reason })), tests };
        });
        return { review: plan.review, phases, pullReviews: entry.pullReviews, planVersion: entry.planVersion };
      } catch (error) {
        return { error: (error as Error).message };
      }
    },
    async preparation(key, id, phaseId) {
      return (await preparation(key, id, phaseId)).prepared;
    },
    async review(key, id, ref) {
      const { entry, folder } = await currentTask(key, id);
      const file = entry.reviewFile;
      if (!file || typeof file === "string" || file.planVersion !== entry.planVersion ||
          !references(entry).some(linked => pullKey(linked) === pullKey(ref))) return;
      const review = file.reviews.find(candidate => pullKey(candidate) === pullKey(ref));
      if (!review) return;
      const prepared = taskPreparation(entry, folder, id, reviewPhase(entry, ref));
      return { review, prepared, planVersion: file.planVersion };
    },
    async completion(key, id, phaseId) {
      const { entry, prepared } = await preparation(key, id, phaseId);
      const split = entry.plan!.delivery === "separate";
      const scoped = phaseId !== undefined;
      if (!split && scoped) throw new Error("완료할 PR의 제출 단위를 확인해 주세요.");
      const phases = phaseId === undefined ? [...entry.phases.values()] : [entry.phases.get(phaseId)];
      const changes = phases.flatMap(phase => !phase || typeof phase === "string" ? [] : phase.changes);
      if (!changes.length || changes.some(change => !change.pullRequests?.length)) {
        throw new Error("완료할 세부 계획의 변경에 필요한 PR을 모두 연결해 주세요.");
      }
      const linked = references(entry, phaseId).map(({ repository, number }) => ({ repository: repository.toLowerCase(), number }));
      if (split) for (const ref of linked) reviewPhase(entry, ref);
      // PR 번호를 제외하고 어떤 변경들이 같은 저장소의 하나의 PR을 기다리는지 보존한다.
      const pullSlots = new Map<string, [string, number[]]>();
      for (const [index, change] of changes.entries()) {
        for (const ref of change.pullRequests ?? []) {
          const key = pullKey(ref);
          const slot: [string, number[]] = pullSlots.get(key) ?? [ref.repository.toLowerCase(), []];
          if (slot[1].at(-1) !== index) slot[1].push(index);
          pullSlots.set(key, slot);
        }
      }
      const requiredPulls = [...pullSlots.values()].map(planSource).sort();
      const relinkVersion = createHash("sha256").update(planSource([prepared.planVersion, requiredPulls])).digest("hex");
      const planPhases = entry.plan!.phases.filter(phase => phaseId === undefined || phase.id === phaseId);
      return { ...prepared, phaseId, relinkVersion, completionVersion: scoped
        ? createHash("sha256").update(planSource([prepared.planVersion, linked])).digest("hex")
        : entry.completionVersion!,
        references: linked, summary: scoped ? { changes: [planPhases[0].title], locations: [] } : entry.item.summary,
        phases: planPhases.map(({ id, file }) => ({ id, file })) };
    },
    async close() {
      closed = true;
      clearInterval(pullTimer);
      clearTimeout(timer);
      await watcher.close();
      await reading;
    },
  };
}
