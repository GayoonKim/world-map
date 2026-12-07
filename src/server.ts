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
import { ChatService, validCompletionRequest } from "./chat.js";
import { handleChatRequest } from "./chat-http.js";
import { connectChatServer, independentCodexSupported } from "./codex-transport.js";
import { json, readJsonInput, RequestError } from "./local-http.js";
import { openCurrentFlow } from "./current-flow.js";
import { projectKeyFlow, watchProjectFlow } from "./project-flow.js";
import { readCodeSearch, readGraph } from "./database.js";
import type { AnalysisRequest, AnalysisResult, FlowBases, GroupView, HttpConnection, HttpFact, ProjectFlowLocation, PublishedImplementation, PublishedSource, RepositorySearch, RepositoryState } from "./graph.js";
import { flowBasisForFile, relativePath } from "./plan.js";
import { matchFirebaseCallables, matchHttp } from "./group.js";
import { searchTerms } from "./search.js";
import { isAnalyzedSource, isProtected } from "./sources.js";
import { openTaskCatalog } from "./tasks.js";
import type { TaskCatalog } from "./tasks.js";
import { workspacePreparation } from "./workspace-preparation.js";
import { remoteCompletion } from "./remote-completion.js";
import { cleanBranch, git, githubRepository, includesCommit, syncRemote, validBranch, validRepository, type RemoteBranch } from "./remote-sync.js";

const project = await realpath(process.cwd());
const registerCurrentRepository = process.argv.slice(2).includes("--register-current-repository");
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
  ["/world-map-browser.js", [new URL("./world-map-browser.js", import.meta.url), "text/javascript; charset=utf-8"]],
  ["/source-window-browser.js", [new URL("./source-window-browser.js", import.meta.url), "text/javascript; charset=utf-8"]],
  ["/task-browser.js", [new URL("./task-browser.js", import.meta.url), "text/javascript; charset=utf-8"]],
  ["/chat-browser.js", [new URL("./chat-browser.js", import.meta.url), "text/javascript; charset=utf-8"]],
] as const);

interface PublishedDatabase extends FlowBases {
  commit?: string;
  publication: string;
  flowBasis: string;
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
  state: RepositoryState;
  watcher?: { close(): Promise<void> };
  watcherClosing?: Promise<void>;
  watchGeneration: number;
  watchAttempts: number;
  rootIdentity?: { dev: number; ino: number };
  active?: Promise<void>;
  database?: PublishedDatabase;
  pending?: ChangeBatch;
  timer?: ReturnType<typeof setTimeout>;
  unapplied: Set<string>;
  ruleRevision: number;
}

function repositoryEntry(state: RepositoryState): Entry {
  return { state, unapplied: new Set(), ruleRevision: 0, watchGeneration: 0, watchAttempts: 0 };
}

const repositories = new Map<string, Entry>();
let connections: HttpConnection[] = [];
let registering = false;
let stopping = false;
const activeChildren = new Set<ReturnType<typeof fork>>();
const waitingAnalyses: (() => void)[] = [];
const analysisLimit = 2;
let activeAnalyses = 0;
const retiring = new Set<Promise<void>>();
let origin: string;

