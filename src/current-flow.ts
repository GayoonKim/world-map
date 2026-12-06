import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { once } from "node:events";
import { basename, dirname, join } from "node:path";
import { watch } from "chokidar";
import type { CurrentFlowView, FlowDiagram, FlowLocation, ProjectFlowLocation } from "./graph.js";
import { flowBasisForFile, relativePath } from "./plan.js";
import { isSwiftSource, isTypeScriptSource, readSource } from "./sources.js";
import type { TaskCatalog } from "./tasks.js";

type Scope = { repository: string; basis: string; state: "waiting" | "ready" | "unavailable"; publication?: string };
export type PublishedFlowSource = { basis?: string; publication?: string; waiting: boolean };

const updateBasis = "계획을 검토한 기준의 현재 구현을 확인할 수 없습니다. 작업 대화에서 기준 코드와 계획 갱신을 요청해 주세요.";

function parseLocation(value: Record<string, unknown>): FlowLocation {
  for (const field of ["task", "workspace", "file", "declaration"] as const) {
    if (typeof value?.[field] !== "string" || !value[field].trim() || /[\u0000-\u001f]/.test(value[field])) {
      throw new Error("조회 위치의 항목을 확인해 주세요.");
    }
  }
  return { task: String(value.task), workspace: String(value.workspace), file: relativePath(value.file, "file"),
    declaration: String(value.declaration) };
}

const recentLimit = 16;
const recentByteLimit = 8 * 1024 * 1024;
const reconnectGrace = 60_000;
const requestFolder = "flow-requests";

export function taskFlowRequestPath(project: string, task: string): string {
  return join(project, ".worldmap", requestFolder, taskFlowRequestName(task));
}

function taskFlowRequestName(task: string): string {
  return `${createHash("sha256").update(task).digest("hex")}.json`;
}

type Selection = { task: string; phase?: string; compare?: boolean };
type Started = { location: FlowLocation; request: string; time: number; dedicated: boolean };
type Entry = {
  key: string;
  location: FlowLocation;
  viewers: Set<Screen>;
  scope?: Scope;
  controller?: AbortController;
  dirty: boolean;
  diagram?: FlowDiagram;
  error?: string;
  unavailable?: boolean;
};
type Screen = {
  revision: number;
  selection?: Selection;
  comparing: Set<string>;
  visited: Set<string>;
  entry?: Entry;
  connection?: object;
  expiry?: ReturnType<typeof setTimeout>;
};

