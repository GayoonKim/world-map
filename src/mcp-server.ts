import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { JsonSchemaType } from "@modelcontextprotocol/sdk/validation/types.js";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { readFinish, readFinishFile, writeFinishFile, finishKey, withFinishLock, type FinishRecord } from "./finish-record.js";
import { executeFinishPr } from "./finish-pr.js";
import { phaseVerification, requirePhaseVerification } from "./local-pr-verification.js";
import { RequestError } from "./local-http.js";
import { mapViewLeaseMilliseconds, worldMapTools, type MapOperation, type MapSelection, type MapTaskProgress, type MapViewSnapshot, type McpApprovalMode, type LocalClosureKind } from "./mcp-contract.js";
import { createTaskPlan, type CompletionPlan, type PreparationPlan, type TaskCatalog } from "./tasks.js";
import { phaseLocations, selectedChecks } from "./mcp-contract.js";
import type { WorkspacePreparationView } from "./plan.js";
import { currentPull, matchesPull, pullKey, type CurrentPull, type ReviewBasis } from "./pr-review.js";
import { git, type MergedPull, type RemoteBranch } from "./remote-sync.js";
import type { PullRequestReference } from "./plan.js";
import { phaseIntegration } from "./pr-integration.js";
import { pullPollingMilliseconds } from "./pull-query-budget.js";
import { remoteRepositoryUrl } from "./mcp-repository.js";
import { isLocalClosure, type LocalClosureInput } from "./local-task-closure.js";
import type { PreparationBases } from "./workspace-preparation.js";

const linkLife = 5 * 60_000;
const approvalLife = 10 * 60_000;
const viewLife = 30 * 24 * 60 * 60_000;
const idPattern = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const tokenPattern = /^[a-f0-9]{64}$/;

type ToolInput = Record<string, unknown>;
type Repository = { id: string; name: string; publication?: string; remote?: { repository: string; branch: string } };
type View = { credential: string; selection: MapSelection; selectionRevision: number; touched: number; flow?: ToolInput; flowOperationId?: string };
type Link = { id: string; client: string; requestId: string; targetView?: string; viewId?: string; connected: boolean; expiry: number; run: string; approvalMode?: McpApprovalMode };
type Operation = MapOperation & { viewId: string; connectionId: string; requestId: string; fingerprint: string;
  selectionRevision: number; input: ToolInput; touched: number };
type State = { views: Record<string, View>; links: Link[]; operations: Operation[] };
type RunPreparation = (plan: PreparationPlan, latest: () => Promise<PreparationPlan>,
  approveBases?: () => Promise<PreparationBases | undefined>) => Promise<WorkspacePreparationView>;
type NamedPreparation = Awaited<ReturnType<TaskCatalog["namedPreparation"]>>;
type PreparationRemote = { id: string; remote: RemoteBranch; commits: string[] };
type PhaseRead = { fingerprint: string; remotes: PreparationRemote[] };
type PhaseCandidate = { connectionId: string; taskId: string; phaseId: string; key: string; planVersion: string; fingerprint: string;
  bases?: PreparationBases; branches: Record<string, RemoteBranch>; expiresAt: number };
type Dependencies = {
  catalog(): TaskCatalog | undefined;
  ensureProjectMap(): Promise<void>;
  repositories(): Repository[];
  addRepository(url: string): Promise<Record<string, unknown>>;
  prepare: RunPreparation;
  prepared(plan: PreparationPlan): Promise<WorkspacePreparationView>;
  pinnedBases(plan: PreparationPlan): Promise<PreparationBases | undefined>;
  checkPreparationRemote(id: string, remote: RemoteBranch, commits: readonly string[], approvedBase?: string): Promise<string>;
  busy(plan: PreparationPlan): Promise<boolean>;
  closeLocal(kind: LocalClosureKind, operationId: string, input: LocalClosureInput): Promise<Record<string, unknown>>;
  pendingPull(ref: PullRequestReference, branch: string): Promise<MergedPull | undefined>;
  readCleanup(key: string, taskId: string, phases: string[]): Promise<{
    cleanupVersion: string; phaseId?: string; state: string; merged: { repositoryId: string; commit: string }[];
  }[]>;
  resumeCleanup(key: string, taskId: string, phaseId: string | undefined, version: string, operationId: string):
    Promise<Record<string, unknown>>;
  changed(viewId: string): void;
};

const ajv = new AjvJsonSchemaValidator();
const validators = new Map(worldMapTools.map(tool => [
  tool.name, ajv.getValidator<ToolInput>(tool.inputSchema as JsonSchemaType),
]));
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

function exact(left: string, right: string) {
  return left.length === right.length && timingSafeEqual(Buffer.from(digest(left), "hex"), Buffer.from(digest(right), "hex"));
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item as unknown;
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)));
  });
}

function record(value: unknown): ToolInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RequestError(400, "World Map 요청 형식을 확인해 주세요.");
  return value as ToolInput;
}

function required(value: unknown, pattern: RegExp) {
  if (typeof value !== "string" || !pattern.test(value)) throw new RequestError(400, "World Map 연결 요청을 확인해 주세요.");
  return value;
}

function failure(message: string): never { throw new RequestError(409, message); }
function safeError(error: unknown) {
  return error instanceof Error && !("code" in error) ? error.message : "World Map 작업 요청을 처리할 수 없습니다. 프로젝트와 권한을 확인해 주세요.";
}

function selectionFrom(value: unknown): MapSelection {
  if (value === null) return null;
  const item = record(value);
  const taskId = required(item.taskId, /^.{1,180}$/u);
  const phaseId = item.phaseId === undefined ? undefined : required(item.phaseId, /^.{1,180}$/u);
  const repositoryId = item.repositoryId === undefined ? undefined : required(item.repositoryId, /^.{0,180}$/u);
  if (repositoryId !== undefined && !phaseId) throw new RequestError(400, "저장소 위치와 세부 계획을 함께 지정해 주세요.");
  if (item.pr === undefined) return { taskId, phaseId, repositoryId };
  const pr = record(item.pr);
  const repository = required(pr.repository, /^[a-z0-9-]+\/[a-z0-9_.-]+$/i);
  if (!Number.isSafeInteger(pr.number) || Number(pr.number) < 1) throw new RequestError(400, "선택한 PR 번호를 확인해 주세요.");
  return { taskId, phaseId, repositoryId, pr: { repository: repository.toLowerCase(), number: Number(pr.number) } };
}

function viewOf(operation: Operation): MapOperation {
  const { operationId, kind, status, title, details, expiresAt, approvalMode, result, error } = operation;
  return { operationId, kind, status, title, details, expiresAt, approvalMode, result, error };
}

