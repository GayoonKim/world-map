import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { watch } from "chokidar";
import { commonPlanName, isPhaseFile, parsePhasePlan, parseTaskPlan, phaseOrder } from "./plan.js";
import type { PhasePlan, PhasePreview, PullRequestReference, TaskItem, TaskList, TaskPlan, TaskPreview } from "./plan.js";
import { currentPull, holdView, issueCriteria, issueEvidenceView, issueState, parseReviewFile, pullKey,
  pullReviewFile, reviewView, stalePlanReview } from "./pr-review.js";
import type { CurrentPull, IssueDecisionSource, IssueView, ReviewAssessment, ReviewBasis,
  ReviewChatContext, ReviewChatSelection, ReviewFile, ReviewIssue, ReviewView } from "./pr-review.js";
import type { MergedPull } from "./remote-sync.js";
import { isProtected, readSource } from "./sources.js";
import { RequestError } from "./local-http.js";
import { readLocalClosure } from "./local-task-closure.js";

interface TaskEntry {
  completionVersion?: string;
  item: TaskItem;
  plan?: TaskPlan;
  phases: Map<string, PhasePlan | string>;
  planVersion?: string;
  phaseVersions?: ReadonlyMap<string, string>;
  legacyPlanVersion?: string;
  reviewFile?: ReviewFile | string;
  reviewState?: "v3" | "unreadable";
  reviewDigest?: string;
  pullReviews?: ReviewView[];
}

export interface PreparationPlan {
  key: string;
  id: string;
  folder: string;
  planVersion: string;
  legacyPlanVersion?: string;
  coveredPhases?: { id: string; version: string }[];
  otherLayoutPaths?: string[];
  targets: { id: string; repositoryId: string; path: string; baseCommit: string; phaseId?: string }[];
}

