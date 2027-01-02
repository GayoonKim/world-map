import { execFile, fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, watch as watchDirectory, type FSWatcher as DirectoryWatcher } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { watch } from "chokidar";
import { json, readJsonInput, RequestError } from "./local-http.js";
import { readCodeSearch, readGraph } from "./database.js";
import { ConnectionRegistry, manualReferences, type ConnectionSource } from "./connections.js";
import { readPublishedNode } from "./published-source.js";
import { trackedFileId, type AnalysisRequest, type AnalysisResult, type EvidenceResult, type GroupView, type HttpConnection, type HttpFact,
  type PublishedSource, type RepositorySearch, type RepositoryState } from "./graph.js";
import { matchHttp } from "./group.js";
import { searchTerms } from "./search.js";
import { isAnalyzedSource, isSourceRule, readScopedSource, sourceWatchScope, verifyAnalysisRules } from "./sources.js";
import { currentPull, matchesPull } from "./pr-review.js";
import { createTaskPlan, openTaskCatalog } from "./tasks.js";
import type { TaskCatalog } from "./tasks.js";
import { workspacePreparation } from "./workspace-preparation.js";
import { remoteCompletion } from "./remote-completion.js";
import { registeredRepositories, verifyWorktree } from "./registered-repositories.js";
import { FinishBusy, finishKey, readFinish, withFinishLock } from "./finish-record.js";
import { observeFinishPr } from "./finish-pr-observer.js";
import { createMcp } from "./mcp-server.js";
import { closeLocalTask, readLocalClosure } from "./local-task-closure.js";
import { prepareMcpRepository, remoteRepositoryUrl } from "./mcp-repository.js";
import { cleanBranch, git, githubRepository, includesCommit, syncRemote, validBranch, validRepository, verifyPreparationRemote, type RemoteBranch } from "./remote-sync.js";

const project = await realpath(process.cwd());
const registerCurrentRepository = process.argv.slice(2).includes("--register-current-repository");
const startedByMcp = process.argv.slice(2).includes("--mcp-start");
const projectId = createHash("sha256").update(project).digest("hex");
const runId = randomUUID();
const config = join(project, ".worldmap");
await mkdir(config, { recursive: true, mode: 0o700 });
if (await realpath(config) !== config) throw new Error("World Map 설정 폴더의 실제 경로를 확인해 주세요.");
await writeFile(join(config, ".gitignore"), "*\n", { flag: "wx", mode: 0o600 }).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== "EEXIST") throw error;
});
const registrationPath = join(config, "repository.json");
const portPath = join(config, "browser-port");
const work = await mkdtemp(join(config, "run-"));
const execGit = promisify(execFile);
const gitOptions = {
  env: {
    PATH: process.env.PATH,
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  },
  timeout: 3_000,
};
const shutdown = new AbortController();
const staticFiles = new Map([
  ["/", [new URL("../web/index.html", import.meta.url), "text/html; charset=utf-8"]],
  ["/style.css", [new URL("../web/style.css", import.meta.url), "text/css; charset=utf-8"]],
  ["/browser.js", [new URL("./browser.js", import.meta.url), "text/javascript; charset=utf-8"]],
  ["/graph.js", [new URL("./graph.js", import.meta.url), "text/javascript; charset=utf-8"]],
  ["/file-tree-browser.js", [new URL("./file-tree-browser.js", import.meta.url), "text/javascript; charset=utf-8"]],
  ["/map-spacing.js", [new URL("./map-spacing.js", import.meta.url), "text/javascript; charset=utf-8"]],
  ["/map-overview.js", [new URL("./map-overview.js", import.meta.url), "text/javascript; charset=utf-8"]],
  ["/world-map-browser.js", [new URL("./world-map-browser.js", import.meta.url), "text/javascript; charset=utf-8"]],
  ["/source-window-browser.js", [new URL("./source-window-browser.js", import.meta.url), "text/javascript; charset=utf-8"]],
  ["/source-prism.js", [new URL("./source-prism.js", import.meta.url), "text/javascript; charset=utf-8"]],
  ["/task-browser.js", [new URL("./task-browser.js", import.meta.url), "text/javascript; charset=utf-8"]],
  ["/mcp-browser.js", [new URL("./mcp-browser.js", import.meta.url), "text/javascript; charset=utf-8"]],
  ["/mcp-contract.js", [new URL("./mcp-contract.js", import.meta.url), "text/javascript; charset=utf-8"]],
  ["/task-mcp-browser.js", [new URL("./task-mcp-browser.js", import.meta.url), "text/javascript; charset=utf-8"]],
  ["/flow-input.js", [new URL("./flow-input.js", import.meta.url), "text/javascript; charset=utf-8"]],
  ["/flow-graph.js", [new URL("./flow-graph.js", import.meta.url), "text/javascript; charset=utf-8"]],
] as const);

interface PublishedDatabase {
  evidence?: EvidenceResult[];
  commit?: string;
  ruleRevision: number;
  publication: string;
  path: string;
  http: HttpFact[];
  requests: Promise<unknown>;
}

interface ChangeBatch {
  paths: Set<string>;
  first: number;
  last: number;
}

interface Entry {
  remote?: RemoteBranch;
  syncing?: Promise<{ tip: string; publication: string }>;
  updatingRemote?: boolean;
  state: RepositoryState;
  watcher?: { ready: boolean; ruleRevision: number; changedRules(): Iterable<string>; close(): Promise<void> };
  watcherClosing?: Promise<void>;
  watchAttempt?: Promise<string | undefined>;
  watchTimer?: ReturnType<typeof setTimeout>;
  watchGeneration: number;
  watchAttempts: number;
  rootIdentity?: { dev: number; ino: number };
  active?: Promise<void>;
  database?: PublishedDatabase;
  pending?: ChangeBatch;
  timer?: ReturnType<typeof setTimeout>;
  unapplied: Set<string>;
  ruleRevision: number;
  sourceRevision: number;
}

function repositoryEntry(state: RepositoryState): Entry {
  return { state, unapplied: new Set(), ruleRevision: 0, sourceRevision: 0, watchGeneration: 0, watchAttempts: 0 };
}

const repositories = new Map<string, Entry>();
let connections: HttpConnection[] = [];
const manual = new ConnectionRegistry(config, connectionSnapshot);
let registering = false;
let stopping = false;
const activeChildren = new Set<ReturnType<typeof fork>>();
const waitingAnalyses: (() => void)[] = [];
const analysisLimit = 2;
let activeAnalyses = 0;
const retiring = new Set<Promise<void>>();
let origin: string;

type Registration = Awaited<ReturnType<typeof registeredRepositories>>;

function loadRegistration(registration: Registration): void {
  for (const [id, item] of registration) {
    const entry = repositoryEntry({ id, path: item.path, mapExpandedPaths: item.mapExpandedPaths, status: "pending" });
    entry.remote = item.remote;
    repositories.set(id, entry);
  }
}

async function repositoryRoot(input: string): Promise<string> {
  const candidate = await realpath(resolve(project, input)).catch(() => undefined);
  if (!candidate || !(await lstat(candidate)).isDirectory()) {
    throw new RequestError(400, "로컬 Git 저장소 폴더의 경로와 접근 권한을 확인해 주세요.");
  }
  try {
    const { stdout } = await execGit("git", ["-C", candidate, "rev-parse", "--show-toplevel"], gitOptions);
    if (await realpath(stdout.trim()) !== candidate) throw new Error("저장소 최상위 경로가 아닙니다.");
  } catch {
    throw new RequestError(400, "Git 저장소의 최상위 폴더를 입력해 주세요.");
  }
  return candidate;
}