async function ownProject(config: string) {
  let release!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const held = withFinishLock(config, finishKey("world-map:mcp-server"), async () => {
    await new Promise<void>(resolve => { release = resolve; entered(); });
  });
  await Promise.race([ready, held]);
  return async () => { release(); await held; };
}

export async function createMcp(project: string, config: string, runId: string, dependencies: Dependencies) {
  const release = await ownProject(config);
  try {
    const directory = join(config, "mcp");
    await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    if (await realpath(directory) !== directory) throw new Error("World Map 연결 기록 폴더를 확인해 주세요.");
    const path = join(directory, "views.json");
    const state = await readFinishFile<State>(path, 32 * 1024 * 1024) ?? { views: {}, links: [], operations: [] };
    return manageMcp(project, directory, path, runId, state, dependencies, release);
  } catch (error) {
    await release();
    throw error;
  }
}

function manageMcp(project: string, directory: string, path: string, runId: string, state: State, dependencies: Dependencies,
  release: () => Promise<void>) {
  const secret = randomBytes(32).toString("hex");
  const leases = new Map<string, { documentId: string; expiresAt: number }>();
  const jobs = new Map<string, Promise<void>>();
  const pullReads = new Map<string, { until: number; result: Promise<CurrentPull> }>();
  const config = join(project, ".worldmap");
  let writes = Promise.resolve();
  let stopping = false;
  let origin = "";
  const now = Date.now();
  for (const [id, view] of Object.entries(state.views)) {
    if (now - view.touched > viewLife && !state.operations.some(op => op.viewId === id && op.status === "running")) delete state.views[id];
  }
  state.links = state.links.filter(link => link.viewId && state.views[link.viewId]);
  state.operations = state.operations.filter(op => state.views[op.viewId] && (op.status === "running" || now - op.touched <= viewLife));

  function save() {
    const snapshot = structuredClone(state);
    writes = writes.catch(() => {}).then(() => writeFinishFile(path, snapshot));
    return writes;
  }

  function catalog() {
    const current = dependencies.catalog();
    if (!current) return failure("World Map의 작업 폴더를 열 수 없습니다.");
    return current;
  }

  function tabUrl(viewId: string, token?: string) {
    const url = new URL(origin);
    url.hash = new URLSearchParams(token ? { wmView: viewId, wmConnect: token } : { wmView: viewId }).toString();
    return url.toString();
  }

  const linkToken = (id: string) => createHmac("sha256", secret).update(id).digest("hex");
  const alreadyConnected = (viewId: string) => state.links.some(link => link.connected && link.viewId === viewId);

  async function openResult(link: Link) {
    if (!link.connected && (link.run !== runId || link.expiry <= Date.now())) {
      return { connectionId: link.id, status: "expired" };
    }
    await dependencies.ensureProjectMap();
    if (link.connected && link.viewId) {
      await writes;
      return { connectionId: link.id, viewId: link.viewId, status: "connected", url: tabUrl(link.viewId),
        active: (leases.get(link.viewId)?.expiresAt ?? 0) > Date.now() };
    }
    return { connectionId: link.id, viewId: link.viewId, status: "awaiting_tab",
      url: tabUrl(link.viewId ?? "", linkToken(link.id)), expiresAt: link.expiry };
  }

  function connection(input: ToolInput) {
    const link = state.links.find(item => item.id === input.connectionId && item.connected);
    const view = link?.viewId && state.views[link.viewId];
    if (!link?.viewId || !view) return failure("World Map 탭을 먼저 연결해 주세요.");
    return { link, view, viewId: link.viewId };
  }

  function selectionVersion(view: View, revision: unknown) {
    if (view.selectionRevision !== revision) return failure("World Map 탭의 선택이 바뀌었습니다. 현재 선택을 다시 읽어 주세요.");
  }

  function selected(view: View) {
    if (!view.selection) return failure("진행 중 작업을 World Map 탭에서 선택해 주세요.");
    const list = catalog().list();
    const item = list.tasks.find(item => item.id === view.selection?.taskId && !item.error);
    if (!item || !item.id) return failure("진행 중 작업을 다시 선택해 주세요.");
    const context = catalog().taskContext(item.key, item.id, view.selection.phaseId);
    if (!context) return failure("최신 작업과 단계를 확인해 주세요.");
    if (view.selection.phaseId) {
      const phase = item.phases.find(phase => phase.id === view.selection?.phaseId);
      if (!phase) return failure("최신 작업과 단계를 확인해 주세요.");
      const locations = phaseLocations(phase, new Set(dependencies.repositories().map(repo => repo.id)));
      const location = view.selection.repositoryId;
      if (location === undefined ? locations.size !== 1 : !locations.has(location)) {
        return failure("세부 계획의 저장소 위치가 바뀌었습니다. 진행 중 작업에서 다시 선택해 주세요.");
      }
    }
    return { list, item, taskId: item.id, context, selection: view.selection };
  }

  function readTask(view: View) {
    const result = { selectionRevision: view.selectionRevision, repositories: dependencies.repositories() };
    if (!view.selection) return { ...result, selected: null };
    const { list, item, taskId, context, selection } = selected(view);
    const preview = catalog().preview(item.key, list.revision);
    if (preview.stale || !preview.review) return failure(preview.error ?? "현재 계획을 다시 확인해 주세요.");
    return { ...result, selected: {
      task: { key: item.key, id: taskId, title: item.title, folder: context.folder },
      scope: selection.phaseId ? "phase" : "task", phaseId: selection.phaseId, repositoryId: selection.repositoryId,
      planVersion: selection.phaseId ? context.phaseVersions?.get(selection.phaseId) : context.planVersion,
      schemaVersion: preview.schemaVersion, review: preview.review, phases: preview.phases, jointChecks: selectedChecks(preview, selection.phaseId),
      linkedPulls: catalog().linkedPulls(item.key, taskId, selection.phaseId),
      phase: preview.phases?.find(phase => phase.id === selection.phaseId), delivery: context.delivery ?? "shared",
    } };
  }

  async function readPull(view: View, input: ToolInput) {
    const revision = view.selectionRevision;
    const { list, item, taskId, context, selection } = selected(view);
    const given = input.pr as { repository: string; number: number } | undefined;
    const chosen = given ?? selection.pr;
    if (!chosen) return { selected: null, selectionRevision: revision };
    const ref = { ...chosen, repository: chosen.repository.toLowerCase() };
    const assessed = await catalog().review(item.key, taskId, ref);
    const preview = catalog().preview(item.key, list.revision);
    if (preview.stale) return failure("작업 계획이 바뀌었습니다. 다시 선택해 주세요.");
    const review = preview.pullReviews?.find(pull => pull.repository === ref.repository && pull.number === ref.number);
    const phaseId = context.delivery === "separate" ? assessed?.prepared.targets[0]?.phaseId ?? selection.phaseId : undefined;
    const plan = phaseId || context.delivery !== "separate" ? await catalog().completion(item.key, taskId, phaseId).catch(() => undefined) : undefined;
    const linked = plan?.references.some(pull => pull.repository === ref.repository && pull.number === ref.number);
    if (!linked && !review && !assessed) return failure("현재 작업에 연결된 PR과 검토 기록을 확인해 주세요.");
    selectionVersion(view, revision);
    return { selectionRevision: revision, selected: {
      taskId, phaseId, pr: ref, review: review ?? assessed?.review ?? null,
      finishTarget: linked && assessed?.review.status === "pass" ? {
        taskId, phaseId, planVersion: plan!.planVersion, completionVersion: plan!.approvalVersion,
        pr: { ...ref, head: assessed.review.head, base: assessed.review.base, baseRef: assessed.review.baseRef },
      } : null,
    } };
  }

  function phaseBranch(plan: CompletionPlan, ref: PullRequestReference) {
    const branches = new Set(dependencies.repositories().flatMap(repo => repo.remote?.repository === ref.repository &&
      plan.targets.some(target => target.repositoryId === repo.id) ? [repo.remote.branch] : []));
    return branches.size === 1 ? branches.values().next().value : undefined;
  }

  const preparationCandidates = new Map<string, PhaseCandidate>();

  async function preparationScope(named: NamedPreparation): Promise<PhaseRead | undefined> {
    const { plan, prerequisites } = named;
    const registry = dependencies.repositories();
    const targets = new Map<string, PreparationRemote>();
    const requireRemote = (id: string) => {
      const remote = registry.find(repo => repo.id === id)?.remote;
      if (!remote) return failure("후속 작업의 저장소와 대상 브랜치를 지도 갱신 대상으로 등록해 주세요.");
      const current = targets.get(id) ?? { id, remote, commits: [] };
      targets.set(id, current);
    };
    const scope = [];
    if (prerequisites.length) {
      const record = await readFinish(config, finishKey(plan.id));
      for (const phaseId of prerequisites) {
        const prior = await catalog().completion(plan.key, plan.id, phaseId).catch(() => undefined);
        if (!prior) return;
        const evidence = phaseIntegration(prior, record, ref => phaseBranch(prior, ref));
        if (evidence.status !== "confirmed") return;
        for (const pull of evidence.confirmed) {
          for (const id of new Set(prior.targets.map(target => target.repositoryId))) {
            const remote = registry.find(repo => repo.id === id)?.remote;
            if (remote?.repository === pull.repository && remote.branch === pull.base) requireRemote(id);
          }
        }
        scope.push({ phaseId, approved: prior.approvalVersion,
          pulls: evidence.confirmed.map(({ repository, number, base, head, merge }) => ({ repository, number, base, head, merge })) });
      }
      for (const target of plan.targets) requireRemote(target.repositoryId);
    }
    const remotes = [...targets.values()].sort((a, b) => a.id.localeCompare(b.id));
    const proofs = scope.flatMap(entry => entry.pulls);
    for (const target of remotes) {
      const commits = proofs.filter(pull => pull.repository === target.remote.repository && pull.base === target.remote.branch);
      target.commits = [...new Set(commits.map(pull => pull.merge))].sort();
    }
    return { fingerprint: digest(canonical({ id: plan.id, key: plan.key, phase: named.phase.id, version: plan.planVersion, scope, remotes })), remotes };
  }

  async function checkPhaseRemote({ remotes }: PhaseRead, pinned?: PreparationBases) {
    return new Map(await Promise.all(remotes.map(async ({ id, remote, commits }) => {
      const approvedBase = pinned && Object.hasOwn(pinned, id) ? pinned[id] : undefined;
      const tip = await dependencies.checkPreparationRemote(id, remote, commits, approvedBase);
      return [id, tip] as const;
    })));
  }

  async function readNamedPreparation(taskId: string, phaseId: string, connectionId: string) {
    const named = await catalog().namedPreparation(taskId, phaseId);
    const { phase, plan, prerequisites } = named;
    const response = { taskId, phaseId, prerequisites, planVersion: plan.planVersion };
    try {
      const scope = await preparationScope(named);
      if (!scope) return { ...response, status: "waiting", reason: "선행 단계의 필수 PR이 모두 승인한 커밋으로 병합됐는지 확인해 주세요." };
      const pinned = scope.remotes.length ? await dependencies.pinnedBases(plan) : undefined;
      if (pinned && plan.targets.some(target => !Object.hasOwn(pinned, target.repositoryId))) {
        return { ...response, status: "blocked", reason: "고정한 기준과 수정할 저장소가 일치하지 않습니다." };
      }
      const tips = await checkPhaseRemote(scope, pinned);
      const bases = scope.remotes.length ? Object.fromEntries(plan.targets.map(target =>
        [target.repositoryId, pinned?.[target.repositoryId] ?? tips.get(target.repositoryId)!])) : undefined;
      const latest = await catalog().namedPreparation(taskId, phaseId, plan.key);
      const latestScope = await preparationScope(latest);
      if (latestScope?.fingerprint !== scope.fingerprint) {
        return { ...response, status: "blocked", reason: "조회 중 계획 또는 선행 PR 근거가 바뀌었습니다. 다시 읽어 주세요." };
      }
      const now = Date.now();
      for (const [id, entry] of preparationCandidates) if (entry.expiresAt <= now) preparationCandidates.delete(id);
      if (preparationCandidates.size >= 128) preparationCandidates.delete(preparationCandidates.keys().next().value!);
      const preparationId = randomUUID();
      const branches = Object.fromEntries(scope.remotes.map(({ id, remote }) => [id, remote]));
      preparationCandidates.set(preparationId, { connectionId, taskId, phaseId, key: plan.key, planVersion: plan.planVersion,
        fingerprint: scope.fingerprint, bases, branches, expiresAt: now + approvalLife });
      return { ...response, status: "ready", title: named.title, phase: phase.title,
        worktrees: plan.targets.map(({ repositoryId, path, baseCommit }) => {
          const remote = branches[repositoryId];
          return { repositoryId, path, baseCommit: bases?.[repositoryId] ?? baseCommit,
            ...(remote ? { repository: remote.repository, baseBranch: remote.branch } : {}) };
        }),
        prepareTarget: { target: "phase", taskId, phaseId, planVersion: plan.planVersion, preparationId } };
    } catch (error) {
      return { ...response, status: "blocked", reason: safeError(error) };
    }
  }

  async function namedPhase(taskId: string, phaseId: string) {
    const found = await catalog().lookupTask({ taskId });
    if (found.status !== "found" || found.delivery !== "separate") return failure("단계별 PR 계획의 작업과 단계를 확인해 주세요.");
    const plan = await catalog().completion(found.task.key, taskId, phaseId);
    return { task: found.task, plan };
  }

  function observePull(ref: PullRequestReference) {
    const now = Date.now();
    for (const [key, pending] of pullReads) if (pending.until <= now) pullReads.delete(key);
    const key = pullKey(ref);
    const previous = pullReads.get(key);
    if (previous) return previous.result;
    const result = currentPull(project, ref, true);
    pullReads.set(key, { until: now + pullPollingMilliseconds, result });
    return result;
  }

  async function readNamedPull(input: ToolInput) {
    const taskId = String(input.taskId);
    const phaseId = String(input.phaseId);
    const { plan } = await namedPhase(taskId, phaseId);
    const requested = input.pr as PullRequestReference | undefined;
    const refs = requested ? plan.references.filter(ref => pullKey(ref) === pullKey(requested)) : plan.references;
    if (!refs.length) return failure("이 단계의 계획에 연결된 PR을 지정해 주세요.");
    const integration = phaseIntegration(plan, await readFinish(config, finishKey(taskId)), ref => phaseBranch(plan, ref));
    const pulls = await Promise.all(refs.map(async ref => {
      const branch = phaseBranch(plan, ref);
      if (!branch) return { pr: ref, status: "target_unregistered", finishTarget: null };
      const proof = integration.confirmed.find(pull => pullKey(pull) === pullKey(ref));
      if (proof) return { pr: ref, status: "merged", proof, finishTarget: null };
      const running = state.operations.find(operation => operation.kind === "finish_pr" && operation.status === "running" &&
        operation.input.taskId === taskId && operation.input.phaseId === phaseId &&
        pullKey(operation.input.pr as PullRequestReference) === pullKey(ref));
      if (running) return { pr: ref, status: "merge_pending", finishTarget: null };
      const current = await observePull(ref);
      const basis = { ...ref, head: current.head, base: current.base, baseRef: current.baseRef };
      const verification = await phaseVerification(config, ref, current);
      let status = "review_pending";
      let finishTarget = null;
      if (current.baseRef !== branch) status = "target_changed";
      else if (current.merge) status = "merge_unconfirmed";
      else if (!current.open || current.draft) status = current.draft ? "draft" : "closed";
      else if (current.reviewDecision === "CHANGES_REQUESTED" || current.reviewDecision === "REVIEW_REQUIRED") status = "review_required";
      else if (!verification) status = current.checks === "failed" ? "ci_failed" : current.checks === "pending" ? "ci_pending" : "ci_unverified";
      else {
        const reviewed = await catalog().review(plan.key, taskId, ref);
        if (reviewed?.review.status === "review") status = "review_required";
        else if (reviewed?.review.status === "pass" && matchesPull(reviewed.review, current) &&
            (await dependencies.prepared(plan)).status === "ready") {
          status = "ready";
          finishTarget = { target: "phase", taskId, phaseId, pr: basis, planVersion: plan.planVersion,
            completionVersion: plan.approvalVersion, ...(verification === "github" ? {} : { localVerification: verification }) };
        }
      }
      return { pr: basis, status, checks: current.checks, reviewDecision: current.reviewDecision,
        ...(verification && verification !== "github" ? { verification: "local_mac" } : {}), finishTarget };
    }));
    const latest = await catalog().completion(plan.key, taskId, phaseId);
    if (latest.planVersion !== plan.planVersion || latest.approvalVersion !== plan.approvalVersion) {
      return failure("PR을 조회하는 동안 단계 계획이 바뀌었습니다. 다시 조회해 주세요.");
    }
    return { taskId, phaseId, pulls, integration };
  }

  function cleanupTask(taskId: string) {
    const tasks = catalog().list().tasks.filter(task => task.id === taskId);
    if (tasks.length !== 1) return failure("이전 정리를 이어갈 작업을 확인할 수 없습니다.");
    return tasks[0];
  }

  async function readCleanup(taskId: string) {
    const task = cleanupTask(taskId);
    const pending = await dependencies.readCleanup(task.key, taskId, task.phases.map(phase => phase.id));
    if (!pending.length) return { taskId, status: "not_found" };
    const scopes = pending.map(({ phaseId, state, merged, cleanupVersion }) => ({
      state, merged, resumeTarget: { taskId, phaseId, cleanupVersion },
    }));
    return { taskId, title: task.title, status: "ready", scopes,
      ...(scopes.length === 1 ? { resumeTarget: scopes[0].resumeTarget } : {}) };
  }

  async function makeOperation(input: ToolInput, kind: Operation["kind"], link: Link, view: View, viewId: string) {
    const requestId = String(input.requestId);
    const fingerprint = digest(canonical({ kind, input }));
    const prior = state.operations.find(op => op.connectionId === link.id && op.requestId === requestId);
    if (prior) {
      if (prior.fingerprint !== fingerprint) return failure("같은 요청 ID에는 같은 실행 대상을 사용해 주세요.");
      return viewOf(prior);
    }
    const sharedPreparation = kind === "prepare_task" && input.target === "task";
    const phasePreparation = kind === "prepare_task" && input.target === "phase";
    const localClosure = isLocalClosure(kind);
    const explicitPr = kind === "finish_pr" && input.target === "phase";
    const resumeCleanup = kind === "resume_pr_cleanup";
    const selectionBound = kind !== "add_repository" && !sharedPreparation && !phasePreparation && !explicitPr && !localClosure && !resumeCleanup;
    if (selectionBound) selectionVersion(view, input.selectionRevision);
    let title: string;
    let details: string[];
    if (kind === "add_repository") {
      const remote = remoteRepositoryUrl(String(input.url));
      title = remote.name;
      details = [remote.url];
    } else if (kind === "show_code_flow") {
      const flow = record(input.flow);
      const publications = record(input.publications);
      const repositories = new Set<string>();
      function locations(value: unknown) {
        if (!value || typeof value !== "object") return;
        if ("repository" in value && typeof value.repository === "string") repositories.add(value.repository);
        for (const child of Object.values(value)) locations(child);
      }
      locations(flow);
      for (const repository of repositories) {
        const current = dependencies.repositories().find(entry => entry.id === repository)?.publication;
        if (!current || publications[repository] !== current) return failure("코드 지도가 갱신됐습니다. 최신 위치를 다시 확인해 주세요.");
      }
      title = String(flow.title);
      details = [];
    } else if (localClosure) {
      if (link.approvalMode !== "codex") return failure("로컬 작업 종료는 Codex 실행 승인으로 연결해 주세요.");
      const closing = await catalog().localClosure(String(input.taskId));
      if (closing.version !== input.closureVersion) {
        return failure("작업 계획이 바뀌었습니다. 최신 작업을 읽고 다시 승인해 주세요.");
      }
      if (kind === "complete_local_task" && closing.linkedPulls.length) {
        return failure("연결된 PR은 PR 마무리 흐름으로 처리해 주세요.");
      }
      title = closing.title;
      details = [closing.folder];
      input = { ...input, taskKey: closing.key };
    } else if (resumeCleanup) {
      if (link.approvalMode !== "codex") return failure("이전 PR 정리 재개는 Codex에서 승인해 주세요.");
      const task = cleanupTask(String(input.taskId));
      const scopes = await dependencies.readCleanup(task.key, String(input.taskId), task.phases.map(phase => phase.id));
      const candidate = scopes.find(scope => scope.phaseId === input.phaseId);
      if (!candidate || candidate.cleanupVersion !== input.cleanupVersion) {
        return failure("이전 정리 기록이 바뀌었습니다. 현재 정리 대상을 다시 읽어 주세요.");
      }
      title = task.title;
      details = [candidate.phaseId ?? "작업 전체", "이전 PR 정리", ...candidate.merged.map(merge => merge.repositoryId + " / " + merge.commit)];
      input = { ...input, taskKey: task.key };
    } else if (explicitPr) {
      if (link.approvalMode !== "codex") return failure("명시한 단계의 PR은 Codex 실행 승인으로 연결해 주세요.");
      const taskId = String(input.taskId);
      const phaseId = String(input.phaseId);
      const { task } = await namedPhase(taskId, phaseId);
      await finishTarget(task.key, taskId, phaseId, input);
      const pr = input.pr as ReviewBasis;
      title = task.title;
      details = [phaseId, pr.repository + " #" + pr.number, "승인할 PR 커밋 " + pr.head, "대상 브랜치 " + pr.baseRef];
      input = { ...input, taskKey: task.key, taskTitle: title };
    } else if (phasePreparation) {
      if (link.approvalMode !== "codex") return failure("단계 Worktree 준비는 Codex 실행 승인으로 연결해 주세요.");
      const candidate = preparationCandidates.get(String(input.preparationId));
      if (!candidate || candidate.connectionId !== link.id || candidate.expiresAt <= Date.now() || candidate.taskId !== input.taskId ||
          candidate.phaseId !== input.phaseId || candidate.planVersion !== input.planVersion) {
        return failure("승인할 단계와 기준 커밋을 다시 읽어 주세요.");
      }
      const named = await catalog().namedPreparation(candidate.taskId, candidate.phaseId, candidate.key);
      if (named.plan.planVersion !== candidate.planVersion) {
        return failure("단계 계획이 바뀌었습니다. 최신 계획을 다시 읽어 주세요.");
      }
      title = named.title + " / " + named.phase.title;
      details = named.plan.targets.map(target => {
        const remote = candidate.branches[target.repositoryId];
        return [remote ? remote.repository + " / " + remote.branch : target.repositoryId, target.path,
          candidate.bases?.[target.repositoryId] ?? target.baseCommit].join(" / ");
      });
      input = { ...input, taskKey: candidate.key, taskTitle: title, preparation: candidate };
    } else if (sharedPreparation) {
      if (link.approvalMode !== "codex") return failure("공유 Worktree 준비는 Codex 실행 승인으로 연결해 주세요.");
      const prepared = await catalog().sharedPreparation(String(input.taskId));
      if (prepared.plan.planVersion !== input.planVersion) {
        return failure("작업 계획이 바뀌었습니다. 최신 작업을 읽고 다시 승인해 주세요.");
      }
      title = prepared.title;
      details = prepared.plan.targets.map(target => target.repositoryId + " / " + target.path + " / " + target.baseCommit);
      input = { ...input, taskKey: prepared.plan.key, taskTitle: prepared.title };
    } else {
      const { item, taskId, selection, context } = selected(view);
      if (taskId !== input.taskId) return failure("탭에서 선택한 작업을 다시 확인해 주세요.");
      const phaseId = typeof input.phaseId === "string" ? input.phaseId : undefined;
      if (selection.phaseId && selection.phaseId !== phaseId) return failure("탭에서 선택한 단계와 요청한 단계가 다릅니다.");
      if (kind === "prepare_task") {
        if (context.delivery !== "separate" || phaseId !== selection.phaseId || !phaseId) {
          return failure("단계별 PR 계획에서 준비할 단계를 선택해 주세요.");
        }
        const plan = await catalog().preparation(item.key, taskId, phaseId);
        if (plan.planVersion !== input.planVersion) return failure("단계 계획이 바뀌었습니다. 최신 계획을 다시 승인해 주세요.");
        title = item.title + " / " + (item.phases.find(phase => phase.id === phaseId)?.title ?? phaseId);
        details = plan.targets.map(target => target.repositoryId + " / " + target.path + " / " + target.baseCommit);
      } else {
        if ((context.delivery === "separate") !== Boolean(phaseId)) return failure("단계별 PR과 공유 PR의 마무리 범위를 확인해 주세요.");
        const pr = input.pr as ReviewBasis;
        const plan = await finishTarget(item.key, taskId, phaseId, input);
        title = item.title + (phaseId ? " / " + (item.phases.find(phase => phase.id === phaseId)?.title ?? phaseId) : "");
        details = [pr.repository + " #" + pr.number, "병합 방식 " + String(input.mergeMethod),
          "승인할 PR 커밋 " + pr.head, "대상 브랜치 " + pr.baseRef, "검토 기준 커밋 " + pr.base, "계획 버전 " + plan.planVersion];
      }
      input = { ...input, taskKey: item.key, taskTitle: item.title };
    }
    if (selectionBound) selectionVersion(view, input.selectionRevision);
    const duplicate = state.operations.find(op => op.connectionId === link.id && op.requestId === requestId);
    if (duplicate) {
      if (duplicate.fingerprint !== fingerprint) return failure("같은 요청 ID에는 같은 실행 대상을 사용해 주세요.");
      return viewOf(duplicate);
    }
    const execution = kind === "prepare_task" || kind === "finish_pr" || localClosure || resumeCleanup;
    const approvalMode = execution ? link.approvalMode : undefined;
    const runNow = !execution || approvalMode === "codex";
    const operation: Operation = {
      operationId: randomUUID(), kind, status: runNow ? "running" : "awaiting_approval",
      approvalMode, title, details, expiresAt: Date.now() + approvalLife, viewId, connectionId: link.id,
      selectionRevision: view.selectionRevision, requestId, input, fingerprint, touched: Date.now(),
    };
    state.operations.push(operation);
    await notify(operation);
    if (runNow && kind !== "show_code_flow") run(operation);
    return viewOf(operation);
  }

  async function finishTarget(key: string, taskId: string, phaseId: string | undefined, input: ToolInput) {
    const pr = input.pr as ReviewBasis;
    const repository = pr.repository.toLowerCase();
    const ref = { repository, number: pr.number };
    const plan = await catalog().completion(key, taskId, phaseId);
    const explicit = input.target === "phase";
    const registered = explicit ? phaseBranch(plan, ref) === pr.baseRef :
      dependencies.repositories().some(repo => plan.targets.some(target => target.repositoryId === repo.id) &&
        repo.remote?.repository === repository && repo.remote.branch === pr.baseRef);
    if (!registered || plan.planVersion !== input.planVersion || plan.approvalVersion !== input.completionVersion ||
        !plan.references.some(pull => pull.repository === repository && pull.number === pr.number)) {
      return failure("계획, PR 연결 또는 대상 브랜치가 바뀌었습니다. 다시 확인해 주세요.");
    }
    const [assessment, remote] = await Promise.all([catalog().review(key, taskId, ref), currentPull(project, ref, explicit)]);
    if (explicit) await requirePhaseVerification(config, ref, remote, input.localVerification);
    if (!remote.open || remote.draft || !matchesPull(pr, remote) || !assessment ||
        assessment.review.status !== "pass" || !matchesPull(assessment.review, remote) ||
        (await dependencies.prepared(plan)).status !== "ready") {
      return failure("승인 대상 PR의 최신 커밋, 기준 브랜치, 검토 통과와 작업 공간을 확인해 주세요.");
    }
    return plan;
  }

  async function notify(operation: Operation) {
    operation.touched = Date.now();
    await save();
    dependencies.changed(operation.viewId);
  }

  async function complete(operation: Operation, result: Record<string, unknown>) {
    operation.status = "succeeded";
    operation.result = result;
    delete operation.error;
    await notify(operation);
  }

  async function execute(operation: Operation, recovering = false) {
    const { input } = operation;
    if (isLocalClosure(operation.kind)) {
      const { taskId, taskKey, closureVersion, result } = input as LocalClosureInput;
      return complete(operation, await dependencies.closeLocal(operation.kind, operation.operationId,
        { taskId, taskKey, closureVersion, result }));
    }
    if (operation.kind === "resume_pr_cleanup") {
      const { taskKey, taskId, phaseId, cleanupVersion } = input as {
        taskKey: string; taskId: string; phaseId?: string; cleanupVersion: string;
      };
      return complete(operation, await dependencies.resumeCleanup(taskKey, taskId, phaseId, cleanupVersion, operation.operationId));
    }
    if (operation.kind === "add_repository") {
      return complete(operation, await dependencies.addRepository(String(input.url)));
    }
    const key = String(input.taskKey);
    const taskId = String(input.taskId);
    const phaseId = typeof input.phaseId === "string" ? input.phaseId : undefined;
    if (operation.kind === "prepare_task") {
      const candidate = input.target === "phase" ? input.preparation as PhaseCandidate : undefined;
      const checkedPhase = candidate && phaseId ? async () => {
        const latest = await catalog().namedPreparation(taskId, phaseId, key);
        const scope = await preparationScope(latest);
        if (scope?.fingerprint !== candidate.fingerprint) {
          return failure("작업 계획, 선행 PR 병합 또는 원격 대상이 바뀌었습니다. 최신 대상을 다시 승인해 주세요.");
        }
        return { plan: latest.plan, scope };
      } : undefined;
      const getPlan = async () => {
        const plan = checkedPhase ? (await checkedPhase()).plan
          : input.target === "task" ? (await catalog().sharedPreparation(taskId, key)).plan
          : await catalog().preparation(key, taskId, phaseId);
        if (plan.planVersion !== input.planVersion || plan.targets.some(target => target.phaseId !== phaseId)) {
          return failure("계획 또는 준비 대상이 바뀌었습니다. 다시 승인해 주세요.");
        }
        return plan;
      };
      const plan = await getPlan();
      const approveBases = candidate && checkedPhase ? async () => {
        const { scope } = await checkedPhase();
        await checkPhaseRemote(scope, candidate.bases);
        await checkedPhase();
        return candidate.bases;
      } : undefined;
      const result = recovering && !candidate ? await dependencies.prepared(plan) : await dependencies.prepare(plan, getPlan, approveBases);
      if (result.status !== "ready") return failure(result.error ?? "작업 공간 준비를 확인해 주세요. 최신 범위를 다시 승인해 주세요.");
      const worktrees = await Promise.all(result.workspaces.map(async (workspace, index) => {
        const path = join(plan.folder, workspace.path);
        const branch = await git(path, "branch", "--show-current");
        return { ...workspace, repositoryId: plan.targets[index].repositoryId, path, branch };
      }));
      if (input.target === "task") await getPlan();
      return complete(operation, { taskId, phaseId, worktrees });
    }
    const explicit = input.target === "phase";
    let approvedPlan: CompletionPlan | undefined;
    if (!recovering) {
      approvedPlan = await finishTarget(key, taskId, phaseId, input);
      if (await dependencies.busy(approvedPlan)) return failure("작업 공간에서 진행 중인 구현을 먼저 마쳐 주세요.");
    } else if (explicit) {
      approvedPlan = await catalog().completion(key, taskId, phaseId).catch(() => undefined);
    }
    const integrationFor = (saved: FinishRecord | undefined) => explicit && approvedPlan
      ? phaseIntegration(approvedPlan, saved, ref => phaseBranch(approvedPlan!, ref)) : undefined;
    const pr = input.pr as ReviewBasis;
    const target = { repository: pr.repository.toLowerCase(), number: pr.number };
    const result = await executeFinishPr({
      project, id: taskId, phase: phaseId, target, expected: pr.head, approvedVersion: String(input.planVersion),
      method: input.mergeMethod as "merge" | "squash" | "rebase",
    }, {
      operationId: operation.operationId, base: pr.base, baseRef: pr.baseRef,
      completionVersion: String(input.completionVersion), resumeOnly: recovering, codexNamedPhase: explicit,
      localVerification: typeof input.localVerification === "string" ? input.localVerification : undefined,
      pendingPull: explicit ? dependencies.pendingPull : undefined,
      completed: async (finish: FinishRecord) => complete(operation, {
        taskId, phaseId, pr: target, mergeCommit: finish.pulls.find(pull =>
          pull.repository === target.repository && pull.number === target.number)?.merge,
        merged: finish.pulls.length, required: finish.required, map: finish.map, cleanup: "completed",
        taskCompleted: true, task: finish.task, integration: integrationFor(finish),
      }),
    });
    if (operation.result?.taskCompleted) return;
    const integration = explicit ? integrationFor(await readFinish(config, finishKey(taskId))) : undefined;
    if (result.status === "merge_pending" || result.status === "awaiting_world_map") {
      operation.result = { taskId, phaseId, ...result, integration };
      await notify(operation);
      return;
    }
    if (result.status === "pending" && "reason" in result && result.reason) {
      operation.result = { taskId, phaseId, pr: target, ...result, cleanup: "preserved", taskCompleted: false, integration };
      if (!("mergeCommit" in result) || !result.mergeCommit) {
        operation.status = "failed";
        operation.error = result.reason;
      }
      return notify(operation);
    }
    await complete(operation, { taskId, phaseId, pr: target, ...result,
      cleanup: "phaseCompleted" in result && result.phaseCompleted ? "phase_completed" : "waiting_for_other_prs", taskCompleted: false, integration });
  }

  function run(operation: Operation, recovering = false) {
    if (jobs.has(operation.operationId) || stopping) return;
    const job = execute(operation, recovering).catch(async error => {
      if (operation.status === "succeeded") return;
      operation.status = "failed";
      operation.error = safeError(error);
      await notify(operation);
    }).catch(() => console.error("World Map MCP 실행 결과를 저장하지 못했습니다.")).finally(() => jobs.delete(operation.operationId));
    jobs.set(operation.operationId, job);
  }

  function expire(operation: Operation) {
    if ((operation.status === "awaiting_approval" || (operation.kind === "show_code_flow" && operation.status === "running")) &&
        operation.expiresAt !== undefined && operation.expiresAt <= Date.now()) {
      operation.status = "expired";
      void notify(operation).catch(() => console.error("World Map 승인 만료를 저장하지 못했습니다."));
    }
    return viewOf(operation);
  }

  function snapshot(viewId: string): MapViewSnapshot {
    const view = state.views[viewId];
    const operations = state.operations.filter(op => op.viewId === viewId);
    for (const operation of operations) expire(operation);
    operations.sort((a, b) => a.touched - b.touched);
    const taskProgress = new Map<string, MapTaskProgress>();
    const current = dependencies.catalog();
    const completions = new Map<string, Operation>();
    for (const operation of state.operations) {
      if (operation.kind !== "finish_pr" || operation.status !== "succeeded" || !operation.result?.phaseCompleted) continue;
      const { taskKey, phaseId, planVersion } = operation.input;
      const key = JSON.stringify([taskKey, phaseId, planVersion]);
      if ((completions.get(key)?.touched ?? 0) <= operation.touched) completions.set(key, operation);
    }
    for (const operation of operations) {
      if (operation.approvalMode !== "codex" || operation.status !== "succeeded") continue;
      const { taskKey, taskId, phaseId, planVersion } = operation.input;
      if (typeof taskKey !== "string" || typeof taskId !== "string" || typeof phaseId !== "string") continue;
      const context = current?.taskContext(taskKey, taskId, phaseId);
      if (!context || context.phaseVersions?.get(phaseId) !== planVersion) continue;
      const key = JSON.stringify([taskKey, phaseId]);
      const completion = completions.get(JSON.stringify([taskKey, phaseId, planVersion]));
      if (completion && completion.touched >= operation.touched) {
        if (completion.input.target !== "phase" && completion.viewId === viewId && typeof completion.input.completionVersion === "string" &&
            completion.input.completionVersion === current?.phaseApprovalVersion(taskKey, taskId, phaseId)) {
          taskProgress.set(key, { taskKey, phaseId, status: "completed" });
        }
      } else if (operation.kind === "prepare_task" && operation.input.target !== "phase") {
        taskProgress.set(key, { taskKey, phaseId, status: "ready" });
      }
    }
    return {
      viewId, selection: view.selection, selectionRevision: view.selectionRevision, flow: view.flow, flowOperationId: view.flowOperationId,
      connected: alreadyConnected(viewId), taskProgress: [...taskProgress.values()],
      operations: operations.filter(op => !isLocalClosure(op.kind) && op.kind !== "resume_pr_cleanup" &&
        !((op.kind === "finish_pr" || op.kind === "prepare_task") && op.input.target === "phase")).slice(-30).map(op => ({
        ...viewOf(op),
        ...(op.kind === "show_code_flow" && op.status === "running" ? { flow: { ...record(op.input.flow), publications: op.input.publications } } : {}),
      })),
    };
  }

  return {
    authenticate(header: unknown) {
      if (typeof header !== "string" || !exact(header, "Bearer " + secret)) throw new RequestError(403, "World Map MCP 연결을 확인해 주세요.");
    },
    async publish(address: string) {
      origin = address;
      await writeFinishFile(join(directory, "server.json"), { port: Number(new URL(origin).port), secret, pid: process.pid, run: runId, codexApproval: true });
      for (const operation of state.operations) {
        if (operation.status === "running" && operation.kind !== "show_code_flow") run(operation, true);
      }
    },
    async close() {
      stopping = true;
      await Promise.allSettled([...jobs.values(), writes]);
      await release();
    },
    async tool(name: unknown, argumentsValue: unknown, clientSession: unknown, approval: unknown) {
      const client = required(clientSession, idPattern);
      if (approval !== undefined && approval !== "browser" && approval !== "codex") {
        throw new RequestError(400, "World Map 실행 승인 방식을 확인해 주세요.");
      }
      const approvalMode = approval ?? "browser";
      const checkApproval = (link: Link) => {
        if ((link.approvalMode ?? "browser") !== approvalMode) {
          return failure("실행 승인 방식이 바뀌었습니다. 현재 설정으로 새 World Map 탭을 연결해 주세요.");
        }
      };
      if (typeof name !== "string") throw new RequestError(400, "World Map 도구 이름을 확인해 주세요.");
      const validate = validators.get(name);
      if (!validate) throw new RequestError(404, "World Map 도구를 찾을 수 없습니다.");
      const input = record(argumentsValue);
      if (!validate(input).valid) throw new RequestError(400, "World Map 도구 입력 형식을 확인해 주세요.");
      if (name === "open_world_map") {
        if (input.connectionId !== undefined) {
          const { link } = connection(input);
          checkApproval(link);
          return openResult(link);
        }
        const requestId = String(input.requestId);
        const previous = state.links.find(link => link.client === client && link.requestId === requestId);
        if (previous) {
          checkApproval(previous);
          if (previous.targetView !== input.reuseViewId) return failure("같은 요청의 탭을 변경할 수 없습니다.");
          return openResult(previous);
        }
        const viewId = input.reuseViewId === undefined ? undefined : String(input.reuseViewId);
        if (viewId && (!state.views[viewId] || (leases.get(viewId)?.expiresAt ?? 0) <= Date.now())) {
          return failure("재사용할 World Map 탭을 다시 확인해 주세요.");
        }
        if (viewId && alreadyConnected(viewId)) return failure("이 탭은 이미 다른 연결을 갖고 있습니다. 현재 연결을 사용하거나 새 탭을 열어 주세요.");
        state.links = state.links.filter(link => link.connected || link.expiry + viewLife > Date.now());
        const link: Link = { id: randomUUID(), client, requestId, targetView: viewId, viewId,
          connected: false, expiry: Date.now() + linkLife, run: runId, approvalMode };
        state.links.push(link);
        await save();
        return openResult(link);
      }
      const { link, view, viewId } = connection(input);
      checkApproval(link);
      if (name === "get_operation_status") {
        const operation = state.operations.find(op => op.operationId === input.operationId && op.connectionId === link.id);
        if (!operation) throw new RequestError(404, "이 연결에서 실행한 World Map 요청을 찾을 수 없습니다.");
        if (operation.status === "running" && operation.kind === "finish_pr" && operation.result && Date.now() - operation.touched >= 2_000) {
          run(operation, true);
        }
        return expire(operation);
      }
      if (name === "read_pr_cleanup") {
        if (link.approvalMode !== "codex") return failure("이전 PR 정리는 Codex에서 확인해 주세요.");
        return readCleanup(String(input.taskId));
      }
      if (name === "read_selected_task") return readTask(view);
      if (name === "read_task" && typeof input.phaseId === "string") return readNamedPreparation(String(input.taskId), input.phaseId, link.id);
      if (name === "read_task") return catalog().lookupTask({
        title: typeof input.title === "string" ? input.title : undefined,
        taskId: typeof input.taskId === "string" ? input.taskId : undefined,
      });
      if (name === "read_selected_pr") return readPull(view, input);
      if (name === "read_task_pr") return readNamedPull(input);
      if (name === "create_task_plan") {
        selectionVersion(view, input.selectionRevision);
        const current = catalog();
        const result = await createTaskPlan(current.root, input.task, input.phases, new Set(dependencies.repositories().map(repo => repo.id)));
        const taskFolder = join(current.root, result.key);
        if (result.created && view.selectionRevision === input.selectionRevision) {
          view.selection = { taskId: result.id };
          view.selectionRevision++;
          await save();
          dependencies.changed(viewId);
        }
        return { ...result, taskId: result.id, taskFolder,
          phaseFiles: (record(input.task).phases as { id: string; file: string }[]).map(phase => ({ phaseId: phase.id, path: join(taskFolder, phase.file) })) };
      }
      if (name === "prepare_task" || name === "finish_pr" || name === "resume_pr_cleanup" || name === "show_code_flow" || name === "add_repository" || isLocalClosure(name)) {
        return makeOperation(input, name, link, view, viewId);
      }
      throw new RequestError(404, "World Map 도구를 찾을 수 없습니다.");
    },
    async browser(input: ToolInput) {
      const action = input.action;
      const documentId = required(input.documentId, idPattern);
      if (action === "create") {
        const id = randomUUID();
        const token = randomBytes(32).toString("hex");
        state.views[id] = { credential: digest(token), selection: null, selectionRevision: 0, touched: Date.now() };
        leases.set(id, { documentId, expiresAt: Date.now() + mapViewLeaseMilliseconds });
        await save();
        return { token, ...snapshot(id) };
      }
      const viewId = required(input.viewId, idPattern);
      const token = required(input.token, tokenPattern);
      const view = state.views[viewId];
      if (!view || !exact(view.credential, digest(token))) throw new RequestError(403, "이 탭의 World Map 연결을 다시 확인해 주세요.");
      const lease = leases.get(viewId);
      if (lease && lease.documentId !== documentId && lease.expiresAt > Date.now()) {
        return failure("이 World Map 탭은 다른 창에서 열려 있습니다.");
      }
      if (action === "release") {
        if (lease?.documentId === documentId) leases.delete(viewId);
        return {};
      }
      leases.set(viewId, { documentId, expiresAt: Date.now() + mapViewLeaseMilliseconds });
      view.touched = Date.now();
      if (action === "claim") {
        const pairing = required(input.pairing, tokenPattern);
        const link = state.links.find(item => item.run === runId && exact(linkToken(item.id), pairing));
        if (!link || (!link.connected && link.expiry < Date.now()) || (link.viewId && link.viewId !== viewId)) {
          return failure("연결 주소가 만료됐거나 다른 탭에 지정됐습니다. 대화에서 World Map을 다시 열어 주세요.");
        }
        if (!link.connected) {
          if (alreadyConnected(viewId)) return failure("이미 연결된 World Map 탭은 새 연결에서 가져올 수 없습니다.");
          link.viewId = viewId;
          link.connected = true;
          await save();
          dependencies.changed(viewId);
        }
      } else if (action === "select") {
        if (view.selectionRevision !== input.selectionRevision) return snapshot(viewId);
        const selection = selectionFrom(input.selection);
        if (canonical(selection) !== canonical(view.selection)) {
          view.selection = selection;
          view.selectionRevision++;
          await save();
        }
      } else if (action === "dismiss_flow") {
        if (view.flow && view.flowOperationId === input.operationId) {
          delete view.flow;
          delete view.flowOperationId;
          await save();
        }
      } else if (action === "approve" || action === "decline" || action === "rendered") {
        const operation = state.operations.find(item => item.operationId === input.operationId && item.viewId === viewId);
        if (!operation) throw new RequestError(404, "이 탭의 실행 요청을 확인해 주세요.");
        expire(operation);
        if (action === "rendered") {
          if (operation.kind !== "show_code_flow" || operation.status !== "running") return snapshot(viewId);
          if (view.selectionRevision !== operation.selectionRevision || typeof input.error === "string") {
            operation.status = "failed";
            operation.error = typeof input.error === "string" ? input.error.slice(0, 512) : "지도에 표시할 대상이 바뀌었습니다.";
            await notify(operation);
          } else {
            view.flow = { ...record(operation.input.flow), publications: operation.input.publications };
            view.flowOperationId = operation.operationId;
            await complete(operation, { title: operation.title, nodes: Number(input.nodes), connections: Number(input.connections) });
          }
        } else if (operation.status === "awaiting_approval") {
          if (action === "decline") operation.status = "rejected";
          else if (input.selectionRevision !== view.selectionRevision || view.selectionRevision !== operation.selectionRevision) {
            operation.status = "failed";
            operation.error = "탭에서 선택한 작업이 바뀌었습니다. 최신 대상을 다시 승인해 주세요.";
          } else operation.status = "running";
          await notify(operation);
          if (operation.status === "running") run(operation);
        }
      } else if (action !== "snapshot") throw new RequestError(400, "World Map 탭 요청을 확인해 주세요.");
      return snapshot(viewId);
    },
  };
}