async function loadRegistration(): Promise<void> {
  try {
    const handle = await open(registrationPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) throw new Error("파일이 아닙니다.");
      const data = JSON.parse(await handle.readFile("utf8")) as { repositories?: unknown };
      const list = data.repositories === undefined ? [data] : data.repositories;
      if (!Array.isArray(list) || !list.length) throw new Error("형식 오류");
      const paths = new Set<string>();
      for (const item of list) {
        if (typeof item?.id !== "string" || !item.id || typeof item.path !== "string" || !item.path ||
            repositories.has(item.id) || paths.has(item.path)) throw new Error("형식 오류");
        const entry = repositoryEntry({ id: item.id, path: item.path, status: "pending" });
        if (item.remote !== undefined) {
          if (!validRepository(item.remote?.repository) || !validBranch(item.remote?.branch)) throw new Error("원격 브랜치 형식 오류");
          entry.remote = { repository: item.remote.repository.toLowerCase(), branch: item.remote.branch };
        }
        repositories.set(item.id, entry);
        paths.add(item.path);
      }
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error("저장소 등록 설정을 읽을 수 없습니다. .worldmap/repository.json을 확인해 주세요.");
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

async function verifyWorktree(worktree: string, repository: string): Promise<{ dev: number; ino: number }> {
  try {
    const identity = await lstat(worktree);
    if (worktree === repository || await realpath(worktree) !== worktree || !(await lstat(join(worktree, ".git"))).isFile()) {
      throw new Error();
    }
    const [membership, working, base] = await Promise.all([
      execGit("git", ["-C", repository, "worktree", "list", "--porcelain", "-z"], gitOptions),
      execGit("git", [
        "-C", worktree, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir",
      ], gitOptions),
      execGit("git", ["-C", repository, "rev-parse", "--path-format=absolute", "--git-common-dir"], gitOptions),
    ]);
    const listed = membership.stdout.split("\0").filter((field) => field.startsWith("worktree "))
      .map((field) => resolve(field.slice("worktree ".length)));
    const [root, common, ...unexpected] = working.stdout.trimEnd().split(/\r?\n/);
    if (!common || unexpected.length || !listed.includes(worktree) || await realpath(root) !== worktree ||
        await realpath(common) !== await realpath(base.stdout.trimEnd()) ||
        !sameRoot(identity, await lstat(worktree))) throw new Error();
    return { dev: identity.dev, ino: identity.ino };
  } catch {
    throw new Error("등록된 저장소에 연결된 작업 전용 worktree 경로를 확인해 주세요.");
  }
}

async function persist(repository: Entry): Promise<void> {
  const temporary = join(config, `repository-${randomUUID()}.tmp`);
  try {
    const entries = [...repositories.values()].filter(item => item.state.id !== repository.state.id);
    entries.push(repository);
    const records = entries.map(({ state: { id, path }, remote }) => ({ id, path, remote }));
    const registration = records.length === 1 ? records[0] : { repositories: records };
    await writeFile(temporary, JSON.stringify(registration) + "\n", { flag: "wx", mode: 0o600 });
    await rename(temporary, registrationPath);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function registerRepository(input: string, branch?: string): Promise<{ repository: Entry; existing: boolean }> {
  const path = await repositoryRoot(input);
  const registered = Array.from(repositories.values()).find(item => item.state.path === path);
  if (registered && !branch) return { repository: registered, existing: true };

  const repository = registered ?? repositoryEntry({ id: randomUUID(), path, status: "pending" });
  if (branch) {
    if (repository.syncing) throw new RequestError(409, "현재 저장소의 갱신이 끝난 뒤 기준 브랜치를 지정해 주세요.");
    const url = await git(path, "config", "--get", "remote.origin.url").catch(() => "");
    const name = githubRepository(url);
    if (!name) throw new RequestError(400, "지도용 폴더의 origin에 GitHub 저장소를 지정해 주세요.");
    const updated = { ...repository, remote: { repository: name, branch } };
    await persist(updated);
    repository.remote = updated.remote;
    if (registered) {
      void refreshRemote(repository).catch(error => setRemoteError(repository, error));
      return { repository, existing: true };
    }
  } else await persist(repository);
  repositories.set(repository.state.id, repository);
  currentFlow?.catalogChanged();
  return { repository, existing: false };
}

const listeners = new Set<ServerResponse>();
function emitEvent(event: string, data: unknown = {}): void {
  const message = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const listener of listeners) listener.write(message);
}

function emit(state: RepositoryState): void {
  emitEvent("repository", { id: state.id, status: state.status });
  currentFlow?.repositoryChanged(state.id);
}

const chatEnabled = process.argv.slice(2).includes("--codex-chat");
const independentChat = chatEnabled && independentCodexSupported;
const chats = chatEnabled && !independentChat
  ? new ChatService(project, (target, all, completion) => emitEvent("chat", { taskId: target?.id ?? null, all, completion })) : undefined;
let tasks: TaskCatalog | undefined;
let tasksError: string | undefined;
let currentFlow: Awaited<ReturnType<typeof openCurrentFlow>> | undefined;
let currentFlowError: string | undefined;
let projectFlow: Awaited<ReturnType<typeof watchProjectFlow>> | undefined;
const validFlowView = (id: unknown): id is string => typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id);
const preparation = workspacePreparation(config, id => repositories.get(id)?.state.path, async (repository, ...args) => {
  const { stdout } = await execGit("git", ["-c", "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"),
    "-c", "submodule.recurse=false", "-C", repository, ...args], {
    ...gitOptions, timeout: 60_000, env: { ...gitOptions.env, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" },
  });
  return stdout.trim();
}, verifyWorktree, task => emitEvent("task-preparation", { task }));
const completion = remoteCompletion(config, () => tasks, {
  remote: id => repositories.get(id)?.remote,
  sync: refreshForCompletion,
  current: async (id, published) => {
    const entry = repositories.get(id);
    return !!entry?.remote && entry.database?.publication === published.publication &&
      entry.database?.commit === published.tip && await cleanBranch(entry.state.path, entry.remote).catch(() => "") === published.tip;
  },
  cleanup: preparation.inspectCleanup,
  remove: preparation.removePrepared,
  changed: (key, id) => emitEvent("remote-completion", { key, id }),
});

const quietMilliseconds = 300;
const maximumCollectionMilliseconds = 2_000;
const watchRetryDelays = [500, 1_000, 2_000, 4_000];
const rootUnavailable = "등록된 저장소 폴더가 원래 위치에 있는지 확인해 주세요.";
const watchUnavailable = "저장소 파일 감시에 오류가 발생했습니다. 경로와 접근 권한을 확인해 주세요.";

function schedule(repository: Entry): void {
  clearTimeout(repository.timer);
  if (repository.active || repository.syncing || stopping) return;
  if (repository.state.watch?.status === "interrupted") {
    if (repository.state.status !== "failed") {
      repository.timer = setTimeout(() => begin(repository), watchRetryDelays[repository.watchAttempts]);
    }
    return;
  }
  const batch = repository.pending;
  if (!batch) return;
  const deadline = Math.min(batch.last + quietMilliseconds, batch.first + maximumCollectionMilliseconds);
  repository.timer = setTimeout(() => {
    repository.pending = undefined;
    begin(repository, batch);
  }, Math.max(0, deadline - performance.now()));
}

function recordChange(repository: Entry, path: string): void {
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
  repository.watchAttempts = 0;
  repository.pending = undefined;
  repository.unapplied.clear();
  repository.state = { ...repository.state, status: "pending", error: undefined, watch: { status: "interrupted", reason } };
  void closeWatcher(repository);
  emit(repository.state);
  schedule(repository);
}

async function watchRootIdentity(root: string): Promise<{ dev: number; ino: number }> {
  const info = await lstat(root).catch(() => undefined);
  if (!info?.isDirectory() || await realpath(root).catch(() => undefined) !== root) throw new Error(rootUnavailable);
  return { dev: info.dev, ino: info.ino };
}

function sameRoot(a: { dev: number; ino: number }, b: { dev: number; ino: number }): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

async function startWatcher(repository: Entry): Promise<void> {
  const root = repository.state.path;
  const identity = await watchRootIdentity(root);
  if (repository.rootIdentity && !sameRoot(identity, repository.rootIdentity)) {
    throw new Error("등록된 위치에 다른 폴더가 있습니다. 원래 저장소 폴더를 복원해 주세요.");
  }
  shutdown.signal.throwIfAborted();
  const files = watch(root, {
    persistent: true, ignoreInitial: true, followSymlinks: false,
    ignored: (path) => isProtected(root, path),
  });
  let parent: DirectoryWatcher | undefined;
  const watcher = {
    async close() {
      parent?.close();
      await files.close();
    },
  };
  repository.watcher = watcher;
  let ready = false;
  let abortReady: () => void;
  try {
    await new Promise<void>((resolveReady, reject) => {
      abortReady = () => reject(shutdown.signal.reason);
      shutdown.signal.addEventListener("abort", abortReady, { once: true });
      const unavailable = (reason: string) => {
        if (stopping || repository.watcher !== watcher) return;
        if (ready) interruptWatcher(repository, reason);
        else reject(new Error(reason));
      };
      files.on("error", () => unavailable(watchUnavailable));
      files.on("all", (event, filename) => {
        if (stopping || repository.watcher !== watcher) return;
        const path = relative(root, filename).split(sep).join("/");
        if (!path && event === "unlinkDir") unavailable(rootUnavailable);
        if (!path || path === ".." || path.startsWith("../")) return;
        const rulesChanged = basename(path) === ".gitignore" || path === ".worldmapignore";
        if (rulesChanged) repository.ruleRevision++;
        if (rulesChanged || isAnalyzedSource(path) || event === "addDir" || event === "unlinkDir") recordChange(repository, path);
      });
      files.once("ready", () => {
        void watchRootIdentity(root).then((current) => {
          if (!sameRoot(identity, current)) throw new Error(rootUnavailable);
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
    repository.rootIdentity = identity;
    ready = true;
  } finally {
    shutdown.signal.removeEventListener("abort", abortReady!);
  }
}

async function prepareWatcher(repository: Entry): Promise<boolean> {
  if (repository.watcher) return true;
  try {
    await repository.watcherClosing;
    if (stopping) return false;
    await startWatcher(repository);
    return true;
  } catch (error) {
    await closeWatcher(repository);
    if (stopping) return false;
    repository.pending = undefined;
    if (repository.state.watch?.status === "interrupted" && ++repository.watchAttempts < watchRetryDelays.length) return false;
    const reason = (error as Error).message;
    repository.state = { ...repository.state, status: "failed", error: repository.state.watch
      ? `${reason} 문제가 해결되면 다시 시도해 주세요.` : reason };
    emit(repository.state);
    return false;
  }
}

async function runAnalysis(request: AnalysisRequest, cancellation?: AbortSignal): Promise<Extract<AnalysisResult, { ok: true }>> {
  const signal = cancellation ? AbortSignal.any([shutdown.signal, cancellation]) : shutdown.signal;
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
  const paths = new Set([...repository.unapplied, ...(batch?.paths ?? [])]);
  repository.unapplied.clear();
  const generation = repository.watchGeneration;
  const canPublish = () => !stopping && generation === repository.watchGeneration;
  const run = async () => {
    const analysisId = randomUUID();
    const dir = join(work, analysisId);
    try {
      if (!await prepareWatcher(repository) || !canPublish()) return;
      const recovering = Boolean(repository.state.watch);
      if (recovering) repository.pending = undefined;
      const ruleRevision = repository.ruleRevision;
      const previous = repository.database;
      repository.state = { ...repository.state, status: "analyzing", error: undefined,
        watch: recovering ? { status: "recovering" } : undefined };
      emit(repository.state);
      await mkdir(dir);
      const databasePath = join(dir, "graph.lbug");
      const target = { analysisId, sourcePath: repository.state.path, databasePath };
      let request: Exclude<AnalysisRequest, { mode: "implementation" | "source" }> = { ...target, mode: "initial" };
      if (previous) request = recovering || commit
        ? { ...target, mode: "recover", baseDatabasePath: previous.path }
        : { ...target, mode: "update", baseDatabasePath: previous.path, changedPaths: [...paths] };
      const result = await runAnalysis(request);
      if (!("changed" in result)) throw new Error("기본 그래프 분석 응답을 확인해 주세요.");
      const graph = result.changed && canPublish() ? await readGraph(databasePath) : undefined;
      if (!canPublish()) {
        await rm(dir, { recursive: true, force: true });
        return;
      }
      if (commit && (!repository.remote || await cleanBranch(repository.state.path, repository.remote) !== commit)) {
        throw new Error("지도 분석 중 로컬 코드가 바뀌었습니다. 다음 갱신에서 다시 확인합니다.");
      }
      if (ruleRevision !== repository.ruleRevision) {
        // 규칙 변경 뒤에는 기존 승인 범위로 만든 결과의 공개를 보류한다.
        for (const path of paths) recordChange(repository, path);
        await rm(dir, { recursive: true, force: true });
        return;
      }
      if (graph) {
        const http = graph.http ?? [];
        const nextConnections = matchHttp(Array.from(repositories.values(), (item) => ({
          id: item.state.id, facts: item === repository ? http : item.database?.http ?? [],
        })));
        repository.database = { publication: analysisId, commit, flowBasis: result.flowBasis, flowBases: result.flowBases,
          path: databasePath, http, requests: Promise.resolve() };
        connections = nextConnections;
        if (previous) retire(previous);
      } else {
        await rm(dir, { recursive: true, force: true });
      }
      repository.state = { ...repository.state, status: "ready", watch: undefined };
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
    schedule(repository);
  });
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
    repository.syncing = undefined;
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

async function readImplementation(repository: Entry, target: string | Pick<ProjectFlowLocation, "file" | "declaration">,
  publication?: string, signal?: AbortSignal): Promise<PublishedImplementation> {
  const { database, rootIdentity } = repository;
  const changed = () => new RequestError(409, "소스 또는 공개본이 바뀌었습니다. 새 분석 결과에서 상세를 확인해 주세요.");
  if (!database || (publication && database.publication !== publication) || !rootIdentity || repository.state.watch) throw changed();
  const result = await readPublished(database, databasePath => runAnalysis({
    target, databasePath, analysisId: randomUUID(), mode: "implementation", sourcePath: repository.state.path, rootIdentity,
  }, signal));
  if (!("implementation" in result) || !result.implementation || repository.database !== database || repository.state.watch) throw changed();
  if (result.implementation === "missing" || !result.node) {
    throw new RequestError(404, "공개본에서 분석할 함수의 구현을 하나로 확인할 수 없습니다.");
  }
  const flowBasis = result.implementation.path && flowBasisForFile(database, result.implementation.path);
  if (!flowBasis) throw changed();
  return { publication: database.publication, flowBasis, node: result.node, diagram: result.implementation };
}

async function readGroup(): Promise<GroupView> {
  // 조회를 시작할 때 공개된 그래프와 연결을 함께 잡아 두고 각 DB의 읽기를 등록한다.
  const currentConnections = connections;
  const reads = Array.from(repositories.values(), async ({ state, database }) => ({
    repository: state,
    publication: database?.publication,
    graph: database ? await readPublished(database, readGraph) : null,
  }));
  const published = await Promise.all(reads);
  const firebaseCandidates = matchFirebaseCallables(published);
  return { repositories: published, connections: currentConnections,
    ...(firebaseCandidates.length ? { firebaseCandidates } : {}) };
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

async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.headers.host !== new URL(origin).host) throw new RequestError(403, "이 World Map의 로컬 주소로 접속해 주세요.");
  response.setHeader("X-World-Map-Project", projectId);
  const expectedProject = request.headers["x-world-map-project"];
  if (expectedProject !== undefined && expectedProject !== projectId) {
    throw new RequestError(409, "기존 탭과 같은 프로젝트에서 World Map을 실행해 주세요.");
  }
  if (request.method === "POST" && request.headers.origin !== origin) {
    throw new RequestError(403, "World Map 화면에서 요청해 주세요.");
  }
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Content-Security-Policy", `default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'${independentChat ? "; connect-src 'self' http://127.0.0.1:*" : ""}`);
  const url = new URL(request.url ?? "/", origin);
  const route = url.pathname;
  const repositoryId = url.searchParams.get("repository");
  const entry = repositoryId === null ? repositories.values().next().value : repositories.get(repositoryId);
  if (route === "/api/task-completion" && (request.method === "GET" || request.method === "POST")) {
    const key = url.searchParams.get("task");
    const id = url.searchParams.get("id");
    const token = url.searchParams.get("request");
    if (!key || !id || !validCompletionRequest(token) || !chatEnabled) {
      throw new RequestError(400, "마무리할 작업과 요청을 확인해 주세요.");
    }
    if (request.method === "GET") {
      const state = await completion.view(key, id, token);
      json(response, state ? 200 : 404, state ?? {});
    } else {
      const { action, remote } = await readJsonInput(request);
      if (action === "prepare") completion.prepare(key, id, token);
      else if (action === "cancel") completion.cancel(key, id, token);
      else if (action === "start") completion.start(key, id, token);
      else if (action === "finish" && typeof remote === "boolean") await completion.arm(key, id, token, remote);
      else if (action === "resume") {
        json(response, 200, { request: await completion.resume(key, id, token) });
        return;
      } else throw new RequestError(400, "작업 마무리 요청을 확인해 주세요.");
      json(response, 200, {});
    }
    return;
  }
  if (route === "/api/task-preparation" && (request.method === "GET" || request.method === "POST")) {
    const key = url.searchParams.get("task");
    const id = url.searchParams.get("id");
    if (!tasks || !key || !id) throw new RequestError(400, "진행 중 작업을 다시 선택해 주세요.");
    const getPlan = () => tasks!.preparation(key, id);
    const plan = await getPlan().catch(error => { throw new RequestError(409, (error as Error).message); });
    if (request.method === "GET") json(response, 200, await preparation.view(plan));
    else {
      const { planVersion } = await readJsonInput(request);
      if (typeof planVersion !== "string" || !/^[a-f0-9]{64}$/.test(planVersion)) {
        throw new RequestError(400, "최신 계획을 확인한 뒤 승인해 주세요.");
      }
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
        response.end(content.toString().replace('data-project=""', `data-project="${projectId}"`)
          .replace('data-chat-enabled="false"', `data-chat-enabled="${chatEnabled}"`)
          .replace('data-chat-independent="false"', `data-chat-independent="${independentChat}"`));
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
      const view = url.searchParams.get("flowView");
      if (view !== null && !validFlowView(view)) throw new RequestError(400, "작업 화면을 다시 열어 주세요.");
      const disconnectFlow = view ? currentFlow?.connect(view) : undefined;
      response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      listeners.add(response);
      response.write(`event: worldmap\ndata: ${projectId}:${runId}\n\n`);
      const heartbeat = setInterval(() => response.write(": heartbeat\n\n"), 15_000);
      response.once("close", () => { clearInterval(heartbeat); listeners.delete(response); disconnectFlow?.(); });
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
      json(response, 200, { publication, node, ...result.source } satisfies PublishedSource);
      return;
    }
    if (route === "/api/implementation") {
      const node = url.searchParams.get("node");
      const publication = url.searchParams.get("publication");
      const file = url.searchParams.get("file");
      const declaration = url.searchParams.get("declaration");
      if (!repositoryId || (node ? !publication || node.length > 8192 : !file || !declaration || declaration.length > 8192)) {
        throw new RequestError(400, "지도에서 저장소와 함수 노드를 다시 선택해 주세요.");
      }
      if (!entry) throw new RequestError(404, "선택한 저장소를 찾을 수 없습니다.");
      try {
        const target = node || { file: relativePath(file, "파일"), declaration: declaration! };
        json(response, 200, await readImplementation(entry, target, publication ?? undefined));
      } catch (error) {
        if (error instanceof RequestError) throw error;
        throw new RequestError(422, (error as Error).message);
      }
      return;
    }
    if (route === "/api/project-flow") {
      const node = url.searchParams.get("node");
      const publication = url.searchParams.get("publication");
      const direct = repositoryId !== null || node !== null || publication !== null;
      if (direct && (!repositoryId || !node || !publication || node.length > 8192)) {
        throw new RequestError(400, "저장소와 검색 결과를 다시 선택해 주세요.");
      }
      const current = direct ? undefined : projectFlow?.view();
      const location = current?.location;
      const target = node ?? (location && { file: location.file, declaration: location.declaration });
      if (!target) {
        json(response, 200, { request: current?.request, error: current?.error });
        return;
      }
      const requestId = current?.request;
      const repository = repositories.get(repositoryId ?? location?.repository ?? "");
      const database = repository?.database;
      const rootIdentity = repository?.rootIdentity;
      if (!repository) {
        json(response, 200, { request: requestId, error: "그래프 요청에 지정된 등록 저장소를 찾을 수 없습니다." });
        return;
      }
      if (direct && database?.publication !== publication) {
        throw new RequestError(409, "공개본이 바뀌었습니다. 최신 검색 결과를 확인해 주세요.");
      }
      if (!database || !rootIdentity || repository.state.watch) {
        const status = repository.state.status;
        const waiting = status === "pending" || status === "analyzing" || repository.state.watch?.status === "recovering";
        json(response, 200, waiting ? { request: requestId, pending: true } : {
          request: requestId, error: "저장소의 최신 그래프가 준비된 뒤 확인해 주세요.",
        });
        return;
      }
      const base = { request: requestId, repository: repository.state.id, publication: database.publication };
      try {
        const result = await readPublished(database, databasePath => runAnalysis({
          target, databasePath,
          analysisId: randomUUID(), mode: "implementation", sourcePath: repository.state.path, rootIdentity,
        }));
        if ((!direct && current !== projectFlow?.view()) || database !== repository.database || repository.state.watch ||
            !("implementation" in result) || result.implementation === null) {
          throw new RequestError(409, "그래프 요청 또는 공개본이 바뀌었습니다.");
        }
        if (result.implementation === "missing") {
          json(response, 200, { ...base, error: "현재 공개본에서 그래프의 시작 함수를 하나로 확인할 수 없습니다." });
          return;
        }
        const overview = projectKeyFlow(result.implementation);
        json(response, 200, { ...base, node: result.node, ...overview });
      } catch (error) {
        if (error instanceof RequestError) throw error;
        json(response, 200, { ...base, error: (error as Error).message });
      }
      return;
    }
    if (route === "/api/tasks") {
      json(response, 200, tasks?.list() ?? { tasks: [], revision: 0, error: tasksError });
      return;
    }
    if (route === "/api/task") {
      const task = url.searchParams.get("task");
      const phase = url.searchParams.get("phase");
      const revision = url.searchParams.get("revision");
      if (!task || !phase || !revision || !/^\d+$/.test(revision)) {
        throw new RequestError(400, "최신 작업 목록에서 작업과 세부 계획을 선택해 주세요.");
      }
      json(response, 200, tasks?.preview(task, phase, Number(revision)) ?? { preview: null, error: tasksError });
      return;
    }
    if (route === "/api/current-flow") {
      const view = url.searchParams.get("view");
      if (view !== null && !validFlowView(view)) throw new RequestError(400, "작업 화면을 다시 열어 주세요.");
      json(response, 200, currentFlow?.view(view ?? undefined) ?? { location: null, error: currentFlowError });
      return;
    }
  }
  if (request.method === "POST" && route === "/api/current-flow") {
    const { view, revision, task, phase, compare } = await readJsonInput(request);
    if (!validFlowView(view) || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0 ||
        (task !== null && (typeof task !== "string" || !task.trim())) ||
        (phase !== undefined && typeof phase !== "string") || (compare !== undefined && typeof compare !== "boolean")) {
      throw new RequestError(400, "보고 있는 작업과 보기 선택을 확인해 주세요.");
    }
    currentFlow?.select(view, revision, typeof task === "string" ? { task, phase, compare } : undefined);
    json(response, 200, currentFlow?.view(view) ?? { location: null, error: currentFlowError });
    return;
  }
  if (route === "/api/chat" && (request.method === "GET" || request.method === "POST")) {
    if (!chats) throw new RequestError(404, "이 실행에서 Codex 대화가 열려 있지 않습니다.");
    await handleChatRequest(chats, tasks?.chatTarget, url, request, response);
    return;
  }
  if (request.method === "POST" && route === "/api/chat-connection") {
    if (!independentChat) throw new RequestError(404, "독립 대화 연결을 사용할 수 없습니다.");
    try {
      const connection = await connectChatServer(project, origin, tasks?.root, shutdown.signal);
      json(response, 200, connection);
    } catch {
      throw new RequestError(503, "AI 대화 서버에 연결할 수 없습니다. 연결 상태를 확인해 주세요.");
    }
    return;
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
  if (request.method === "POST" && route === "/api/retry" && entry?.state.status === "failed") {
    const repository = entry;
    repository.watchAttempts = 0;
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

await loadRegistration();
projectFlow = await watchProjectFlow(config, () => emitEvent("project-flow")).catch(() => {
  console.error("프로젝트 그래프 요청 파일을 감시할 수 없습니다.");
  return undefined;
});
try {
  tasks = await openTaskCatalog(project, config, process.argv.slice(2), () => {
    emitEvent("tasks");
    currentFlow?.catalogChanged();
  });
} catch (error) {
  tasksError = `작업 폴더를 열 수 없습니다. ${(error as Error).message}`;
}
if (tasks) {
  try {
    currentFlow = await openCurrentFlow(
      config, tasks, (id, file) => {
        const entry = repositories.get(id);
        if (!entry) return;
        const database = entry.state.watch ? undefined : entry.database;
        return { basis: flowBasisForFile(database, file), publication: database?.publication,
          waiting: !database && (entry.state.status === "pending" || entry.state.status === "analyzing" || entry.state.watch?.status === "recovering") };
      }, async (id, publication, target, signal) => {
        const entry = repositories.get(id);
        if (!entry) return;
        try {
          return (await readImplementation(entry, target, publication, signal)).diagram;
        } catch (error) {
          if (!(error instanceof RequestError) || (error.status !== 404 && error.status !== 409)) throw error;
        }
      }, () => emitEvent("current-flow"),
    );
  } catch {
    currentFlowError = "현재 흐름의 조회 파일을 감시할 수 없습니다. 설정 폴더를 확인해 주세요.";
  }
}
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
  for (const repository of repositories.values()) clearTimeout(repository.timer);
  shutdown.abort();
  chats?.close();
  for (const listener of listeners) listener.end();
  server.close();
  server.closeAllConnections();
  const timer = setTimeout(() => {
    for (const child of activeChildren) child.kill("SIGKILL");
    for (const repository of repositories.values()) void closeWatcher(repository);
  }, 60_000);
  timer.unref();
  try {
    await Promise.all([preparation.close(), completion.close(), ...Array.from(repositories.values(), repository => repository.syncing?.catch(() => {}))]);
    await Promise.all([tasks?.close(), currentFlow?.close(), projectFlow?.close(),
      ...Array.from(repositories.values(), (repository) => repository.active)]);
  } finally {
    clearTimeout(timer);
    await Promise.all(Array.from(repositories.values(), async (repository) => {
      await closeWatcher(repository);
      await repository.database?.requests;
    }));
    await Promise.all(retiring);
    await rm(work, { recursive: true, force: true });
  }
}
async function start(): Promise<void> {
  if (registerCurrentRepository && repositories.size === 0) await registerRepository(".");
  const preferred = await previousPort();
  if (stopping) return;
  const port = await listen(preferred).catch((error: NodeJS.ErrnoException) => {
    if (stopping || error.code !== "EADDRINUSE" || !preferred) throw error;
    console.error(`이전 World Map 주소 http://127.0.0.1:${preferred}를 사용 중입니다. 아래의 새 주소에서 열어 주세요.`);
    return listen(0);
  });
  origin = `http://127.0.0.1:${port}`;
  if (port !== preferred) {
    try {
      const temporary = join(work, "browser-port");
      await writeFile(temporary, `${port}\n`, { flag: "wx", mode: 0o600 });
      await rename(temporary, portPath);
    } catch {
      console.error("접속 주소를 저장할 수 없습니다. 다음 실행에서 새 주소를 확인해 주세요.");
    }
  }
  if (!stopping) {
    console.log(`World Map ${origin}`);
    for (const repository of repositories.values()) {
      begin(repository);
      if (repository.remote) void refreshRemote(repository).catch(error => setRemoteError(repository, error));
    }
    if (registerCurrentRepository) {
      const [program, args] = process.platform === "darwin" ? ["open", [origin]]
        : process.platform === "win32" ? ["rundll32.exe", ["url.dll,FileProtocolHandler", origin]]
          : ["xdg-open", [origin]];
      execFile(program, args, { timeout: 3_000 }, (error) => {
        if (error && !stopping) console.error("기본 브라우저를 열 수 없습니다. 터미널에 표시된 주소를 직접 여세요.");
      });
    }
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