async function persist(repository: Entry, latest: Registration): Promise<void> {
  const temporary = join(config, `repository-${randomUUID()}.tmp`);
  try {
    latest.set(repository.state.id, { path: repository.state.path, remote: repository.remote,
      mapExpandedPaths: repository.state.mapExpandedPaths });
    const records = Array.from(latest, ([id, record]) => ({ id, ...record }));
    const registration = records.length === 1 ? records[0] : { repositories: records };
    await writeFile(temporary, JSON.stringify(registration) + "\n", { flag: "wx", mode: 0o600 });
    await rename(temporary, registrationPath);
  } finally {
    await rm(temporary, { force: true });
  }
}

let registration = Promise.resolve();

function updateRegistration<T>(update: (latest: Registration) => Promise<T>) {
  const result = registration.then(() => withFinishLock(config, finishKey("world-map:repository-registration"), async () =>
    update(await registeredRepositories(registrationPath))));
  registration = result.then(() => {}, () => {});
  return result.catch(error => {
    if (error instanceof FinishBusy) throw new RequestError(409, "같은 World Map 프로젝트에서 저장소를 등록하고 있습니다. 잠시 뒤 다시 시도해 주세요.");
    throw error;
  });
}

async function registerRepository(input: string, branch?: string) {
  const path = await repositoryRoot(input);
  return updateRegistration(latest => saveRegistration(path, latest, branch));
}

async function saveRegistration(path: string, latest: Registration, branch?: string): Promise<{ repository: Entry; existing: boolean }> {
  const saved = Array.from(latest).find(([, entry]) => entry.path === path);
  const id = saved?.[0] ?? randomUUID();
  const live = repositories.get(id);
  const mapExpandedPaths = saved?.[1].mapExpandedPaths;
  const repository = live ?? repositoryEntry({ id, path, mapExpandedPaths, status: "pending" });
  let remote = saved?.[1].remote;
  if (branch) {
    if (repository.syncing) throw new RequestError(409, "현재 저장소의 갱신이 끝난 뒤 기준 브랜치를 지정해 주세요.");
    const url = await git(path, "config", "--get", "remote.origin.url").catch(() => "");
    const name = githubRepository(url);
    if (!name) throw new RequestError(400, "지도용 폴더의 origin에 GitHub 저장소를 지정해 주세요.");
    remote = { repository: name, branch };
  }
  if (branch || !saved) await persist({ ...repository, state: { ...repository.state, mapExpandedPaths }, remote }, latest);
  repository.remote = remote;
  repositories.set(id, repository);
  if (saved && !live) begin(repository);
  if (remote && saved && (branch || !live)) void refreshRemote(repository).catch(error => setRemoteError(repository, error));
  return { repository, existing: Boolean(saved) };
}

function analyzeRegisteredRepositories(): void {
  for (const repository of repositories.values()) {
    begin(repository);
    if (repository.remote) void refreshRemote(repository).catch(error => setRemoteError(repository, error));
  }
}

async function ensureProjectMap(): Promise<void> {
  if (repositories.size) return;
  await updateRegistration(async latest => {
    if (repositories.size) return;
    if (latest.size) loadRegistration(latest);
    else await saveRegistration(project, latest);
    analyzeRegisteredRepositories();
  });
}

const listeners = new Set<ServerResponse>();
function emitEvent(event: string, data: unknown = {}): void {
  const message = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const listener of listeners) listener.write(message);
}

function emit(state: RepositoryState): void {
  emitEvent("repository", { id: state.id, status: state.status });

}

let tasks: TaskCatalog | undefined;
let tasksError: string | undefined;
const preparation = workspacePreparation(config, id => repositories.get(id)?.state.path, async (repository, ...args) => {
  const { stdout } = await execGit("git", ["-c", "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"),
    "-c", "submodule.recurse=false", "-C", repository, ...args], {
    ...gitOptions, timeout: 60_000, env: { ...gitOptions.env, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" },
  });
  return stdout.trim();
}, verifyWorktree, task => {
  emitEvent("task-preparation", { task });
  void tasks?.refreshPullReviews();
}, async (id, prepare, wait) => {
  for (;;) {
    try {
      return await withFinishLock(config, finishKey(id), async () => {
        if (await readLocalClosure(config, id)) throw new Error("이미 종료된 작업입니다.");
        const finishing = await readFinish(config, finishKey(id));
        if (finishing?.state === "removing" && wait) throw new FinishBusy();
        if (finishing && finishing.state !== "waiting") throw new Error("진행 중인 PR 마무리를 먼저 확인해 주세요.");
        await prepare();
      });
    } catch (error) {
      if (!wait || !(error instanceof FinishBusy) || stopping) throw error;
      await new Promise<void>(resolve => setTimeout(resolve, 200));
    }
  }
});
async function currentPublication(id: string, published: { tip: string; publication: string }) {
  const entry = repositories.get(id);
  return !!entry?.remote && entry.database?.publication === published.publication &&
      entry.database?.commit === published.tip && await cleanBranch(entry.state.path, entry.remote).catch(() => "") === published.tip;
}
const completion = remoteCompletion(config, () => tasks, {
  busy: async plan => (await preparation.view(plan)).status === "preparing",
  remote: id => repositories.get(id)?.remote,
  sync: refreshForCompletion,
  current: currentPublication,
  cleanup: preparation.inspectCleanup,
  alreadyRemoved: preparation.alreadyRemoved,
  remove: preparation.removePrepared,
  transferred: async id => !!await readFinish(config, finishKey(id)),
  exclusive: (id, run) => withFinishLock(config, finishKey(id), run, true).catch(error => {
    if (!(error instanceof FinishBusy)) throw error;
  }),
  register: (id, run) => withFinishLock(config, finishKey(id), run).catch(error => {
    if (error instanceof FinishBusy) throw new RequestError(409, error.message);
    throw error;
  }),
  changed: (key, id) => emitEvent("remote-completion", { key, id }),
});
let finishObserver: Awaited<ReturnType<typeof observeFinishPr>> | undefined;
let mcp: Awaited<ReturnType<typeof createMcp>> | undefined;


const quietMilliseconds = 300;
const maximumCollectionMilliseconds = 2_000;
const watchRetryDelays = [500, 1_000, 2_000, 4_000];
const firstWatchTimeout = 1_000;
const retryWatchTimeout = 2_000;
const rootUnavailable = "등록된 저장소 폴더가 원래 위치에 있는지 확인해 주세요.";
const watchUnavailable = "저장소 파일 감시에 오류가 발생했습니다. 경로와 접근 권한을 확인해 주세요.";

function schedule(repository: Entry): void {
  clearTimeout(repository.timer);
  if (repository.active || repository.syncing || stopping) return;
  const watch = repository.state.watch?.status;
  if (watch === "interrupted" || watch === "failed") return;
  const batch = repository.pending;
  if (!batch && watch === "recovering" && repository.state.status === "ready") {
    repository.timer = setTimeout(() => begin(repository), 0);
    return;
  }
  if (!batch) return;
  const deadline = Math.min(batch.last + quietMilliseconds, batch.first + maximumCollectionMilliseconds);
  repository.timer = setTimeout(() => {
    repository.pending = undefined;
    begin(repository, batch);
  }, Math.max(0, deadline - performance.now()));
}

function recordChange(repository: Entry, path: string): void {
  repository.sourceRevision++;
  const now = performance.now();
  const batch = repository.pending ?? { paths: new Set<string>(), first: now, last: now };
  batch.last = now;
  batch.paths.add(path);
  repository.pending = batch;
  schedule(repository);
}

function retire(database: PublishedDatabase): void {
  const removing = database.requests.then(() => rm(dirname(database.path), { recursive: true, force: true }))
    .catch((error) => console.error("이전 그래프 DB를 정리하지 못했습니다.", error));
  retiring.add(removing);
  void removing.then(() => retiring.delete(removing));
}

function closeWatcher(repository: Entry): Promise<void> | undefined {
  const watcher = repository.watcher;
  repository.watcher = undefined;
  if (watcher) {
    repository.watcherClosing = Promise.resolve().then(() => watcher.close())
      .catch(() => console.error("이전 파일 감시 연결을 정리하지 못했습니다."));
  }
  return repository.watcherClosing;
}