export interface CompletionPlan extends PreparationPlan {
  phaseId?: string;
  completionVersion: string;
  approvalVersion: string;
  relinkVersion: string;
  reviewState?: TaskEntry["reviewState"];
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

export interface LocalClosurePlan {
  key: string;
  id: string;
  title: string;
  folder: string;
  version: string;
  phaseIds: string[];
  acceptance: string[];
  linkedPulls: PullRequestReference[];
  preparation?: PreparationPlan;
}

export interface TaskCatalog {
  readonly root: string;
  list(): TaskList;
  lookupTask(query: { title?: string; taskId?: string }): Promise<TaskLookup>;
  localClosure(id: string, key?: string): Promise<LocalClosurePlan>;
  removeLocallyClosed(key: string): void;
  namedPreparation(id: string, phaseId: string, expectedKey?: string): Promise<{
    title: string; phase: { id: string; title: string }; prerequisites: string[]; plan: PreparationPlan;
  }>;
  sharedPreparation(id: string, expectedKey?: string): Promise<{ title: string; plan: PreparationPlan }>;
  preview(task: string, listRevision: number): TaskPreview;
  linkedPulls(key: string, id: string, phaseId?: string): PullRequestReference[];
  phaseApprovalVersion(key: string, id: string, phaseId: string): string | undefined;
  preparation(key: string, id: string, phaseId?: string): Promise<PreparationPlan>;
  refreshPullReviews(): Promise<void>;
  review(key: string, id: string, ref: PullRequestReference): Promise<{ review: ReviewAssessment; prepared: PreparationPlan; planVersion: string } | undefined>;
  completion(key: string, id: string, phaseId?: string): Promise<CompletionPlan>;
  completionReview(key: string, id: string, merged?: readonly MergedPull[]):
    Promise<{ digest: string | null; state?: TaskEntry["reviewState"]; error?: string }>;
  issueSource(key: string, id: string, selection: PullRequestReference & { head: string; issueId: string; path: string; line: number }):
    Promise<{ source: { path: string; line: number }; head: string } | undefined>;
  reviewChat(target: TaskChatTarget, context: ReviewChatSelection): Promise<ReviewChatContext>;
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

type TaskMatch = { key: string; id: string; title: string; repositoryIds: string[] };
type TaskLookup =
  | { status: "not_found" }
  | { status: "ambiguous"; candidates: Omit<TaskMatch, "key">[] }
  | { status: "found"; task: { key: string; id: string; title: string; folder: string };
      planVersion?: string; closureVersion?: string; delivery: "shared" | "separate"; review: TaskPlan["review"];
      workspaces: TaskPlan["workspaces"]; implementation: TaskPlan["implementation"];
      phases: (PhasePlan & { title: string; dependsOn: string[]; planVersion?: string })[];
      linkedPulls: PullRequestReference[] };

async function taskMatches(root: string, closed: (id: string) => Promise<boolean>): Promise<TaskMatch[]> {
  const folders = await readdir(root, { withFileTypes: true });
  const matches: TaskMatch[] = [];
  for (const folder of folders.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!folder.isDirectory() || isProtected(root, join(root, folder.name))) continue;
    const raw = await readJson(root, join(root, folder.name, commonPlanName)).catch(() => undefined) as {
      id?: unknown; title?: unknown; workspaces?: { repositoryId?: unknown }[];
    } | undefined;
    if (typeof raw?.id !== "string" || typeof raw?.title !== "string" || !raw.id.trim() || !raw.title.trim()) continue;
    if (await closed(raw.id.trim())) continue;
    const repositoryIds = Array.isArray(raw.workspaces)
      ? raw.workspaces.flatMap(space => typeof space?.repositoryId === "string" ? [space.repositoryId] : [])
      : [];
    matches.push({ key: folder.name, id: raw.id.trim(), title: raw.title.trim(), repositoryIds: [...new Set(repositoryIds)] });
  }
  return matches;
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

function changePullSlots(changes: PhasePlan["changes"]) {
  const pullSlots = new Map<string, [string, number[]]>();
  for (const [index, change] of changes.entries()) {
    for (const ref of change.pullRequests ?? []) {
      const key = pullKey(ref);
      const slot: [string, number[]] = pullSlots.get(key) ?? [ref.repository.toLowerCase(), []];
      if (slot[1].at(-1) !== index) slot[1].push(index);
      pullSlots.set(key, slot);
    }
  }
  return pullSlots;
}

function phaseApprovalDigest(planVersion: string, pullSlots: ReturnType<typeof changePullSlots>) {
  const assignments = [...pullSlots].map(([key, [, indexes]]) => planSource([key, indexes])).sort();
  return createHash("sha256").update(planSource([planVersion, assignments])).digest("hex");
}

function references(entry: TaskEntry, phaseId?: string): PullRequestReference[] {
  const phases = phaseId === undefined ? [...entry.phases.values()] : [entry.phases.get(phaseId)];
  const linked = phases.flatMap(phase =>
    !phase || typeof phase === "string" ? [] : phase.changes.flatMap(change => change.pullRequests ?? []));
  return [...new Map(linked.map(ref => [pullKey(ref), { ...ref, repository: ref.repository.toLowerCase() }])).values()];
}

function issueRefs(issue: ReviewIssue, linked: ReadonlySet<string>): ReviewBasis[] {
  return issue.pulls.filter(ref => linked.has(pullKey(ref)));
}

function issueDecisions(entry: TaskEntry): ReadonlyMap<string, IssueDecisionSource | undefined> {
  const decisions = new Map<string, IssueDecisionSource | undefined>();
  if (!entry.plan || [...entry.phases.values()].some(phase => typeof phase === "string")) return decisions;
  const resolveTest = (phaseId: string, name: string) => {
    const phase = entry.phases.get(phaseId);
    if (!phase || typeof phase === "string") return;
    const tests = phase.tests ?? (entry.plan!.phases.length === 1 ? entry.plan!.review.tests : undefined);
    const matches = tests?.filter(test => test.name === name);
    return matches?.length === 1 ? matches[0] : undefined;
  };
  for (const { id: phaseId, file } of entry.plan.phases) {
    const phase = entry.phases.get(phaseId) as PhasePlan;
    for (const change of phase.changes) {
      for (const decision of change.issueDecisions ?? []) {
        const criteria = issueCriteria(decision.id, decision, resolveTest);
        const source = criteria && phase.changes.filter(item => item.id === change.id).length === 1
          ? { phaseId, file, changeId: change.id, criteria } : undefined;
        decisions.set(decision.id, decisions.has(decision.id) ? undefined : source);
      }
    }
  }
  return decisions;
}

function issueCards(entry: TaskEntry, pulls: ReadonlyMap<string, CurrentPull | undefined>): ReviewView[] {
  if (!entry.reviewFile || typeof entry.reviewFile === "string" || entry.reviewFile.schemaVersion !== 3) return [];
  const cards = new Map<string, ReviewView>();
  const linked = new Set(references(entry).map(pullKey));
  const decisions = issueDecisions(entry);
  for (const issue of entry.reviewFile.issues) {
    const refs = issueRefs(issue, linked);
    const decision = decisions.get(issue.id);
    const state = issueState(issue, decision, refs, pulls);
    const present = refs.filter(ref => {
      const remote = pulls.get(pullKey(ref));
      return !remote || remote.open;
    });
    const projections = present.length ? present : [refs.at(-1) ?? issue.pulls.at(-1)!];
    for (const ref of projections) {
      const key = pullKey(ref);
      let card = cards.get(key);
      if (!card) {
        const remote = pulls.get(key);
        card = { ...(remote ? { repository: ref.repository, number: ref.number, status: "review" as const, title: remote.title }
          : holdView(ref, "GitHub에서 PR의 최신 상태를 확인하지 못했습니다.")), issues: [] };
        cards.set(key, card);
      }
      if (state === "verification" || state === "stale" || state === "failed") card.status = "hold";
      const view: IssueView = { id: issue.id, observation: issue.observation, question: issue.question,
        head: ref.head, state, decision, evidence: issueEvidenceView(issue.evidence, issue.pulls),
        verificationEvidence: issue.verification && issueEvidenceView(issue.verification.evidence, issue.verification.pulls) };
      card.issues!.push(view);
    }
  }
  return [...cards.values()];
}

function planSource(value: unknown): string {
  return JSON.stringify(value, (_key, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
}

export async function createTaskPlan(root: string, task: unknown, phases: unknown,
  registeredRepositories: ReadonlySet<string>): Promise<{ key: string; id: string; created: boolean }> {
  let plan: TaskPlan;
  const files = new Map<string, unknown>([[commonPlanName, task]]);
  try {
    plan = parseTaskPlan(task);
    const phaseInputs = new Map(Array.isArray(phases) ? phases.map(phase => [phase?.id, phase] as const) : []);
    if (!Array.isArray(phases) || phaseInputs.size !== phases.length || phases.length !== plan.phases.length) {
      throw new Error("공통 계획에 적힌 세부 계획을 각각 한 번씩 제출해 주세요.");
    }
    if (plan.workspaces.some(({ repositoryId }) => !registeredRepositories.has(repositoryId))) {
      throw new Error("이 World Map에 등록된 저장소 ID를 지정해 주세요.");
    }
    for (const { id, file } of plan.phases) {
      phaseOrder(plan, id);
      const input = phaseInputs.get(id);
      const phase = parsePhasePlan(input, id);
      if (phase.workspaces?.some(workspace => !plan.workspaces.some(({ id }) => id === workspace))) {
        throw new Error(`세부 계획 ${id}의 작업 공간을 공통 계획과 대조해 주세요.`);
      }
      files.set(file, input);
    }
  } catch (error) {
    throw new RequestError(400, (error as Error).message);
  }

  const id = plan.id;
  const key = `task-${createHash("sha256").update(id).digest("hex")}`;
  const destination = join(root, key);
  const matches = [];
  for (const folder of await readdir(root, { withFileTypes: true })) {
    if (!folder.isDirectory() || isProtected(root, join(root, folder.name))) continue;
    const common = await readJson(root, join(root, folder.name, commonPlanName)).catch(() => undefined) as { id?: unknown } | undefined;
    if (typeof common?.id === "string" && common.id.trim() === id) matches.push(folder.name);
  }

  const conflict = "같은 작업 ID의 다른 계획이 있습니다. 기존 작업을 확인해 주세요.";
  async function existing(existingKey: string) {
    await Promise.all(Array.from(files, async ([name, expected]) => {
      const saved = await readJson(root, join(root, existingKey, name)).catch(() => undefined);
      if (planSource(saved) !== planSource(expected)) throw new RequestError(409, conflict);
    }));
    return { key: existingKey, id, created: false };
  }
  if (matches.length > 1) throw new RequestError(409, conflict);
  if (matches.length === 1) return existing(matches[0]);
  const occupied = await lstat(destination).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (occupied) return existing(key);

  // Publish the complete directory with one rename on the same volume.
  const staging = join(root, ".worldmap");
  await mkdir(staging, { recursive: true, mode: 0o700 });
  if (await realpath(staging) !== staging) throw new RequestError(409, "작업 폴더의 실제 경로를 확인해 주세요.");
  const pending = await mkdtemp(join(staging, "task-"));
  try {
    await Promise.allSettled(Array.from(files, ([name, value]) =>
      writeFile(join(pending, name), JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" }))).then(results => {
      for (const result of results) if (result.status === "rejected") throw result.reason;
    });
    try { await rename(pending, destination); }
    catch (error) {
      if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      return existing(key);
    }
    return { key, id, created: true };
  } finally {
    await rm(pending, { recursive: true, force: true });
  }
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
  let reviewDigest: string | undefined;
  let reviewState: TaskEntry["reviewState"];
  try {
    const input = await readJson(root, join(folder, pullReviewFile), source => {
      reviewDigest = createHash("sha256").update(source).digest("hex");
    });
    if (input && typeof input === "object" && "schemaVersion" in input && input.schemaVersion === 3) reviewState = "v3";
    reviewFile = parseReviewFile(input);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      reviewFile = (error as Error).message;
      reviewState ??= before?.reviewState ?? "unreadable";
    } else if (before?.reviewState) {
      reviewFile = "이전에 확인한 PR 검토 기록을 찾을 수 없습니다.";
      reviewState = before.reviewState;
    }
  }
  const entry = { plan, phases, completionVersion, planVersion, phaseVersions, reviewFile, reviewDigest, reviewState,
    legacyPlanVersion: hasImplementation ? legacyDigest.digest("hex") : undefined, item: {
    key, id: plan.id, title: plan.title, phases: plan.phases.map(({ id, title }) => ({ id, title })),
    repositoryIds: Array.from(new Set(plan.workspaces.map(({ repositoryId }) => repositoryId))),
    hasImplementation, summary: { changes: [plan.review.change], locations: [] },
  } } satisfies TaskEntry;
  if (before && before.item.id === entry.item.id) {
    if (typeof reviewFile === "string" && before.pullReviews?.some(card => card.issues?.length)) {
      const blocked = before.pullReviews.map(card => ({ ...card, ...holdView(card, "PR 검토 기록을 읽을 수 없습니다. " + reviewFile),
        issues: card.issues?.map(issue => ({ ...issue, decision: undefined, state: "stale" as const })) }));
      return { ...entry, pullReviews: blocked, item: { ...entry.item, reviewStatus: "hold" } };
    }
    if (reviewFile && typeof reviewFile !== "string" && reviewFile.schemaVersion === 3) {
      return { ...entry, pullReviews: before.pullReviews, item: { ...entry.item, reviewStatus: before.item.reviewStatus } };
    }
  }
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
  const coveredPhases = split && phaseId === undefined ? selected.flatMap(id => {
    const version = entry.phaseVersions?.get(id);
    return version ? [{ id, version }] : [];
  }) : undefined;
  return { key: item.key, id, folder, planVersion, legacyPlanVersion: phaseId === undefined ? entry.legacyPlanVersion : undefined,
    targets, otherLayoutPaths, coveredPhases };
}

function reviewPhase(entry: TaskEntry, ref: PullRequestReference): string | undefined {
  if (entry.plan?.delivery !== "separate") return;
  const matching = entry.plan.phases.filter(phase => references(entry, phase.id).some(linked => pullKey(linked) === pullKey(ref)));
  if (matching.length !== 1) throw new Error("단계별 PR은 한 단계에만 연결해 주세요.");
  return matching[0].id;
}

type PlanApproval = (plan: PreparationPlan) => Promise<boolean>;

export async function openTaskCatalog(project: string, config: string, argv: string[], changed: () => void,
  approved?: PlanApproval, options?: { observePullReviews?: boolean }): Promise<TaskCatalog> {
  return openTaskCatalogAt(await taskFolder(project, config, argv), changed, approved, {
    ...options, closedTask: async id => Boolean(await readLocalClosure(config, id)),
  });
}

export async function openTaskCatalogAt(root: string, changed: () => void, approved?: PlanApproval,
  { observePullReviews = true, closedTask = async (_id: string) => false } = {}): Promise<TaskCatalog> {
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
    if (!observePullReviews) return;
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
        const linked = new Set(refs.map(pullKey));
        const file = entry.reviewFile!;
        const next = new Map<string, ReviewView>();
        if (typeof file === "string") {
          const retained = new Map(refs.map(ref => [pullKey(ref), ref]));
          for (const card of entry.pullReviews ?? []) {
            if (card.issues?.length) retained.set(pullKey(card), card);
          }
          for (const ref of retained.values()) {
            const original = entry.pullReviews?.find(card => pullKey(card) === pullKey(ref));
            next.set(pullKey(ref), {
              ...holdView(ref, "PR 검토 기록을 읽을 수 없습니다. " + file), title: original?.title,
              issues: original?.issues?.map(issue => ({ ...issue, decision: undefined, state: "stale" })),
            });
          }
        } else {
          const assessments = file.reviews.filter(assessment => linked.has(pullKey(assessment)));
          const issueRefs = file.schemaVersion === 3 ? file.issues.flatMap(issue => issue.pulls) : [];
          for (const ref of [...assessments, ...issueRefs]) {
            if (closed || snapshot !== entries) return;
            const id = pullKey(ref);
            if (!pulls.has(id)) pulls.set(id, await currentPull(root, ref).catch(() => undefined));
          }
          for (const assessment of assessments) {
            if (closed || snapshot !== entries) return;
            const id = pullKey(assessment);
            const remote = pulls.get(id);
            const currentPlan = entry.planVersion === file.planVersion;
            const view = remote
              ? reviewView(assessment, remote, currentPlan)
              : holdView(assessment, "GitHub에서 PR의 최신 상태를 확인하지 못했습니다.");
            if (view) next.set(id, view);
            else if (remote?.open && !remote.draft && assessment.status === "pass" && approved) {
              const confirmed = await Promise.resolve().then(() =>
                approved(taskPreparation(entry, join(root, key), entry.plan!.id, reviewPhase(entry, assessment)))).catch(() => false);
              if (!confirmed) {
                next.set(id, { ...holdView(assessment, "현재 계획의 승인 기록을 확인하지 못했습니다."), title: remote.title });
              }
            }
          }
          for (const card of issueCards(entry, pulls)) {
            const id = pullKey(card);
            const assessment = next.get(id);
            if (!assessment && card.issues!.every(issue => issue.state === "confirmed")) continue;
            next.set(id, assessment
              ? { ...assessment, status: card.status === "hold" ? "hold" : assessment.status, issues: card.issues }
              : card);
          }
        }
        const views = [...next.values()];
        if (closed || snapshot !== entries) return;
        const status = typeof file === "string" ? "hold" : views.find(review => review.status === "hold")?.status ?? views[0]?.status;
        if (status !== entry.item.reviewStatus || JSON.stringify(entry.pullReviews ?? []) !== JSON.stringify(views)) {
          entries.set(key, { ...entry, pullReviews: views, item: { ...entry.item, reviewStatus: status } });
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

  const pullTimer = observePullReviews ? setInterval(() => void refreshPullReviews(), 30_000).unref() : undefined;

  async function reload(number: number): Promise<void> {
    try {
      const folders = await readdir(root, { withFileTypes: true });
      const next = new Map<string, TaskEntry>();
      for (const folder of folders.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!folder.isDirectory() || isProtected(root, join(root, folder.name))) continue;
        const entry = await readTask(root, folder.name, entries.get(folder.name));
        if (entry && (!entry.plan || !await closedTask(entry.plan.id))) next.set(folder.name, entry);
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

  async function readActiveTask(key: string, id: string) {
    if (await closedTask(id)) throw new RequestError(409, "이미 종료된 작업입니다.");
    const folder = join(root, key);
    if (await realpath(folder) !== folder) throw new Error("작업 폴더의 실제 경로를 확인해 주세요.");
    const entry = await readTask(root, key, entries.get(key));
    if (entry?.plan?.id !== id) throw new RequestError(409, entry?.item.error ?? "진행 중 작업과 계획을 다시 열어 주세요.");
    return { entry, folder, plan: entry.plan };
  }

  async function namedActiveTask(id: string, expectedKey?: string) {
    if (error) throw new RequestError(409, error);
    const matches = (await taskMatches(root, closedTask)).filter(task => task.id === id);
    if (matches.length !== 1 || (expectedKey !== undefined && matches[0].key !== expectedKey)) {
      throw new RequestError(409, "진행 중 작업의 ID를 다시 확인해 주세요.");
    }
    return readActiveTask(matches[0].key, id);
  }

  async function currentTask(key: string, id: string) {
    if (error || entries.get(key)?.plan?.id !== id || entries.get(key)?.item.error) {
      throw new Error("진행 중 작업과 계획을 다시 열어 주세요.");
    }
    return readActiveTask(key, id);
  }

  async function preparation(key: string, id: string, phaseId?: string) {
    const { entry, folder } = await currentTask(key, id);
    return { entry, prepared: taskPreparation(entry, folder, id, phaseId) };
  }

  async function pendingIssues(entry: TaskEntry, issues: ReviewIssue[], merged?: readonly MergedPull[]): Promise<boolean> {
    const linked = new Set(references(entry).map(pullKey));
    const decisions = issueDecisions(entry);
    const refs = new Map(issues.flatMap(issue => issueRefs(issue, linked)).map(ref => [pullKey(ref), ref]));
    const recorded = new Map(merged?.map(item => [pullKey(item), item]));
    const pulls = new Map(await Promise.all([...refs].map(async ([key, ref]) => {
      const remote = await currentPull(root, ref).catch(() => undefined);
      const receipt = recorded.get(key);
      const matchesReceipt = receipt && remote?.merge === receipt.merge && remote.head === receipt.head && remote.baseRef === receipt.base;
      return [key, merged === undefined || matchesReceipt ? remote : undefined] as const;
    })));
    return issues.some(issue => issueState(issue, decisions.get(issue.id), issueRefs(issue, linked), pulls) !== "confirmed");
  }

  return {
    root,
    refreshPullReviews,
    list: () => ({ tasks: Array.from(entries.values(), ({ item }) => item), revision: publishedRevision, error }),
    async lookupTask({ title, taskId }) {
      if (error) throw new RequestError(409, error);
      const tasks = await taskMatches(root, closedTask);
      const hits = tasks.filter(task => taskId === undefined ? task.title === title?.trim() : task.id === taskId);
      if (!hits.length) return { status: "not_found" };
      if (hits.length > 1) return { status: "ambiguous", candidates: hits.map(({ id, title, repositoryIds }) => ({ id, title, repositoryIds })) };
      const [hit] = hits;
      if (tasks.some(task => task.key !== hit.key && task.id === hit.id)) {
        throw new RequestError(409, "같은 작업 ID가 중복됩니다. 계획의 작업 ID를 확인해 주세요.");
      }
      const { entry, folder, plan } = await readActiveTask(hit.key, hit.id);
      if (title !== undefined && plan.title !== title.trim()) {
        throw new RequestError(409, "작업 이름이 바뀌었습니다. 최신 이름으로 다시 조회해 주세요.");
      }
      const ordered = [...new Set(plan.phases.flatMap(({ id }) => phaseOrder(plan, id)))];
      const phases = ordered.map(({ id, title, dependsOn }) => {
        const phase = entry.phases.get(id);
        if (!phase || typeof phase === "string") throw new RequestError(409, phase ?? "세부 계획을 확인해 주세요.");
        return { ...phase, title, dependsOn, planVersion: entry.phaseVersions?.get(id),
          tests: phase.tests ?? (plan.phases.length === 1 ? plan.review.tests : undefined) };
      });
      return { status: "found", task: { key: hit.key, id: plan.id, title: plan.title, folder },
        planVersion: entry.planVersion, closureVersion: entry.completionVersion, delivery: plan.delivery ?? "shared", review: plan.review,
        workspaces: plan.workspaces, implementation: plan.implementation, phases, linkedPulls: references(entry) };
    },
    async localClosure(id, key) {
      const { entry, folder, plan } = await namedActiveTask(id, key);
      if (!entry.completionVersion) throw new RequestError(409, "종료할 작업의 최신 계획을 확인해 주세요.");
      return { key: entry.item.key, id, folder, title: plan.title, version: entry.completionVersion,
        phaseIds: plan.phases.map(phase => phase.id), acceptance: plan.review.acceptance,
        linkedPulls: references(entry), preparation: entry.planVersion ? taskPreparation(entry, folder, id) : undefined };
    },
    removeLocallyClosed(key) {
      const number = ++revision;
      if (entries.delete(key)) {
        publishedRevision++;
        changed();
      }
      reading = reading.then(() => reload(number));
    },
    async namedPreparation(id, phaseId, expectedKey?) {
      const { entry, folder, plan } = await namedActiveTask(id, expectedKey);
      if (plan.delivery !== "separate") throw new RequestError(409, "단계별 PR 계획의 작업을 지정해 주세요.");
      const order = phaseOrder(plan, phaseId);
      return { title: plan.title, phase: order.at(-1)!, prerequisites: order.slice(0, -1).map(entry => entry.id),
        plan: taskPreparation(entry, folder, id, phaseId) };
    },
    async sharedPreparation(id, expectedKey) {
      const { entry, folder, plan } = await namedActiveTask(id, expectedKey);
      if (plan.delivery === "separate") throw new RequestError(409, "단계별 PR 계획은 기존 단계 준비를 사용해 주세요.");
      return { title: plan.title, plan: taskPreparation(entry, folder, id) };
    },
    chatTarget(key, id, phaseId) {
      const entry = entries.get(key);
      if (error || entry?.plan?.id !== id || entry.item.error) return;
      if (phaseId !== undefined && !entry.plan.phases.some(phase => phase.id === phaseId)) return;
      return { key, id, folder: join(root, key), phaseId, delivery: entry.plan.delivery,
        planVersion: entry.planVersion, phaseVersions: entry.phaseVersions };
    },
    linkedPulls(key, id, phaseId) {
      const entry = entries.get(key);
      return entry?.plan?.id === id ? references(entry, phaseId) : [];
    },
    phaseApprovalVersion(key, id, phaseId) {
      const entry = entries.get(key);
      if (error || entry?.plan?.id !== id || entry.item.error || entry.plan.delivery !== "separate") return;
      const version = entry.phaseVersions?.get(phaseId);
      const phase = entry.phases.get(phaseId);
      if (!version || !phase || typeof phase === "string") return;
      return phaseApprovalDigest(version, changePullSlots(phase.changes));
    },
    preview(key, listRevision) {
      if (listRevision !== publishedRevision) return { stale: true };
      const entry = entries.get(key);
      if (!entry) return { error: "해당 작업을 찾을 수 없습니다." };
      if (entry.item.error || !entry.plan) return { error: entry.item.error };
      if (error) return { error };
      const plan = entry.plan;
      const pullReviews = entry.pullReviews ?? [];
      const pullReviewError = !pullReviews.length && typeof entry.reviewFile === "string" ? entry.reviewFile : undefined;
      try {
        const phases: PhasePreview[] = plan.phases.map(({ id, title }) => {
          const phase = phaseSequence(plan, entry.phases, id).at(-1)!;
          const tests = phase.tests ?? (plan.phases.length === 1 ? plan.review.tests : undefined);
          return { id, title, summary: phase.summary, approach: phase.approach,
            changes: phase.changes.map(({ id, reason }) => ({ id, reason })), tests };
        });
        return { review: plan.review, phases, pullReviews, pullReviewError, planVersion: entry.planVersion };
      } catch (error) {
        return { error: (error as Error).message, pullReviews, pullReviewError };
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
      let review = file.reviews.find(candidate => pullKey(candidate) === pullKey(ref));
      if (!review) return;
      if (review.status === "pass" && file.schemaVersion === 3) {
        const issues = file.issues.filter(issue => issue.pulls.some(pull => pullKey(pull) === pullKey(ref)));
        const pending = await pendingIssues(entry, issues);
        const { entry: latest } = await currentTask(key, id);
        if (latest.reviewDigest !== entry.reviewDigest || latest.completionVersion !== entry.completionVersion) return;
        if (pending) {
          review = { ...review, status: "hold", reason: "연결된 PR 쟁점의 합의나 최신 검증 근거를 확인하지 못했습니다.",
            nextAction: "상위 작업의 PR 검토 탭에서 연결된 쟁점을 확인해 주세요." };
        }
      }
      const prepared = taskPreparation(entry, folder, id, reviewPhase(entry, ref));
      return { review, prepared, planVersion: file.planVersion };
    },
    async reviewChat(target, selection) {
      if (target.phaseId !== undefined || selection.taskId !== target.id || selection.taskKey !== target.key) {
        throw new Error("강조한 PR은 같은 상위 작업 대화에서 확인해 주세요.");
      }
      const { entry } = await currentTask(target.key, target.id);
      const file = entry.reviewFile;
      if (!file || typeof file === "string" || file.schemaVersion !== 3) {
        throw new Error("강조한 PR의 최신 검토 기록을 열고 다시 보내 주세요.");
      }
      const pull = pullKey(selection);
      const decisions = issueDecisions(entry);
      const reviewed: ReviewChatContext["reviewed"] = [];
      const decisionRefs: ReviewChatContext["decisions"] = [];
      for (const id of selection.issueIds) {
        const issue = file.issues.find(issue => issue.id === id);
        const ref = issue?.pulls.find(ref => pullKey(ref) === pull);
        if (!ref || ref.head !== (selection.issueHeads?.find(item => item.id === id)?.head ?? selection.head)) {
          throw new Error("강조한 PR과 당시 쟁점 기준을 검토 기록에서 찾을 수 없습니다. PR 탭을 다시 열어 주세요.");
        }
        reviewed.push({ ...ref, issueId: id });
        const decision = decisions.get(id);
        if (decision) decisionRefs.push({ id, phaseId: decision.phaseId, file: decision.file, changeId: decision.changeId });
      }
      const remote = await currentPull(root, selection).catch(() => undefined);
      const { entry: latest } = await currentTask(target.key, target.id);
      if (latest.reviewDigest !== entry.reviewDigest || latest.completionVersion !== entry.completionVersion) {
        throw new Error("작업 계획이나 PR 검토 기록이 바뀌었습니다. PR 탭을 다시 열어 주세요.");
      }
      const current = remote && { head: remote.head, base: remote.base, baseRef: remote.baseRef, merge: remote.merge };
      return { reviewed, current, issueIds: selection.issueIds, decisions: decisionRefs };
    },
    async issueSource(key, id, selection) {
      const { entry } = await currentTask(key, id);
      const file = entry.reviewFile;
      if (!file || typeof file === "string" || file.schemaVersion !== 3) return;
      const issue = file.issues.find(issue => issue.id === selection.issueId);
      const ref = pullKey(selection);
      const evidence = issue?.evidence.find(item => item.kind === "source" && pullKey(item) === ref &&
        item.path === selection.path && item.line === selection.line);
      if (!evidence || evidence.kind !== "source" || !issue?.pulls.some(pull => pullKey(pull) === ref && pull.head === selection.head)) return;
      return { head: selection.head, source: { path: evidence.path, line: evidence.line } };
    },
    async completionReview(key, id, merged) {
      const { entry } = await currentTask(key, id);
      const file = entry.reviewFile;
      if (!file) return { digest: null };
      if (typeof file === "string") return { digest: entry.reviewDigest ?? null, state: entry.reviewState,
        error: "PR 검토 기록을 확인할 수 없습니다. 작업을 보존했습니다. worldmap-pr-review.json을 확인해 주세요." };
      if (file.schemaVersion !== 3) return { digest: entry.reviewDigest! };
      const pending = await pendingIssues(entry, file.issues, merged);
      const { entry: latest } = await currentTask(key, id);
      if (latest.reviewDigest !== entry.reviewDigest || latest.completionVersion !== entry.completionVersion) {
        throw new Error("확인하는 동안 검토 기록이나 계획이 바뀌었습니다. 최신 기록을 확인해 주세요.");
      }
      return { digest: entry.reviewDigest!, state: entry.reviewState, error: pending
        ? "미해결 PR 쟁점이 있어 작업을 보존했습니다. 상위 작업의 PR 검토 탭에서 합의와 최신 검증 근거를 확인해 주세요."
        : undefined };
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
      const pullSlots = changePullSlots(changes);
      const requiredPulls = [...pullSlots.values()].map(planSource).sort();
      const relinkVersion = createHash("sha256").update(planSource([prepared.planVersion, requiredPulls])).digest("hex");
      const planPhases = entry.plan!.phases.filter(phase => phaseId === undefined || phase.id === phaseId);
      const completionVersion = scoped ? createHash("sha256").update(planSource([prepared.planVersion, linked])).digest("hex")
        : entry.completionVersion!;
      const approvalVersion = scoped ? phaseApprovalDigest(prepared.planVersion, pullSlots) : completionVersion;
      return { ...prepared, phaseId, relinkVersion, reviewState: entry.reviewState, completionVersion, approvalVersion,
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
