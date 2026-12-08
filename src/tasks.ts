import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { watch } from "chokidar";
import { commonPlanName, composePreview, isPhaseFile, parsePhasePlan, parseTaskPlan, phaseOrder } from "./plan.js";
import type { FlowBases } from "./graph.js";
import type { PhasePlan, PlanPreview, TaskItem, TaskList, TaskPlan, TaskPreview } from "./plan.js";
import { isProtected, readSource } from "./sources.js";

interface TaskEntry {
  completionVersion?: string;
  item: TaskItem;
  plan?: TaskPlan;
  phases: Map<string, PhasePlan | string>;
  planVersion?: string;
  legacyPlanVersion?: string;
}

export interface PreparationPlan {
  key: string;
  id: string;
  folder: string;
  planVersion: string;
  legacyPlanVersion?: string;
  targets: { id: string; repositoryId: string; path: string; baseCommit: string }[];
}

export interface CompletionPlan extends PreparationPlan {
  completionVersion: string;
  summary: TaskItem["summary"];
  references: { repository: string; number: number }[];
  files: string[];
}

export interface TaskChatTarget {
  key: string;
  id: string;
  folder: string;
  canCompareCurrent: boolean;
  hasReview?: boolean;
  planVersion?: string;
}

export interface TaskCatalog {
  readonly root: string;
  list(): TaskList;
  preview(task: string, phase: string, listRevision: number): TaskPreview;
  preparation(key: string, id: string): Promise<PreparationPlan>;
  completion(key: string, id: string): Promise<CompletionPlan>;
  chatTarget(key: string, id: string): TaskChatTarget | undefined;
  canCompareCurrent(task: string): boolean;
  currentFlowStart(task: string, phase?: string): PlanPreview["currentFlowStart"];
  workspace(task: string, workspace: string): (FlowBases & { folder: string; path: string; repositoryId: string }) | undefined;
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

function legacyChangesExistingBehavior(plan: TaskPlan & { review?: never }, phases: TaskEntry["phases"]): boolean {
  const initialSteps = new Map(plan.initial.steps.map(step => [step.id, step]));
  const initialLinks = new Map(plan.initial.links.map(link => [link.id, link]));
  const candidates = new Set<string>();
  for (const phase of phases.values()) {
    if (typeof phase !== "string" && phase.changes.some(({ effects }) => effects.some(({ entity, id, operation }) =>
      entity === "step" ? operation === "remove" && initialSteps.has(id) : operation !== "add" && initialLinks.has(id)))) {
      candidates.add(phase.id);
    }
  }
  return candidates.size > 0 && plan.phases.some(({ id }) => {
    try {
      const sequence = phaseSequence(plan, phases, id);
      if (!sequence.some(phase => candidates.has(phase.id))) return false;
      const preview = composePreview(plan, sequence);
      const targets = new Map([plan.initial, ...sequence].flatMap(({ targets }) => targets.map(target => [target.id, target.kind] as const)));
      const existingStep = (id: string) => {
        const step = initialSteps.get(id);
        return step && (!step.target || targets.get(step.target) === "existing");
      };
      const existingLink = (id: string) => {
        const link = initialLinks.get(id);
        return link && existingStep(link.from) && existingStep(link.to);
      };
      return preview.links.some(link => link.change === "modify" && existingLink(link.id)) ||
        preview.removed.some(({ entity, id }) => entity === "step" ? existingStep(id) : existingLink(id));
    } catch {
      return false;
    }
  });
}

async function readTask(root: string, key: string, before?: TaskEntry): Promise<TaskEntry | undefined> {
  const fallback = before?.item ?? { key, title: key, phases: [] };
  const folder = join(root, key);
  const digest = createHash("sha256");
  const legacyDigest = createHash("sha256");
  let plan: TaskPlan;
  try {
    const { dev, ino } = await lstat(folder);
    const identity = JSON.stringify([folder, dev, ino]);
    digest.update(identity);
    legacyDigest.update(identity);
    plan = parseTaskPlan(await readJson(root, join(folder, commonPlanName), source => {
      const record = JSON.stringify([commonPlanName, source]);
      digest.update(record);
      legacyDigest.update(record);
    }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    return { item: { ...fallback, canCompareCurrent: false, error: `${commonPlanName}의 ${(error as Error).message}` }, phases: new Map() };
  }
  const phases = new Map<string, PhasePlan | string>();
  for (const { id, file } of plan.phases) {
    try {
      const value = await readJson(root, join(folder, file), source => {
        legacyDigest.update(JSON.stringify([file, source]));
      });
      phases.set(id, parsePhasePlan(value, id, plan.review ? "review" : "flow"));
      const phase = value as { changes: Record<string, unknown>[] };
      const implementation = { ...phase, changes: phase.changes.map(({ pullRequests, ...change }) => change) };
      digest.update(JSON.stringify([file, implementation], (_key, value) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) return value;
        return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
      }));
    } catch (error) {
      phases.set(id, (error as NodeJS.ErrnoException).code === "ENOENT"
        ? `${file}을 찾을 수 없습니다. 파일을 복원하거나 공통 계획의 참조를 수정해 주세요.`
        : `${file}의 ${(error as Error).message}`);
    }
  }
  const completionVersion = legacyDigest.copy().digest("hex");
  const hasImplementation = Boolean(plan.implementation?.length);
  const details = [...phases.values()].filter((phase): phase is PhasePlan => typeof phase !== "string");
  const targets = [...(plan.initial?.targets ?? []), ...details.flatMap(phase => phase.targets)];
  const preferred = new Set(details.map(phase => phase.currentFlowTarget));
  const locations = new Map<string, { name: string; file: string }>();
  const addLocation = ({ name, file }: { name: string; file: string }) => {
    if (locations.size < 3) locations.set(JSON.stringify([name, file]), { name, file });
  };
  for (const target of targets) if (preferred.has(target.id)) addLocation(target);
  for (const target of targets) addLocation(target);
  const changes = plan.review ? [plan.review.change] : [...new Set(details.map(phase => phase.summary))].slice(0, 3);
  return { plan, phases, completionVersion, planVersion: hasImplementation ? digest.digest("hex") : undefined,
    legacyPlanVersion: hasImplementation ? legacyDigest.digest("hex") : undefined, item: {
    key, id: plan.id, title: plan.title, phases: plan.phases.map(({ id, title }) => ({ id, title })),
    repositoryIds: Array.from(new Set(plan.workspaces.map(({ repositoryId }) => repositoryId))),
    hasImplementation,
    ...(plan.review && { hasReview: true }),
    summary: { changes, locations: [...locations.values()] },
    canCompareCurrent: !plan.review && (plan.changesExistingBehavior ?? legacyChangesExistingBehavior(plan, phases)),
  } };
}

export async function openTaskCatalog(project: string, config: string, argv: string[], changed: () => void): Promise<TaskCatalog> {
  return openTaskCatalogAt(await taskFolder(project, config, argv), changed);
}

export async function openTaskCatalogAt(root: string, changed: () => void): Promise<TaskCatalog> {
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
          entry.item.canCompareCurrent = duplicate.item.canCompareCurrent = false;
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
  }