function interruptWatcher(repository: Entry, reason: string): void {
  repository.watchGeneration++;
  if (!repository.state.watch) repository.watchAttempts = 0;
  repository.pending = undefined;
  repository.unapplied.clear();
  void closeWatcher(repository);
  watchFailed(repository, reason);
}

function watchFailed(repository: Entry, reason: string): void {
  const status = repository.watchAttempts >= watchRetryDelays.length ? "failed" : "interrupted";
  repository.state = { ...repository.state, watch: { status, reason } };
  emit(repository.state);
  scheduleWatchRetry(repository);
}

function scheduleWatchRetry(repository: Entry): void {
  if (stopping || repository.updatingRemote || repository.watchTimer || repository.watchAttempt ||
      repository.state.watch?.status !== "interrupted") return;
  repository.watchTimer = setTimeout(() => {
    repository.watchTimer = undefined;
    void retryWatcher(repository);
  }, watchRetryDelays[repository.watchAttempts]);
}

async function retryWatcher(repository: Entry): Promise<void> {
  if (stopping || repository.watchAttempt || repository.state.watch?.status !== "interrupted") return;
  if (repository.updatingRemote) return;
  clearTimeout(repository.watchTimer);
  repository.watchTimer = undefined;
  repository.watchAttempts++;
  const reason = await prepareWatcher(repository, retryWatchTimeout);
  if (stopping) return;
  if (reason || !repository.watcher?.ready) {
    watchFailed(repository, reason ?? watchUnavailable);
    return;
  }
  if (repository.database && !repository.active) {
    // 새 감시 연결은 마지막 공개본에서 공백 분석을 시작한다.
    repository.state = { ...repository.state, status: "ready", error: undefined };
  }
  repository.state = { ...repository.state, watch: { status: "recovering" } };
  emit(repository.state);
  if (!repository.active && !repository.database) begin(repository);
  else schedule(repository);
}

async function watchRootIdentity(root: string): Promise<{ dev: number; ino: number }> {
  const info = await lstat(root).catch(() => undefined);
  if (!info?.isDirectory() || await realpath(root).catch(() => undefined) !== root) throw new Error(rootUnavailable);
  return { dev: info.dev, ino: info.ino };
}

function sameRoot(a: { dev: number; ino: number }, b: { dev: number; ino: number }): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

async function startWatcher(repository: Entry, signal: AbortSignal, deadline: number): Promise<void> {
  const root = repository.state.path;
  const identity = await watchRootIdentity(root);
  if (repository.rootIdentity && !sameRoot(identity, repository.rootIdentity)) {
    throw new Error("등록된 위치에 다른 폴더가 있습니다. 원래 저장소 폴더를 복원해 주세요.");
  }
  signal.throwIfAborted();
  // 준비에 실패하더라도 첫 분석은 이 감시가 확인한 폴더를 사용한다.
  repository.rootIdentity ??= identity;
  const scope = sourceWatchScope(root);
  const files = watch(root, {
    persistent: true, ignoreInitial: true, followSymlinks: false,
    ignored: scope.ignored,
  });
  let parent: DirectoryWatcher | undefined;
  const watcher = {
    ready: false,
    ruleRevision: repository.ruleRevision,
    changedRules: scope.changedRules,
    async close() {
      parent?.close();
      await files.close();
    },
  };
  repository.watcher = watcher;
  let abortReady: () => void;
  try {
    await new Promise<void>((resolveReady, reject) => {
      abortReady = () => reject(signal.reason);
      signal.addEventListener("abort", abortReady, { once: true });
      const unavailable = (reason: string) => {
        if (stopping || repository.watcher !== watcher) return;
        if (watcher.ready) interruptWatcher(repository, reason);
        else reject(new Error(reason));
      };
      files.on("error", () => unavailable(watchUnavailable));
      files.on("all", (event, filename) => {
        if (stopping || repository.watcher !== watcher) return;
        const path = relative(root, filename).split(sep).join("/");
        if (!path && event === "unlinkDir") unavailable(rootUnavailable);
        if (!path || path === ".." || path.startsWith("../")) return;
        const rulesChanged = isSourceRule(path);
        if (rulesChanged) {
          // 초기 규칙 이벤트는 준비 완료 시 실제 내용과 대조한다.
          if (!watcher.ready) return;
          repository.ruleRevision++;
        }
        if (event === "addDir" || event === "unlinkDir") scope.forget(filename);
        if (rulesChanged || isAnalyzedSource(path) || event === "addDir" || event === "unlinkDir") recordChange(repository, path);
      });
      files.once("ready", () => {
        void watchRootIdentity(root).then((current) => {
          signal.throwIfAborted();
          if (!sameRoot(identity, current)) throw new Error(rootUnavailable);
          if (repository.watcher !== watcher) throw new Error(watchUnavailable);
          const changedRules = [...scope.changedRules()];
          if (performance.now() >= deadline) throw new Error(watchUnavailable);
          for (const path of changedRules) {
            repository.ruleRevision++;
            recordChange(repository, path);
          }
          watcher.ready = true;
          resolveReady();
        }).catch(reject);
      });
      // 등록 폴더의 이동이 하위 파일 이벤트로만 보고되는 경우를 감지한다.
      const parentPath = dirname(root);
      const localName = (name: string) => process.platform === "darwin" ? name.normalize("NFC") : name;
      const rootName = localName(basename(root));
      try {
        parent = watchDirectory(parentPath, (event, filename) => {
          if (event !== "rename") return;
          if (filename && localName(filename) === rootName) unavailable(rootUnavailable);
          else if (!filename || localName(filename) === localName(basename(parentPath))) {
            void watchRootIdentity(root).then((current) => {
              if (!sameRoot(identity, current)) unavailable(rootUnavailable);
            }).catch(() => unavailable(rootUnavailable));
          }
        });
        parent.on("error", () => unavailable(watchUnavailable));
        parent.on("close", () => unavailable(watchUnavailable));
      } catch {
        unavailable(watchUnavailable);
      }
    });
  } finally {
    signal.removeEventListener("abort", abortReady!);
  }
}

async function prepareWatcher(repository: Entry, timeout: number): Promise<string | undefined> {
  if (repository.watchAttempt) return repository.watchAttempt;
  if (repository.watcher?.ready && repository.watcher.ruleRevision === repository.ruleRevision) return;
  const controller = new AbortController();
  const signal = AbortSignal.any([shutdown.signal, controller.signal]);
  const deadline = performance.now() + timeout;
  const timer = setTimeout(() => controller.abort(new Error(watchUnavailable)), timeout);
  const connect = async () => {
    do {
      await closeWatcher(repository);
      signal.throwIfAborted();
      await startWatcher(repository, signal, deadline);
    } while (repository.watcher?.ruleRevision !== repository.ruleRevision);
  };
  let abort: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  repository.watchAttempt = Promise.race([connect(), cancelled])
    .then(() => undefined)
    .catch((error: Error) => {
      controller.abort(error);
      void closeWatcher(repository);
      return error.message;
    }).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort!);
      repository.watchAttempt = undefined;
    });
  return repository.watchAttempt;
}

function recheckWatcherRules(repository: Entry): void {
  const watcher = repository.watcher;
  if (watcher && watcher.ruleRevision === repository.ruleRevision && [...watcher.changedRules()].length) {
    repository.ruleRevision++;
  }
}

async function runAnalysis(request: AnalysisRequest): Promise<Extract<AnalysisResult, { ok: true }>> {
  const signal = shutdown.signal;
  signal.throwIfAborted();
  if (activeAnalyses >= analysisLimit) await new Promise<void>((resume, reject) => {
    const ready = () => { signal.removeEventListener("abort", abort); resume(); };
    const abort = () => {
      const index = waitingAnalyses.indexOf(ready);
      if (index !== -1) waitingAnalyses.splice(index, 1);
      reject(signal.reason);
    };
    waitingAnalyses.push(ready);
    signal.addEventListener("abort", abort, { once: true });
  });
  else activeAnalyses++;
  try {
    signal.throwIfAborted();
    return await analyzeInChild(request, signal);
  } finally {
    const next = waitingAnalyses.shift();
    if (next) next();
    else activeAnalyses--;
  }
}