export async function openCurrentFlow(
  config: string,
  catalog: TaskCatalog,
  repositorySource: (id: string, file: string) => PublishedFlowSource | undefined,
  analyze: (repository: string, publication: string, target: Pick<ProjectFlowLocation, "file" | "declaration">,
    signal: AbortSignal) => Promise<FlowDiagram | undefined>,
  changed: () => void,
) {
  const legacyFile = join(config, "flow-location.json");
  const directory = join(config, requestFolder);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (await realpath(directory) !== directory) throw new Error("작업 흐름 요청 폴더의 경로를 확인해 주세요.");
  const entries = new Map<string, Entry>();
  const screens = new Map<string, Screen>();
  const starts = new Map<string, Started>();
  const recent = new Map<string, { entry: Entry; bytes: number }>();
  const reads = new Map<string, object>();
  const inputErrors = new Map<string, string>();
  const closing = new Set<Promise<void>>();
  let recentBytes = 0;
  let lastRequest: Started | undefined;
  let inputWatchError: string | undefined;
  let closed = false;
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

  function scopeOf(location: FlowLocation): Scope | undefined {
    const workspace = catalog.workspace(location.task, location.workspace);
    const basis = flowBasisForFile(workspace, location.file);
    if (!workspace || !basis) return;
    const source = repositorySource(workspace.repositoryId, location.file);
    return {
      repository: workspace.repositoryId, basis, publication: source?.publication,
      state: source?.waiting ? "waiting" : source?.basis === basis ? "ready" : "unavailable",
    };
  }

  function cancel(entry: Entry): void {
    entry.controller?.abort();
    entry.controller = undefined;
  }

  function removeIfUnused(entry: Entry): void {
    if (entry.viewers.size) return;
    cancel(entry);
    if (recent.get(entry.location.task)?.entry === entry) return;
    entries.delete(entry.key);
  }

  function dropRecent(task: string): void {
    const item = recent.get(task);
    if (!item) return;
    recent.delete(task);
    recentBytes -= item.bytes;
    removeIfUnused(item.entry);
  }

  function touch(entry: Entry): void {
    const task = entry.location.task;
    const item = recent.get(task);
    if (item?.entry !== entry) return;
    recent.delete(task);
    recent.set(task, item);
  }

  function cache(entry: Entry, diagram: FlowDiagram): void {
    const task = entry.location.task;
    dropRecent(task);
    const bytes = Buffer.byteLength(JSON.stringify(diagram));
    if (bytes > recentByteLimit) return;
    recent.set(task, { entry, bytes });
    recentBytes += bytes;
    while (recent.size > recentLimit || recentBytes > recentByteLimit) dropRecent(recent.keys().next().value!);
  }

  function resetScope(entry: Entry, scope: Scope | undefined): void {
    if (same(entry.scope, scope)) return;
    const previous = entry.scope;
    cancel(entry);
    entry.scope = scope;
    entry.dirty = !entry.diagram || previous?.basis !== scope?.basis || previous?.repository !== scope?.repository;
    entry.unavailable = !scope || scope.state === "unavailable";
    entry.error = entry.unavailable ? updateBasis : undefined;
    if (entry.unavailable || previous?.basis !== scope?.basis || previous?.repository !== scope?.repository || scope?.state !== "ready") {
      entry.diagram = undefined;
      if (recent.get(entry.location.task)?.entry === entry) dropRecent(entry.location.task);
    }
  }

  function schedule(entry: Entry): void {
    const scope = entry.scope;
    if (closed || !entry.viewers.size || !entry.dirty || entry.controller) return;
    if (!scope || scope.state === "unavailable") {
      entry.unavailable = true;
      const { file } = entry.location;
      entry.error = isSwiftSource(file) || isTypeScriptSource(file) ? updateBasis
        : "현재 구현의 비교는 등록된 Swift와 TypeScript 소스를 지원합니다.";
      return;
    }
    const publication = scope.publication;
    if (scope.state !== "ready" || !publication) return;
    const controller = new AbortController();
    const signal = controller.signal;
    entry.controller = controller;
    entry.error = undefined;
    entry.unavailable = false;
    const { file, declaration } = entry.location;
    const finished = (async () => {
      try {
        const result = await analyze(scope.repository, publication, { file, declaration }, signal);
        if (signal.aborted) return;
        if (result) {
          entry.diagram = result;
          cache(entry, result);
        } else {
          entry.diagram = undefined;
          entry.unavailable = true;
          entry.error = updateBasis;
          if (recent.get(entry.location.task)?.entry === entry) dropRecent(entry.location.task);
        }
        entry.dirty = false;
      } catch {
        if (!signal.aborted) {
          entry.dirty = false;
          entry.error = "현재 구현을 조회하지 못했습니다. 현재 구현 보기를 다시 선택해 주세요.";
        }
      } finally {
        if (entry.controller === controller) {
          entry.controller = undefined;
          changed();
        }
      }
    })();
    closing.add(finished);
    void finished.finally(() => closing.delete(finished));
  }

  function reconcile(screen: Screen): void {
    const selected = screen.selection;
    const comparable = selected && catalog.canCompareCurrent(selected.task);
    const started = comparable ? starts.get(selected.task) : undefined;
    const planned = comparable ? catalog.currentFlowStart(selected.task, selected.phase) : undefined;
    const comparing = comparable && screen.comparing.has(selected.task);
    const target = (comparing && started?.location) || ((comparing || planned?.previewSource) && planned);
    const location = selected && target && { task: selected.task, workspace: target.workspace,
      file: target.file, declaration: target.declaration };
    const key = location && JSON.stringify(location);
    const previous = screen.entry;
    if (previous && previous.key !== key) {
      previous.viewers.delete(screen);
      screen.entry = undefined;
      removeIfUnused(previous);
    }
    if (!location || !key) return;
    let entry = entries.get(key);
    if (!entry) {
      entry = { key, location, viewers: new Set(), dirty: true };
      entries.set(key, entry);
    }
    const entered = screen.entry !== entry;
    screen.entry = entry;
    entry.viewers.add(screen);
    resetScope(entry, scopeOf(location));
    if (entered) touch(entry);
    schedule(entry);
  }

  function display(entry: Entry | undefined, started: Started | undefined, compare: boolean, task?: string): CurrentFlowView {
    const inputError = inputErrors.get(task ? join(directory, taskFlowRequestName(task)) : legacyFile);
    const source = entry?.diagram && entry.scope?.publication
      ? { repository: entry.scope.repository, publication: entry.scope.publication } : undefined;
    return { location: entry?.location ?? started?.location ?? null, request: started?.request,
      diagram: entry?.diagram, basis: entry?.scope?.basis, source,
      pending: Boolean(entry?.controller || entry?.scope?.state === "waiting"),
      unavailable: entry?.unavailable, error: entry?.error ?? inputError ?? inputWatchError, compare };

  }

  async function intake(path: string, explicit: boolean): Promise<void> {
    if (closed) return;
    const revision = {};
    reads.set(path, revision);
    try {
      const info = await lstat(path);
      const raw = JSON.parse(await readSource(config, path)) as Record<string, unknown>;
      const after = await lstat(path);
      if (info.ino !== after.ino || info.mtimeMs !== after.mtimeMs || info.size !== after.size) return;
      if (closed || reads.get(path) !== revision) return;
      const location = parseLocation(raw);
      if (path !== legacyFile && basename(path) !== taskFlowRequestName(location.task)) return;
      if (!catalog.list().tasks.some(task => task.id === location.task)) return;
      const recovered = inputErrors.delete(path);
      const request = typeof raw.request === "string" && /^[0-9a-f-]{36}$/i.test(raw.request) ? raw.request : randomUUID();
      const previous = starts.get(location.task);
      const started = { location, request, time: after.mtimeMs, dedicated: path !== legacyFile };
      if (previous && (previous.request === request || previous.time > started.time ||
          (previous.time === started.time && previous.dedicated && !started.dedicated))) {
        if (recovered) changed();
        return;
      }
      starts.set(location.task, started);
      if (!lastRequest || lastRequest.time <= started.time) lastRequest = started;
      const old = entries.get(JSON.stringify(location));
      if (old) {
        cancel(old);
        old.dirty = true;
      }
      for (const screen of screens.values()) {
        if (explicit && screen.visited.has(location.task) && catalog.canCompareCurrent(location.task)) {
          screen.comparing.add(location.task);
        }
        if (screen.selection?.task !== location.task) continue;
        reconcile(screen);
      }
      changed();
    } catch (error) {
      if (!closed && reads.get(path) === revision && (error as NodeJS.ErrnoException).code !== "ENOENT") {
        inputErrors.set(path, "현재 흐름 조회 파일의 JSON과 경로를 확인한 뒤 다시 저장해 주세요.");
        changed();
      }
    } finally {
      if (reads.get(path) === revision) reads.delete(path);
    }
  }

  const locator = watch(config, {
    depth: 1, followSymlinks: false,
    ignored: path => path !== config && path !== legacyFile && path !== directory &&
      !(dirname(path) === directory && /^[0-9a-f]{64}\.json$/.test(basename(path))),
  });
  let ready = false;
  const intakePending = new Set<Promise<void>>();
  const read = (path: string) => {
    const pending = intake(path, ready);
    intakePending.add(pending);
    void pending.finally(() => intakePending.delete(pending));
  };
  locator.on("add", read).on("change", read);
  locator.on("error", () => {
    inputWatchError = "현재 흐름 조회 파일의 변경을 감시할 수 없습니다. 경로와 권한을 확인한 뒤 World Map을 다시 실행해 주세요.";
    changed();
  });
  try {
    await once(locator, "ready");
    await Promise.all(intakePending);
    ready = true;
  } catch (error) {
    closed = true;
    await locator.close();
    throw error;
  }

  return {
    connect(id: string): () => void {
      const connection = {};
      const screen: Screen = screens.get(id) ?? { revision: -1, comparing: new Set(), visited: new Set(), connection };
      clearTimeout(screen.expiry);
      screen.connection = connection;
      screens.set(id, screen);
      return () => {
        if (screen.connection !== connection) return;
        screen.connection = undefined;
        screen.selection = undefined;
        reconcile(screen);
        if (!closed) screen.expiry = setTimeout(() => screens.delete(id), reconnectGrace);
      };
    },
    select(id: string, revision: number, selection?: Selection): void {
      const screen = screens.get(id);
      if (!screen?.connection || revision <= screen.revision) return;
      screen.revision = revision;
      screen.selection = selection;
      if (selection) screen.visited.add(selection.task);
      if (selection?.compare === true) {
        screen.comparing.add(selection.task);
        if (screen.entry?.error && !screen.entry.unavailable) screen.entry.dirty = true;
      }
      if (selection?.compare === false) screen.comparing.delete(selection.task);
      reconcile(screen);
    },
    view(id?: string): CurrentFlowView {
      if (!id) {
        const started = lastRequest;
        const allowed = started && catalog.canCompareCurrent(started.location.task) ? started : undefined;
        return display(allowed && entries.get(JSON.stringify(allowed.location)), allowed, false);
      }
      const screen = screens.get(id);
      const selected = screen?.selection;
      const compare = Boolean(selected && catalog.canCompareCurrent(selected.task) && screen?.comparing.has(selected.task));
      return display(screen?.entry, undefined, compare, selected?.task);
    },
    catalogChanged(): void {
      if (closed) return;
      const tasks = new Set(catalog.list().tasks.map(task => task.id));
      for (const task of starts.keys()) if (!tasks.has(task)) starts.delete(task);
      for (const screen of screens.values()) {
        for (const task of screen.comparing) if (!tasks.has(task)) screen.comparing.delete(task);
        for (const task of screen.visited) if (!tasks.has(task)) screen.visited.delete(task);
        reconcile(screen);
      }
      for (const entry of entries.values()) {
        if (!entry.viewers.size) resetScope(entry, scopeOf(entry.location));
      }
      changed();
    },
    repositoryChanged(repository: string): void {
      if (closed) return;
      let affected = false;
      for (const entry of entries.values()) {
        if (catalog.workspace(entry.location.task, entry.location.workspace)?.repositoryId !== repository) continue;
        const before = entry.scope;
        resetScope(entry, scopeOf(entry.location));
        if (before !== entry.scope) {
          affected = true;
          schedule(entry);
        }
      }
      if (affected) changed();
    },
    async close(): Promise<void> {
      closed = true;
      for (const screen of screens.values()) clearTimeout(screen.expiry);
      for (const entry of entries.values()) cancel(entry);
      await locator.close();
      await Promise.allSettled([...closing, ...intakePending]);
    },
  };
}