  const watcher = watch(root, {
    depth: 1, ignoreInitial: true, followSymlinks: false,
    ignored(path: string) {
      const scoped = relative(root, path);
      if (!scoped) return false;
      const parts = scoped.split(sep);
      if (parts[0] === ".." || isProtected(root, path) || parts.length > 2) return true;
      return parts.length === 2 && parts[1] !== commonPlanName && !isPhaseFile(parts[1]);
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
    await watcher.close();
    throw error;
  }

  async function preparation(key: string, id: string) {
    if (error || entries.get(key)?.plan?.id !== id || entries.get(key)?.item.error) {
      throw new Error("진행 중 작업과 계획을 다시 열어 주세요.");
    }
    const folder = join(root, key);
    if (await realpath(folder) !== folder) throw new Error("작업 폴더의 실제 경로를 확인해 주세요.");
    const entry = await readTask(root, key);
    if (entry?.plan?.id !== id || !entry.planVersion || !entry.plan.implementation?.length) {
      throw new Error("공통 계획에 수정 대상과 기준 커밋을 지정한 뒤 다시 시도해 주세요.");
    }
    const { plan } = entry;
    for (const phase of plan.phases) {
      const sequence = phaseSequence(plan, entry.phases, phase.id);
      if (!plan.review) composePreview(plan, sequence);
    }
    return { entry, prepared: { key, id, folder, planVersion: entry.planVersion, legacyPlanVersion: entry.legacyPlanVersion,
      targets: plan.implementation!.map(target => ({
        ...plan.workspaces.find(space => space.id === target.workspace)!, baseCommit: target.baseCommit,
      })) } };
  }

  return {
    root,
    list: () => ({ tasks: Array.from(entries.values(), ({ item }) => item), revision: publishedRevision, error }),
    chatTarget(key, id) {
      const entry = entries.get(key);
      if (!error && entry?.plan?.id === id && !entry.item.error) {
        return { key, id, folder: join(root, key), canCompareCurrent: entry.item.canCompareCurrent,
          hasReview: entry.item.hasReview, planVersion: entry.planVersion };
      }
    },
    canCompareCurrent(task) {
      return !error && Array.from(entries.values()).some(({ item, plan }) =>
        plan?.id === task && !item.error && item.canCompareCurrent === true);
    },
    currentFlowStart(task, phase) {
      if (error) return;
      for (const entry of entries.values()) {
        if (entry.plan?.id !== task || entry.plan.review || entry.item.error || !entry.item.canCompareCurrent) continue;
        const selected = phase ?? entry.plan.phases[0].id;
        const plan = entry.phases.get(selected);
        if (!plan || typeof plan === "string" || !plan.currentFlowTarget) return;
        try { return composePreview(entry.plan, phaseSequence(entry.plan, entry.phases, selected)).currentFlowStart; }
        catch { return; }
      }
    },
    workspace(task, workspace) {
      if (error) return;
      for (const [key, entry] of entries) {
        if (entry.item.error || entry.plan?.id !== task || !entry.item.canCompareCurrent) continue;
        const location = entry.plan.workspaces.find(({ id }) => id === workspace);
        if (location) return { ...location, folder: join(root, key) };
      }
    },
    preview(key, id, listRevision) {
      if (listRevision !== publishedRevision) return { preview: null, stale: true };
      const entry = entries.get(key);
      if (!entry) return { preview: null, error: "해당 작업을 찾을 수 없습니다." };
      if (entry.item.error || !entry.plan) return { preview: null, error: entry.item.error };
      if (entry.plan.review) {
        if (error) return { preview: null, error };
        try {
          for (const phase of entry.plan.phases) phaseSequence(entry.plan, entry.phases, phase.id);
        } catch (error) {
          return { preview: null, error: (error as Error).message };
        }
        return { preview: null, review: entry.plan.review, planVersion: entry.planVersion };
      }
      try {
        const phases = phaseSequence(entry.plan, entry.phases, id);
        return { preview: composePreview(entry.plan, phases), planVersion: entry.planVersion, error };
      } catch (error) {
        return { preview: null, error: (error as Error).message };
      }
    },
    async preparation(key, id) {
      return (await preparation(key, id)).prepared;
    },
    async completion(key, id) {
      const { entry, prepared } = await preparation(key, id);
      const phases = [...entry.phases.values()].filter((phase): phase is PhasePlan => typeof phase !== "string");
      const changes = phases.flatMap(phase => phase.changes);
      if (!changes.length || changes.some(change => !change.pullRequests?.length)) {
        throw new Error("완료할 세부 계획의 변경에 필요한 PR을 모두 연결해 주세요.");
      }
      const references = [...new Map(changes.flatMap(change => change.pullRequests!).map(({ repository, number }) =>
        [repository.toLowerCase() + "/" + number, { repository: repository.toLowerCase(), number }] as const)).values()];
      return { ...prepared, completionVersion: entry.completionVersion!, references, summary: entry.item.summary,
        files: entry.plan!.phases.map(({ file }) => file) };
    },
    async close() {
      closed = true;
      clearTimeout(timer);
      await watcher.close();
      await reading;
    },
  };
}