function analyzeInChild(request: AnalysisRequest, signal: AbortSignal): Promise<Extract<AnalysisResult, { ok: true }>> {
  return new Promise((complete, fail) => {
    const child = fork(fileURLToPath(new URL("./analyze.js", import.meta.url)), [], {
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    activeChildren.add(child);
    const abort = () => { child.kill("SIGTERM"); };
    signal.addEventListener("abort", abort, { once: true });
    let result: AnalysisResult | undefined;
    child.on("message", (message: AnalysisResult) => {
      if (message.analysisId === request.analysisId) result = message;
    });
    child.once("error", (error) => {
      signal.removeEventListener("abort", abort);
      activeChildren.delete(child);
      fail(error);
    });
    child.once("exit", (code) => {
      signal.removeEventListener("abort", abort);
      activeChildren.delete(child);
      if (signal.aborted) fail(signal.reason);
      else if (code === 0 && result?.ok) complete(result);
      else fail(new Error(result && !result.ok ? result.error : "분석 프로세스가 결과를 남기지 못했습니다. 다시 시도해 주세요."));
    });
    child.send(request, (error) => { if (error) fail(error); });
  });
}

function begin(repository: Entry, batch?: ChangeBatch, commit?: string): void {
  if (repository.active || (repository.syncing && !commit) || stopping) return;
  if (repository.state.status === "failed") recheckWatcherRules(repository);
  const paths = new Set([...repository.unapplied, ...(batch?.paths ?? [])]);
  repository.unapplied.clear();
  const previous = repository.database;
  let generation = repository.watchGeneration;
  let watching = false;
  const canPublish = () => !stopping && (!previous || !watching || generation === repository.watchGeneration);
  const run = async () => {
    const analysisId = randomUUID();
    const dir = join(work, analysisId);
    try {
      if (!repository.state.watch || repository.state.watch.status === "recovering") {
        const reason = await prepareWatcher(repository, previous || repository.watcher ? retryWatchTimeout : firstWatchTimeout);
        if (stopping) return;
        if (reason) watchFailed(repository, reason);
      }
      if (stopping) return;
      generation = repository.watchGeneration;
      watching = repository.watcher?.ready === true;
      if (previous && !watching && !commit) return;
      const recovering = watching && repository.state.watch?.status === "recovering";
      if (recovering) repository.pending = undefined;
      const ruleRevision = repository.ruleRevision;
      const rootIdentity = watching && repository.rootIdentity
        ? repository.rootIdentity : await watchRootIdentity(repository.state.path);
      if (repository.rootIdentity && !sameRoot(rootIdentity, repository.rootIdentity)) throw new Error(rootUnavailable);
      repository.rootIdentity ??= rootIdentity;
      repository.state = { ...repository.state, status: "analyzing", error: undefined };
      emit(repository.state);
      await mkdir(dir);
      const databasePath = join(dir, "graph.lbug");
      const target = { analysisId, sourcePath: repository.state.path, databasePath };
      let request: Exclude<AnalysisRequest, { mode: "implementation" | "source" }> = {
        ...target, mode: "initial", allowEmpty: repository.state.path === project && !repository.remote,
      };
      if (previous) request = !watching || recovering || commit || previous.ruleRevision !== ruleRevision
        ? { ...target, mode: "recover", baseDatabasePath: previous.path }
        : { ...target, mode: "update", baseDatabasePath: previous.path, changedPaths: [...paths] };
      const evidence = await manual.targets(repository.state.id).catch(() => []);
      const result = await runAnalysis({ ...request, evidence });
      if (!("changed" in result)) throw new Error("기본 그래프 분석 응답을 확인해 주세요.");
      const graph = result.changed && canPublish() ? await readGraph(databasePath) : undefined;
      if (!canPublish()) {
        await rm(dir, { recursive: true, force: true });
        return;
      }
      if (commit && (!repository.remote || await cleanBranch(repository.state.path, repository.remote) !== commit)) {
        throw new Error("지도 분석 중 로컬 코드가 바뀌었습니다. 다음 갱신에서 다시 확인합니다.");
      }
      if (!watching || generation !== repository.watchGeneration) {
        const currentRevision = repository.ruleRevision;
        if (!result.ruleInputs || !await verifyAnalysisRules(repository.state.path, result.ruleInputs) ||
            !sameRoot(rootIdentity, await watchRootIdentity(repository.state.path)) ||
            currentRevision !== repository.ruleRevision) {
          throw new Error("분석 중 저장소의 위치나 제외 규칙이 바뀌었습니다. 다시 시도해 주세요.");
        }
      } else if (ruleRevision !== repository.ruleRevision) {
        // 규칙 변경 뒤에는 기존 승인 범위로 만든 결과의 공개를 보류한다.
        for (const path of paths) recordChange(repository, path);
        await rm(dir, { recursive: true, force: true });
        return;
      }
      if (!canPublish()) {
        await rm(dir, { recursive: true, force: true });
        return;
      }
      if (graph) {
        const http = graph.http ?? [];
        const nextConnections = matchHttp(Array.from(repositories.values(), (item) => ({
          id: item.state.id, facts: item === repository ? http : item.database?.http ?? [],
        })));
        repository.database = { publication: analysisId, commit, ruleRevision,
          path: databasePath, http, evidence: result.evidence, requests: Promise.resolve() };
        connections = nextConnections;
        if (previous) retire(previous);
      } else {
        await rm(dir, { recursive: true, force: true });
      }
      const recovered = recovering && previous && generation === repository.watchGeneration;
      if (recovered) repository.watchAttempts = 0;
      repository.state = { ...repository.state, status: "ready", watch: recovered ? undefined : repository.state.watch };
      // 열린 탭이 없어도 매 발행본에서 불일치를 기록한다.
      await manual.update().catch(() => console.error("연결 기록을 확인해 주세요. .worldmap/connections.json"));
      if (result.replication && result.changed) {
        console.log("World Map 갱신 " + JSON.stringify({
          ...result.replication, parsedFiles: result.parsedFiles,
          publicationMilliseconds: batch ? Math.round(performance.now() - batch.first) : undefined,
        }));
      }
      emit(repository.state);
    } catch (error) {
      await rm(dir, { force: true, recursive: true });
      if (!canPublish()) return;
      for (const path of paths) repository.unapplied.add(path);
      repository.state = { ...repository.state, status: "failed", error: (error as Error).message };
      emit(repository.state);
    }
  };
  repository.active = run().finally(() => {
    repository.active = undefined;
    if (!stopping && previous && repository.state.status === "analyzing") {
      // 폐기된 분석이 끝났으므로 마지막 공개본을 유지한 채 복구 분석을 예약할 수 있다.
      repository.state = { ...repository.state, status: "ready" };
      emit(repository.state);
    }
    schedule(repository);
  });
}

const repositoryImports = new Map<string, Promise<Record<string, unknown>>>();

function addMcpRepository(url: string) {
  const remote = remoteRepositoryUrl(url);
  const prior = repositoryImports.get(remote.identity);
  if (prior) return prior;
  const task = (async () => {
    const clone = await prepareMcpRepository(config, url, shutdown.signal);
    shutdown.signal.throwIfAborted();
    const { repository, existing } = await registerRepository(clone.path);
    if (!repository.database) {
      begin(repository);
      await repository.active;
    }
    if (!repository.database) throw new Error(repository.state.error ?? "저장소의 코드 지도 생성을 확인할 수 없습니다.");
    return { repositoryId: repository.state.id, name: basename(repository.state.path), path: repository.state.path,
      publication: repository.database.publication, reused: clone.reused, existing };
  })().finally(() => repositoryImports.delete(remote.identity));
  repositoryImports.set(remote.identity, task);
  return task;
}

const remoteInterval = setInterval(() => {
  for (const repository of repositories.values()) {
    if (repository.remote) void refreshRemote(repository).catch(error => setRemoteError(repository, error));
  }
}, 10 * 60_000).unref();

function setRemoteError(repository: Entry, error: unknown) {
  const message = error instanceof Error && !("code" in error) ? error.message :
    "원격 브랜치 갱신에 실패했습니다. 지도용 폴더와 Git 연결을 확인해 주세요.";
  if (repository.state.remoteError === message) return;
  repository.state = { ...repository.state, remoteError: message };
  emit(repository.state);
}

function refreshRemote(repository: Entry): Promise<{ tip: string; publication: string }> {
  if (repository.syncing) return repository.syncing;
  const remote = repository.remote;
  if (!remote || stopping) return Promise.reject(new Error("지도용 원격 브랜치를 지정해 주세요."));
  const refresh = async () => {
    try {
      await repository.active;
      // 기존 분석을 기다리는 동안에는 감시를 다시 연결할 수 있다.
      repository.updatingRemote = true;
      await repository.watchAttempt;
      if (stopping || await repositoryRoot(repository.state.path) !== repository.state.path) {
        throw new Error("지도용 저장소 폴더의 위치를 확인해 주세요.");
      }
      const identity = await watchRootIdentity(repository.state.path);
      if (repository.rootIdentity && !sameRoot(identity, repository.rootIdentity)) {
        throw new Error("지도용 저장소 폴더가 바뀌었습니다. 등록한 경로를 확인해 주세요.");
      }
      const tip = await syncRemote(repository.state.path, remote);
      if (stopping) throw new Error("World Map을 다시 실행해 주세요.");
      if (repository.database?.commit !== tip || repository.state.status !== "ready") {
        clearTimeout(repository.timer);
        const pending = repository.pending;
        repository.pending = undefined;
        begin(repository, pending, tip);
        await repository.active;
      }
      const database = repository.database;
      if (database?.commit !== tip || repository.state.status !== "ready") {
        throw new Error(repository.state.error ?? "병합된 코드의 지도와 검색 결과를 공개하지 못했습니다.");
      }
      if (repository.state.remoteError) {
        repository.state = { ...repository.state, remoteError: undefined };
        emit(repository.state);
      }
      return { tip, publication: database.publication };
    } catch (error) {
      setRemoteError(repository, error);
      throw error;
    }
  };
  repository.syncing = refresh().finally(() => {
    repository.updatingRemote = false;
    repository.syncing = undefined;
    scheduleWatchRetry(repository);
    schedule(repository);
  });
  return repository.syncing;
}

async function refreshForCompletion(id: string, commits: string[]) {
  const repository = repositories.get(id);
  if (!repository?.remote) throw new Error("지도용 저장소에서 자동 갱신할 브랜치를 지정해 주세요.");
  const covers = async (tip: string) => (await Promise.all(commits.map(sha => includesCommit(repository.state.path, sha, tip)))).every(Boolean);
  const current = repository.database;
  if (!repository.active && !repository.syncing && repository.state.status === "ready" && current?.commit &&
      await cleanBranch(repository.state.path, repository.remote).catch(() => "") === current.commit &&
      await covers(current.commit)) return { tip: current.commit, publication: current.publication };
  const joined = Boolean(repository.syncing);
  const result = await refreshRemote(repository);
  if (await covers(result.tip)) return result;
  if (joined) {
    const next = await refreshRemote(repository);
    if (await covers(next.tip)) return next;
  }
  throw new Error("지도용 기준 브랜치에서 확인된 PR 병합 커밋을 찾지 못했습니다.");
}

function readPublished<T>(database: PublishedDatabase, read: (path: string) => Promise<T>): Promise<T> {
  const reading = database.requests.then(() => read(database.path));
  database.requests = reading.catch(() => undefined);
  return reading;
}

function connectionSnapshot() {
  const sources = new Map<string, ConnectionSource>();
  const states: { entry: Entry; state: RepositoryState; revision: number }[] = [];
  for (const [id, entry] of repositories) {
    const { state, rootIdentity } = entry;
    states.push({ entry, state, revision: entry.sourceRevision });
    const database = !state.watch && state.status !== "failed" && rootIdentity ? entry.database : undefined;
    sources.set(id, {
      publication: database?.publication,
      evidence: database?.evidence,
      ready: state.status === "ready" && !entry.pending,
      http: database?.http ?? [],
      read: async target => {
        if (stopping || !database || !rootIdentity || entry.database !== database) return undefined;
        return readPublished(database, databasePath => readPublishedNode({
          target, databasePath, sourcePath: state.path, rootIdentity,
        }, true)).catch(() => undefined);
      },
    });
  }
  return {
    sources,
    current: () => states.length === repositories.size && states.every(({ entry, state, revision }) =>
      repositories.get(state.id) === entry && entry.state === state && entry.sourceRevision === revision),
  };
}

async function trackedMapFiles(root: string, target?: string): Promise<string[]> {
  const metadata = await lstat(join(root, ".git")).catch(() => undefined);
  if (!metadata?.isDirectory() && !metadata?.isFile()) return [];
  const args = ["-C", root, "--literal-pathspecs", "ls-files", "--cached", "--stage", "-z"];
  if (target) args.push("--", target);
  const { stdout } = await execGit("git", args, {
    ...gitOptions, maxBuffer: 16 * 1024 * 1024,
  });
  const scope = sourceWatchScope(root);
  const candidates = stdout.split("\0").flatMap(entry => {
    const match = /^100(?:644|755) [0-9a-f]{40,64} 0\t([\s\S]+)$/.exec(entry);
    const path = match?.[1];
    if (!path || isAnalyzedSource(path) || !scope.includesFile(join(root, path))) return [];
    return [path];
  });
  const folders = new Map<string, boolean>([[root, true]]);
  async function insideRepository(folder: string): Promise<boolean> {
    const known = folders.get(folder);
    if (known !== undefined) return known;
    const nested = await lstat(join(folder, ".git")).then(() => true,
      (error: NodeJS.ErrnoException) => error.code !== "ENOENT");
    const allowed = !nested && await insideRepository(dirname(folder));
    folders.set(folder, allowed);
    return allowed;
  }
  const files: string[] = [];
  for (const path of candidates) {
    const filename = join(root, path);
    if (await lstat(filename).then(info => info.isFile(), () => false) &&
        await realpath(filename).catch(() => undefined) === filename &&
        await insideRepository(dirname(filename))) files.push(path);
  }
  return files;
}

async function readGroup(): Promise<GroupView> {
  for (;;) {
    // 그래프와 연결을 같은 발행본에서 읽는다. 그 사이에 교체된 경우 최신 쌍으로 다시 읽는다.
    const currentConnections = connections;
    const reads = Array.from(repositories.values(), async ({ state, database, rootIdentity }) => {
      const tracked = database && rootIdentity && !state.watch ?
        trackedMapFiles(state.path).catch(() => undefined) : undefined;
      return {
        repository: state,
        publication: database?.publication,
        graph: database ? await readPublished(database, readGraph) : null,
        trackedPaths: await tracked,
      };
    });
    const [items, result] = await Promise.all([Promise.all(reads), manual.update().catch(() => undefined)]);
    if (currentConnections !== connections || items.length !== repositories.size ||
        items.some(item => repositories.get(item.repository.id)?.state !== item.repository) ||
        result && result.registry.revision !== manual.revision) continue;
    return { repositories: items, connections: currentConnections, manualConnections: manualReferences(result?.active ?? []) };
  }
}

async function readInput(request: IncomingMessage): Promise<{ path: string; syncBranch?: string }> {
  const data = await readJsonInput(request);
  if (typeof data?.path !== "string" || !data.path.trim() || data.path.includes("\0")) {
    throw new RequestError(400, "로컬 Git 저장소의 경로를 입력해 주세요.");
  }
  if (data.syncBranch !== undefined && !validBranch(data.syncBranch)) {
    throw new RequestError(400, "자동 갱신에 사용할 기준 브랜치 이름을 확인해 주세요.");
  }
  return { path: data.path.trim(), syncBranch: data.syncBranch };
}

async function matchesReviewSource(entry: Entry, commit: string, source: { path: string; line: number; text: string }): Promise<boolean> {
  if (source.line !== 1 || !/^[a-f0-9]{40}$/.test(commit)) return false;
  const content = Buffer.from(source.text, "utf8");
  const blob = createHash("sha1").update("blob " + content.length + "\0").update(content).digest("hex");
  return git(entry.state.path, "rev-parse", "--verify", commit + ":" + source.path).then(expected => expected === blob, () => false);
}

async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.headers.host !== new URL(origin).host) throw new RequestError(403, "이 World Map의 로컬 주소로 접속해 주세요.");
  response.setHeader("X-World-Map-Project", projectId);
  if (request.method === "HEAD") response.setHeader("X-World-Map-Run", runId);
  const expectedProject = request.headers["x-world-map-project"];
  if (expectedProject !== undefined && expectedProject !== projectId) {
    throw new RequestError(409, "기존 탭과 같은 프로젝트에서 World Map을 실행해 주세요.");
  }
  if (request.method === "HEAD" && request.url === "/api/mcp/health" && mcp && expectedProject === projectId) {
    response.writeHead(204).end();
    return;
  }
  if (request.method === "POST" && request.url === "/api/mcp/tools" && mcp) {
    if (request.headers.origin !== undefined || expectedProject !== projectId) {
      throw new RequestError(403, "같은 프로젝트의 World Map MCP로 연결해 주세요.");
    }
    mcp.authenticate(request.headers.authorization);
    const { name, arguments: input, clientSession, approvalMode } = await readJsonInput(request, 256 * 1024);
    try { json(response, 200, await mcp.tool(name, input, clientSession, approvalMode)); }
    catch (error) {
      if (!(error instanceof RequestError)) throw error;
      json(response, error.status, { code: "WORLD_MAP_REQUEST_REJECTED", error: error.message });
    }
    return;
  }
  if (request.method === "POST" && request.headers.origin !== origin) {
    throw new RequestError(403, "World Map 화면에서 요청해 주세요.");
  }
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Content-Security-Policy", "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  const url = new URL(request.url ?? "/", origin);
  const route = url.pathname;
  const repositoryId = url.searchParams.get("repository");
  const entry = repositoryId === null ? repositories.values().next().value : repositories.get(repositoryId);
  if (route === "/api/connections" && (request.method === "GET" || request.method === "POST")) {
    if (expectedProject !== projectId) throw new RequestError(403, "같은 World Map 프로젝트에서 연결을 확인해 주세요.");
    const input = request.method === "POST" ? await readJsonInput(request) : undefined;
    const { registry, changed } = await manual.update(input);
    if (changed) emitEvent("repository");
    json(response, 200, registry);
    return;
  }
  if (route === "/api/finish-pr-publication" && request.method === "GET") {
    if (expectedProject !== projectId) throw new RequestError(409, "같은 World Map 프로젝트를 확인해 주세요.");
    const key = url.searchParams.get("key") ?? "";
    const requestId = url.searchParams.get("request") ?? "";
    const repository = url.searchParams.get("repository") ?? "";
    const publication = url.searchParams.get("publication") ?? "";
    json(response, 200, { current: await finishObserver?.current(key, requestId, repository, publication) ?? false });
    return;
  }
  if (route === "/api/mcp/view" && request.method === "POST" && mcp) {
    if (expectedProject !== projectId) throw new RequestError(403, "같은 World Map 브라우저 탭을 확인해 주세요.");
    json(response, 200, await mcp.browser(await readJsonInput(request)));
    return;
  }
  if (route === "/api/tasks" && request.method === "POST") {
    if (expectedProject !== projectId || !tasks) {
      throw new RequestError(409, "계획을 저장할 World Map 프로젝트의 작업 화면을 다시 열어 주세요.");
    }
    const { task, phases } = await readJsonInput(request, 256 * 1024);
    const result = await createTaskPlan(tasks.root, task, phases, new Set(repositories.keys()));
    json(response, result.created ? 201 : 200, result);
    return;
  }
  if (route === "/api/task-preparation" && (request.method === "GET" || request.method === "POST")) {
    const key = url.searchParams.get("task");
    const id = url.searchParams.get("id");
    if (!tasks || !key || !id) throw new RequestError(400, "진행 중 작업을 다시 선택해 주세요.");
    const phaseId = url.searchParams.get("phase") ?? undefined;
    if (url.searchParams.has("request")) throw new RequestError(400, "Codex에서 World Map MCP로 작업 공간을 준비해 주세요.");
    const getPlan = () => tasks!.preparation(key, id, phaseId);
    const plan = await getPlan().catch(error => { throw new RequestError(409, (error as Error).message); });
    if (request.method === "GET") json(response, 200, await preparation.view(plan));
    else {
      const { planVersion } = await readJsonInput(request);
      if (typeof planVersion !== "string" || !/^[a-f0-9]{64}$/.test(planVersion)) {
        throw new RequestError(400, "최신 계획을 확인한 뒤 승인해 주세요.");
      }
      if (planVersion !== plan.planVersion) {
        throw new RequestError(409, "검토한 뒤 계획이 바뀌었습니다. 최신 계획을 확인하고 다시 승인해 주세요.");
      }
      completion.checkImplementation(plan, phaseId);
      json(response, 202, await preparation.approve(plan, planVersion, getPlan));
    }
    return;
  }
  if (request.method === "GET") {
    const asset = staticFiles.get(route as Parameters<typeof staticFiles.get>[0]);
    if (asset) {
      response.writeHead(200, { "Content-Type": asset[1] });
      const content = await readFile(asset[0]);
      if (route === "/") {
        response.end(content.toString().replace('data-project=""', `data-project="${projectId}"`));
      } else {
        response.end(content);
      }
      return;
    }
    if (route === "/api/repository") {
      json(response, 200, { repository: entry?.state ?? null });
      return;
    }
    if (route === "/api/events") {
      response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      listeners.add(response);
      response.write(`event: worldmap\ndata: ${projectId}:${runId}\n\n`);
      const heartbeat = setInterval(() => response.write(": heartbeat\n\n"), 15_000);
      response.once("close", () => { clearInterval(heartbeat); listeners.delete(response); });
      return;
    }
    if (route === "/api/graph") {
      const database = entry?.database;
      json(response, 200, { graph: database ? await readPublished(database, readGraph) : null });
      return;
    }
    if (route === "/api/group") {
      json(response, 200, await readGroup());
      return;
    }
    if (route === "/api/search") {
      const query = url.searchParams.get("q")?.trim() ?? "";
      if (!repositoryId || !query || query.length > 120) {
        throw new RequestError(400, "저장소를 선택하고 검색어를 120자 이내로 입력해 주세요.");
      }
      if (!entry) throw new RequestError(404, "선택한 저장소를 찾을 수 없습니다.");
      const database = entry.database;
      const terms = searchTerms(query);
      const matches = database && terms.length
        ? await readPublished(database, path => readCodeSearch(path, terms)) : [];
      json(response, 200, { publication: database?.publication, matches } satisfies RepositorySearch);
      return;
    }
    if (route === "/api/task-pr-review" || route === "/api/task-pr-source") {
      const key = url.searchParams.get("task");
      const id = url.searchParams.get("id");
      const repository = url.searchParams.get("pullRepository");
      const number = Number(url.searchParams.get("pull"));
      const catalog = tasks;
      if (!catalog || !key || !id || !validRepository(repository) || !Number.isSafeInteger(number) || number < 1) {
        throw new RequestError(400, "작업에 연결된 PR을 지정해 주세요.");
      }
      const ref = { repository: repository.toLowerCase(), number };
      const requestedHead = url.searchParams.get("head");
      const issueId = url.searchParams.get("issue");
      let source: { head: string; source: { path: string; line: number } };
      if (route === "/api/task-pr-source" && issueId !== null) {
        const path = url.searchParams.get("path");
        const line = Number(url.searchParams.get("line"));
        if (!path || !requestedHead || !Number.isSafeInteger(line) || line < 1) {
          throw new RequestError(400, "검토한 코드 위치를 확인해 주세요.");
        }
        const issue = await catalog.issueSource(key, id, { ...ref, head: requestedHead, issueId, path, line })
          .catch(error => { throw new RequestError(409, (error as Error).message); });
        if (!issue) throw new RequestError(409, "검토한 코드 위치를 찾을 수 없습니다. 검토 커밋의 코드 링크를 이용해 주세요.");
        source = issue;
      } else {
        const readContext = () => catalog.review(key, id, ref).catch(error => { throw new RequestError(409, (error as Error).message); });
        const stale = () => new RequestError(409, "최신 작업 계획과 연결된 PR의 판정을 저장해 주세요.");
        const context = await readContext();
        if (!context) throw stale();
        const { review, prepared } = context;
        const remote = await currentPull(project, ref).catch(error => { throw new RequestError(409, (error as Error).message); });
        if (!remote.open || remote.draft || !matchesPull(review, remote)) {
          throw new RequestError(409, "검토 가능한 PR의 최신 커밋과 기준 브랜치를 다시 판정해 주세요.");
        }
        if (route === "/api/task-pr-review") {
          const { planVersion } = context;
          const approved = review.status === "pass" && (await preparation.view(prepared)).status === "ready";
          const latest = await readContext();
          if (!latest || latest.planVersion !== planVersion || latest.prepared.planVersion !== prepared.planVersion ||
              JSON.stringify(latest.review) !== JSON.stringify(review)) {
            throw stale();
          }
          json(response, 200, { review, planVersion, approved });
          return;
        }
        if (review.status === "pass" || !review.source || review.head !== requestedHead) {
          throw new RequestError(409, "검토한 코드 위치가 바뀌었습니다. 최신 PR 검토를 확인해 주세요.");
        }
        source = { head: review.head, source: review.source };
      }
      for (const candidate of repositories.values()) {
        const { database, rootIdentity } = candidate;
        if (!database || !rootIdentity || candidate.state.watch) continue;
        const remoteName = candidate.remote?.repository ?? githubRepository(
          await git(candidate.state.path, "config", "--get", "remote.origin.url").catch(() => ""));
        if (remoteName !== ref.repository) continue;
        const location = source.source;
        const file = await readPublished(database, async path =>
          (await readGraph(path)).nodes.find(node => node.kind === "file" && node.path === location.path));
        if (!file) continue;
        const result = await readPublished(database, databasePath => runAnalysis({
          mode: "source", target: file.id, analysisId: randomUUID(), databasePath,
          sourcePath: candidate.state.path, rootIdentity,
        })).catch(() => undefined);
        if (!result || !("source" in result) || !result.source || result.source === "missing" ||
            !await matchesReviewSource(candidate, source.head, result.source) || candidate.database !== database || candidate.state.watch) continue;
        json(response, 200, { repository: candidate.state.id, publication: database.publication, node: file.id,
          head: source.head, line: location.line });
        return;
      }
      throw new RequestError(409, "검토한 커밋과 일치하는 원문을 지도에서 찾을 수 없습니다. GitHub에서 변경 파일을 확인해 주세요.");
    }
    if (route === "/api/node-source") {
      const node = url.searchParams.get("node");
      const publication = url.searchParams.get("publication");
      if (!repositoryId || !node || !publication || node.length > 8192) {
        throw new RequestError(400, "지도에서 코드를 볼 노드를 다시 선택해 주세요.");
      }
      if (!entry) throw new RequestError(404, "선택한 저장소를 찾을 수 없습니다.");
      const { database, rootIdentity } = entry;
      const changed = () => new RequestError(409, "소스 또는 공개본이 바뀌었습니다. 지도가 갱신된 뒤 다시 선택해 주세요.");
      if (!database || database.publication !== publication || !rootIdentity || entry.state.watch) throw changed();
      if (node.startsWith(trackedFileId("")) && !url.searchParams.has("commit")) {
        const root = entry.state.path;
        const path = node.slice(trackedFileId("").length);
        if (!(await trackedMapFiles(root, path).catch((): string[] => [])).includes(path)) {
          throw new RequestError(404, "지도에 표시할 수 있는 Git 추적 파일을 찾을 수 없습니다. 경로와 제외 규칙을 확인해 주세요.");
        }
        let text: string;
        try {
          ({ source: text } = await readScopedSource(root, path, [], rootIdentity, 262_144));
        } catch {
          throw new RequestError(422, "파일을 미리 볼 수 없습니다. 제외 규칙과 파일 형식을 확인해 주세요.");
        }
        if (entry.database !== database || entry.state.watch ||
            !sourceWatchScope(root).includesFile(join(root, path))) throw changed();
        json(response, 200, { publication, node, path, line: 1, text } satisfies PublishedSource);
        return;
      }
      let result;
      try {
        result = await readPublished(database, databasePath => runAnalysis({
          mode: "source", target: node, analysisId: randomUUID(), databasePath, sourcePath: entry.state.path, rootIdentity,
        }));
      } catch {
        throw new RequestError(422, "선택한 코드를 열 수 없습니다. 파일 경로와 제외 규칙을 확인해 주세요.");
      }
      if (entry.database !== database || entry.state.watch || !("source" in result) || result.source === null) throw changed();
      if (result.source === "missing") throw new RequestError(404, "이 노드의 원문을 찾을 수 없습니다. 지도에서 노드를 다시 선택해 주세요.");
      const commit = url.searchParams.get("commit");
      if (commit !== null && (!await matchesReviewSource(entry, commit, result.source) || entry.database !== database || entry.state.watch)) {
        throw new RequestError(409, "검토한 커밋과 원문이 일치하지 않습니다. GitHub에서 변경 파일을 확인해 주세요.");
      }
      json(response, 200, { publication, node, ...result.source } satisfies PublishedSource);
      return;
    }
    if (route === "/api/tasks") {
      const list = tasks?.list() ?? { tasks: [], revision: 0, error: tasksError };
      json(response, 200, { ...list, tasks: list.tasks.map(task => ({ ...task, finish: finishObserver?.status(task.key) })) });
      return;
    }
    if (route === "/api/task") {
      const task = url.searchParams.get("task");
      const revision = url.searchParams.get("revision");
      if (!task || !revision || !/^\d+$/.test(revision)) {
        throw new RequestError(400, "최신 작업 목록에서 작업을 선택해 주세요.");
      }
      json(response, 200, tasks?.preview(task, Number(revision)) ?? { error: tasksError });
      return;
    }
  }
  if (request.method === "POST" && route === "/api/repository") {
    if (registering) throw new RequestError(409, "저장소 등록이 진행 중입니다.");
    registering = true;
    try {
      const input = await readInput(request);
      const { repository, existing } = await registerRepository(input.path, input.syncBranch);
      json(response, existing ? 200 : 201, { repository: repository.state, existing });
      if (!existing) setImmediate(() => {
        begin(repository);
        if (repository.remote) void refreshRemote(repository).catch(error => setRemoteError(repository, error));
      });
    } finally {
      registering = false;
    }
    return;
  }
  if (request.method === "POST" && route === "/api/retry" && entry &&
      (entry.state.status === "failed" || entry.state.watch?.status === "failed" ||
        (entry.database && entry.state.watch?.status === "interrupted") || entry.watchAttempt)) {
    const repository = entry;
    const watch = repository.state.watch;
    if (watch?.status === "failed" && (repository.database || repository.state.status !== "failed")) {
      repository.watchAttempts = 0;
      repository.state = { ...repository.state, watch: { status: "interrupted", reason: watch.reason } };
      emit(repository.state);
      json(response, 202, { repository: repository.state });
      if (repository.syncing && repository.updatingRemote) {
        void repository.syncing.catch(() => {}).then(() => retryWatcher(repository));
      } else {
        void retryWatcher(repository);
      }
      return;
    }
    if (repository.active || repository.syncing || (repository.watchAttempt && repository.state.status !== "failed") ||
        (repository.database && watch?.status === "interrupted")) {
      json(response, 202, { repository: repository.state });
      return;
    }
    recheckWatcherRules(repository);
    repository.state = { ...repository.state, status: "pending", error: undefined };
    json(response, 202, { repository: repository.state });
    clearTimeout(repository.timer);
    const batch = repository.pending;
    repository.pending = undefined;
    setImmediate(() => begin(repository, batch));
    return;
  }
  throw new RequestError(404, "요청한 페이지나 결과를 찾을 수 없습니다.");
}

loadRegistration(await registeredRepositories(registrationPath));
try {
  tasks = await openTaskCatalog(project, config, process.argv.slice(2), () => {
    emitEvent("tasks");
    finishObserver?.catalogChanged();
  },
    async plan => (await preparation.view(plan)).status === "ready");
} catch (error) {
  tasksError = `작업 폴더를 열 수 없습니다. ${(error as Error).message}`;
}
finishObserver = await observeFinishPr(config, {
  changed: () => emitEvent("tasks"),
  completed: task => emitEvent("task-completed", task),
  active: key => tasks?.list().tasks.some(item => item.key === key) ?? true,
  sync: refreshForCompletion,
  current: currentPublication,
  blocked: async record => {
    if (!tasks || !tasks.taskContext(record.task.key, record.id)) return true;
    const plan = await tasks.preparation(record.task.key, record.id);
    return (await preparation.view(plan)).status === "preparing";
  },
});
const server = createServer((request, response) => {
  if (stopping) { json(response, 503, { error: "World Map을 종료하고 있습니다." }); return; }
  void route(request, response).catch((error) => {
    if (response.headersSent || response.destroyed) { response.destroy(); return; }
    if (error instanceof RequestError) json(response, error.status, { error: error.message });
    else {
      console.error(error);
      json(response, 500, { error: "World Map에서 요청을 처리할 수 없습니다. 터미널을 확인해 주세요." });
    }
  });
});

async function previousPort(): Promise<number> {
  try {
    const handle = await open(portPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) throw new Error();
      const buffer = Buffer.alloc(7);
      const { bytesRead } = await handle.read(buffer);
      const text = buffer.toString("utf8", 0, bytesRead);
      const port = Number(text);
      if (/^\d{4,5}\n$/.test(text) && port >= 1024 && port <= 65535) return port;
      throw new Error();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("이전 접속 주소를 읽을 수 없어 빈 포트를 사용합니다.");
    return 0;
  }
}

function listen(port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    function onError(error: Error): void {
      server.off("listening", onListening);
      reject(error);
    }
    function onListening(): void {
      server.off("error", onError);
      const address = server.address();
      if (!address || typeof address === "string") { reject(new Error("World Map의 접속 주소를 확인할 수 없습니다.")); return; }
      resolve(address.port);
    }
    server.once("error", onError);
    server.listen(port, "127.0.0.1", onListening);
  });
}

async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  clearInterval(remoteInterval);
  for (const repository of repositories.values()) {
    clearTimeout(repository.timer);
    clearTimeout(repository.watchTimer);
  }
  shutdown.abort();
  for (const listener of listeners) listener.end();
  server.close();
  server.closeAllConnections();
  const timer = setTimeout(() => {
    for (const child of activeChildren) child.kill("SIGKILL");
    for (const repository of repositories.values()) void closeWatcher(repository);
  }, 60_000);
  timer.unref();
  try {
    await Promise.all([mcp?.close(), preparation.close(), completion.close(), finishObserver?.close(), ...Array.from(repositories.values(), repository => repository.syncing?.catch(() => {}))]);
    await Promise.all([tasks?.close(),
      ...Array.from(repositories.values(), (repository) => repository.active),
      ...Array.from(repositories.values(), (repository) => repository.watchAttempt)]);
  } finally {
    clearTimeout(timer);
    await Promise.all(Array.from(repositories.values(), async (repository) => {
      await closeWatcher(repository);
      await repository.database?.requests;
    }));
    await manual.drain();
    await Promise.all(retiring);
    await rm(work, { recursive: true, force: true });
  }
}
async function start(): Promise<void> {
  if (registerCurrentRepository && repositories.size === 0) await registerRepository(".");
  mcp = await createMcp(project, config, runId, {
    catalog: () => tasks,
    ensureProjectMap,
    repositories: () => Array.from(repositories.values(), ({ state, database, remote }) => ({
      id: state.id, name: basename(state.path), publication: database?.publication, remote,
    })),
    addRepository: addMcpRepository,
    pendingPull: completion.pendingPull,
    readCleanup: completion.readCleanup,
    resumeCleanup: completion.resumeCleanup,
    prepared: preparation.view,
    busy: async plan => (await preparation.view(plan)).status === "preparing",
    async closeLocal(kind, operationId, input) {
      if (!tasks) throw new RequestError(409, "현재 작업 폴더를 열 수 없습니다.");
      return closeLocalTask(config, tasks, kind, operationId, input, preparation.view, async plan =>
        await completion.pending(plan.key, plan.id, plan.phaseIds) ||
        Boolean(plan.preparation && (await preparation.view(plan.preparation)).status === "preparing"), async (repositoryId, path) => {
        const repository = repositories.get(repositoryId)?.state.path;
        return repository !== undefined && await verifyWorktree(path, repository).then(() => true, () => false);
      });
    },
    async checkPreparationRemote(repositoryId, remote, commits, approvedBase) {
      const repository = repositories.get(repositoryId);
      if (!repository || repository.remote?.repository !== remote.repository || repository.remote.branch !== remote.branch) {
        throw new Error("등록된 원격 저장소 또는 대상 브랜치가 바뀌었습니다.");
      }
      return verifyPreparationRemote(repository.state.path, remote, commits, approvedBase);
    },
    pinnedBases: preparation.pinnedBases,
    async prepare(plan, latest, approveBases) {
      if (!approveBases) completion.checkPreparation(plan);
      const result = await preparation.approve(plan, plan.planVersion, async () => {
        const current = await latest();
        completion.checkPreparation(current);
        return current;
      }, approveBases);
      return approveBases ? result : preparation.wait(plan);
    },
    changed: viewId => emitEvent("mcp-view", { viewId }),
  }).catch(error => {
    if (!(error instanceof FinishBusy) || startedByMcp) throw error;
    console.error("같은 프로젝트에서 MCP를 제공 중입니다. MCP 연결은 먼저 실행한 World Map을 사용해 주세요.");
    return undefined;
  });
  const preferred = await previousPort();
  if (stopping) return;
  const port = await listen(preferred).catch((error: NodeJS.ErrnoException) => {
    if (stopping || error.code !== "EADDRINUSE" || !preferred) throw error;
    console.error(`이전 World Map 주소 http://127.0.0.1:${preferred}를 사용 중입니다. 아래의 새 주소에서 열어 주세요.`);
    return listen(0);
  });
  origin = `http://127.0.0.1:${port}`;
  if (mcp && port !== preferred) {
    try {
      const temporary = join(work, "browser-port");
      await writeFile(temporary, `${port}\n`, { flag: "wx", mode: 0o600 });
      await rename(temporary, portPath);
    } catch {
      console.error("접속 주소를 저장할 수 없습니다. 다음 실행에서 새 주소를 확인해 주세요.");
    }
  }
  if (!stopping) {
    await mcp?.publish(origin);
    console.log(`World Map ${origin}`);
    analyzeRegisteredRepositories();
  }
}
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
await start().catch(async (error) => {
  if (!stopping) {
    console.error(error);
    process.exitCode = 1;
    await stop();
  }
});
