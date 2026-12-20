import { createHash, randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { readFile, readdir, realpath, rm, rmdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { cleanBranch, finishPull, git, mergedPull, PullQueryError, validRepository, type MergedPull } from "./remote-sync.js";
import { currentPull, matchesPull } from "./pr-review.js";
import { openTaskCatalog, type CompletionPlan } from "./tasks.js";
import { workspacePreparation } from "./workspace-preparation.js";
import { registeredRepositories, verifyWorktree } from "./registered-repositories.js";
import { completionSlot, remoteCompletion } from "./remote-completion.js";
import {
  finishAck, finishFolder, finishKey, prepareFinishFolder, readFinish, readFinishFile,
  sha, withFinishLock, writeFinishFile, type FinishAck, type FinishRecord,
} from "./finish-record.js";

const usage = "사용법: world-map finish-pr --task ID --pr owner/repo#번호 --plan-version 버전 --expected-head SHA --merge-method merge|squash|rebase [--project 경로] [--phase ID]";
const version = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

async function waitFor<T>(time: number, read: () => Promise<T | undefined>): Promise<T | undefined> {
  const deadline = Date.now() + time;
  do {
    const result = await read();
    if (result !== undefined) return result;
    await pause(Math.min(200, Math.max(0, deadline - Date.now())));
  } while (Date.now() < deadline);
}

async function clearTemporary(folder: string) {
  const engine = join(folder, "remote-completion");
  const files = await readdir(engine).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  for (const file of files) {
    if (!/^(?:[a-f0-9]{64}\.json|[a-f0-9-]{36}\.tmp)$/.test(file)) throw new Error("임시 마무리 파일의 경로를 확인해 주세요.");
    await rm(join(engine, file), { force: true });
  }
  await rmdir(engine).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
  await rm(join(folder, "ack.json"), { force: true });
  await rm(join(folder, "state.json"), { force: true });
  await rmdir(folder);
}

type FinishMethod = "merge" | "squash" | "rebase";
type FinishTarget = {
  project: string;
  id: string;
  phase?: string;
  target: { repository: string; number: number };
  expected: string;
  approvedVersion: string;
  method: FinishMethod;
};

type FinishApproval = {
  operationId: string;
  completionVersion: string;
  base: string;
  baseRef: string;
  resumeOnly?: boolean;
  codexNamedPhase?: boolean;
  pendingPull?: (ref: FinishTarget["target"], branch: string) => Promise<MergedPull | undefined>;
  completed(result: FinishRecord): Promise<void>;
};

export async function finishPr(args: string[], waitMilliseconds = 60_000): Promise<void> {
  const { values } = parseArgs({ args, options: {
    task: { type: "string" }, pr: { type: "string" }, "plan-version": { type: "string" },
    "expected-head": { type: "string" }, "merge-method": { type: "string" },
    project: { type: "string" }, phase: { type: "string" }, help: { type: "boolean" },
  } });
  if (values.help) { console.log(usage); return; }
  const [repository, number, extra] = (values.pr ?? "").toLowerCase().split("#");
  const target = { repository, number: Number(number) };
  const id = values.task;
  const expected = values["expected-head"];
  const approvedVersion = values["plan-version"];
  const method = values["merge-method"];
  if (extra !== undefined || !validRepository(repository) || !/^[1-9]\d*$/.test(number ?? "") ||
      !Number.isSafeInteger(target.number) || !id || !sha(expected) || !version(approvedVersion) ||
      (method !== "merge" && method !== "squash" && method !== "rebase")) throw new Error(usage);

  const project = await realpath(resolve(values.project ?? process.cwd()));
  const result = await executeFinishPr({ project, id, phase: values.phase, target, expected, approvedVersion, method }, undefined, waitMilliseconds);
  console.log(JSON.stringify(result));
}

export async function executeFinishPr(input: FinishTarget, approval?: FinishApproval, waitMilliseconds = 60_000) {
  const { project, id, phase, target, expected, approvedVersion, method } = input;
  const { repository } = target;
  const pullId = JSON.stringify([repository, target.number]);
  const config = join(project, ".worldmap");
  if (await realpath(config) !== config) throw new Error("World Map 프로젝트의 설정 폴더를 확인해 주세요.");
  const key = finishKey(id);
  return withFinishLock(config, key, async () => {
    let record = await readFinish(config, key);
    const folder = finishFolder(config, key);
    const ackPath = join(folder, "ack.json");
    const statePath = join(folder, "state.json");
    const save = () => writeFinishFile(statePath, record);
    const known = () => record?.pulls.find(pull => pull.repository === repository && pull.number === target.number);
    const scope = JSON.stringify(phase ?? null);
    if (approval?.resumeOnly && !record) throw new Error("이전 실행의 병합 기록이 없습니다. 최신 대상을 다시 확인해 주세요.");
    const savedScope = () => record?.scopes[scope];
    const legacyResume = approval?.resumeOnly && !savedScope()?.approvedVersion &&
      savedScope()?.completion === approval.completionVersion && (known() || record?.approvals[pullId]?.attempted);
    const replaceable = Boolean(approval && !approval.resumeOnly) && record?.state === "waiting" && !record.pulls.length &&
      !Object.keys(record.map).length && Object.values(record.approvals).every(value => value.attempted === false);
    if (known() && known()!.head !== expected) throw new Error("이미 병합을 확인한 커밋과 요청한 커밋이 다릅니다.");
    if (record?.state === "completed") {
      if (!known() || savedScope()?.plan !== approvedVersion ||
          (approval && !legacyResume && savedScope()?.approvedVersion !== approval.completionVersion)) {
        throw new Error("완료를 확인한 요청의 PR과 계획 버전을 사용해 주세요.");
      }
      return await acknowledgment();
    }

    const repos = await registeredRepositories(join(config, "repository.json"));
    const catalog = await openTaskCatalog(project, config, [], () => {}, undefined, { observePullReviews: false });
    try {
      const item = catalog.list().tasks.find(entry => entry.id === id);
      const task = item ?? record?.task;
      const recovering = record?.state === "removing" && known() && record.scopes[scope]?.plan === approvedVersion;
      if (!task || (!recovering && (!item || item.error))) throw new Error("World Map에 등록된 현재 작업 계획을 확인해 주세요.");
      const context = catalog.taskContext(task.key, id);
      if (!recovering && !context?.planVersion) throw new Error("최신 작업 계획을 확인해 주세요.");
      if (context && ((context.delivery === "separate") !== (phase !== undefined))) {
        throw new Error("단계별 PR은 --phase로 해당 단계를 지정하고 공유 PR은 작업 전체를 지정해 주세요.");
      }
      if (record && record.task.key !== task.key) throw new Error("마무리 중인 작업 폴더가 바뀌었습니다.");
      const latestPlan = () => catalog.completion(task.key, id, phase);
      const scopeChanged = (latest: CompletionPlan) => {
        const saved = savedScope();
        return saved && (saved.completion !== latest.completionVersion ||
          (saved.approvedVersion !== undefined && saved.approvedVersion !== latest.approvalVersion));
      };
      const validate = (latest: CompletionPlan, allowReplacement = false) => {
        if (latest.planVersion !== approvedVersion ||
            (approval && (legacyResume ? latest.completionVersion : latest.approvalVersion) !== approval.completionVersion) ||
            (!allowReplacement && scopeChanged(latest)) ||
            !latest.references.some(ref => ref.repository === repository && ref.number === target.number)) {
          throw new Error("작업 계획이나 연결된 PR이 바뀌었습니다. 최신 범위를 다시 확인해 주세요.");
        }
        return latest;
      };
      // The cleanup engine verifies its saved receipt if it already removed plan files.
      const currentPlan = recovering ? await latestPlan().catch(() => undefined) : await latestPlan();
      const plan = currentPlan && validate(currentPlan, replaceable);
      const remote = plan?.targets.map(entry => repos.get(entry.repositoryId)?.remote).find(entry => entry?.repository === repository);
      if (plan && !remote) throw new Error("이 PR의 저장소와 대상 브랜치를 지도 갱신 대상으로 등록해 주세요.");
      if (approval && remote && remote.branch !== approval.baseRef) {
        throw new Error("승인한 대상 브랜치가 바뀌었습니다. 다시 승인해 주세요.");
      }
      if (!recovering && record && context && (record.version !== context.planVersion || (plan && scopeChanged(plan)))) {
        if (!replaceable) throw new Error("마무리 도중 작업 계획이 바뀌었습니다.");
        record = undefined;
      }
      if (!record) {
        for (const phase of [undefined, ...context?.phaseVersions?.keys() ?? []]) {
          const prior = await legacyRecord(task.key, phase);
          if (prior && prior.data.state !== "waiting") {
            throw new Error("이전 World Map에서 시작한 정리가 있습니다. Codex에서 read_pr_cleanup으로 확인한 뒤 정리를 재개해 주세요.");
          }
        }
        if (!plan || !context?.planVersion) throw new Error("최신 작업 계획을 확인해 주세요.");
        await prepareFinishFolder(config, key);
        record = { id, task: { key: task.key, title: task.title, summary: task.summary },
          request: randomUUID(), attempt: randomUUID(), version: context.planVersion, scopes: {}, approvals: {}, pulls: [],
          required: plan.references.length, map: {}, state: "waiting" };
      }
      if (plan) {
        record.scopes[scope] = { plan: plan.planVersion, completion: plan.completionVersion,
          approvedVersion: approval && !legacyResume ? approval.completionVersion : savedScope()?.approvedVersion,
          pulls: plan.references.map(ref => JSON.stringify([ref.repository, ref.number])) };
        const whole = phase && await catalog.completion(task.key, id).catch(() => undefined);
        record.required = whole ? whole.references.length : new Set(Object.values(record.scopes).flatMap(value => value.pulls)).size;
      }
      record.attempt = randomUUID();
      if (approval) record.operationId = approval.operationId;
      delete record.error;
      // Persist the new execution owner before requesting any irreversible effects.
      await save();

      const preparation = workspacePreparation(config, id => repos.get(id)?.path, git, verifyWorktree, () => {});
      if (!known()) {
        if (!plan || !remote) throw new Error("마무리할 PR과 작업 계획을 다시 확인해 주세요.");
        const recheck = async (attempted = false) => {
          validate(await latestPlan());
          const current = await currentPull(project, target, approval?.codexNamedPhase);
          if (current.head !== expected || current.baseRef !== remote.branch || !current.open || current.draft ||
              (approval && current.base !== approval.base)) {
            throw new Error("승인한 커밋 또는 대상 브랜치가 바뀌었습니다. 최신 PR을 다시 검토해 주세요.");
          }
          if (approval?.codexNamedPhase && (current.checks !== "success" || current.reviewDecision === "CHANGES_REQUESTED" ||
              current.reviewDecision === "REVIEW_REQUIRED")) throw new Error("최신 필수 CI 통과와 필요한 리뷰 승인을 확인해 주세요.");
          const review = await catalog.review(task.key, id, target);
          if (!review || review.review.status !== "pass" || !matchesPull(review.review, current) ||
              (await preparation.view(review.prepared)).status !== "ready") {
            throw new Error("현재 PR 커밋과 기준 브랜치에 대한 검토 통과를 확인해 주세요.");
          }
          validate(await latestPlan());
          const previous = record!.approvals[pullId];
          record!.approvals[pullId] = { head: expected, branch: remote.branch, completion: plan.completionVersion,
            attempted: attempted || (previous ? previous.attempted : false) };
          await save();
        };
        const attempted = () => {
          const saved = record!.approvals[pullId];
          return approval && saved?.attempted && saved.head === expected && saved.branch === remote.branch &&
            saved.completion === plan.completionVersion;
        };
        const readProof = async () => {
          try {
            const proof = approval?.resumeOnly && approval.pendingPull
              ? await approval.pendingPull(target, remote.branch)
              : await mergedPull(project, target, remote.branch, approval?.codexNamedPhase);
            return { proof };
          } catch (error) {
            if (attempted() && (error instanceof PullQueryError || (error instanceof Error && error.cause instanceof PullQueryError))) {
              return { unavailable: true } as const;
            }
            throw error;
          }
        };
        const pending = { status: "merge_pending" } as const;
        let { proof, unavailable } = await readProof();
        if (unavailable) return pending;
        if (!proof) {
          if (approval?.resumeOnly) {
            if (attempted()) return pending;
            throw new Error("병합을 확인할 수 없습니다. 최신 PR을 다시 승인해 주세요.");
          }
          await recheck();
          try { await finishPull(project, target, expected, method, () => recheck(true), approval?.codexNamedPhase ? 10 : undefined); }
          catch (error) {
            ({ proof, unavailable } = await readProof());
            if (unavailable) return pending;
            if (!proof) throw error;
          }
          if (!proof) ({ proof } = await readProof());
        }
        if (!proof) return pending;
        if (proof.head !== expected) throw new Error("실제로 병합한 커밋이 승인한 커밋과 다릅니다.");
        const accepted = record.approvals[pullId];
        if (accepted?.head !== expected || accepted.branch !== remote.branch || accepted.completion !== plan.completionVersion) {
          const reviewed = await catalog.review(task.key, id, target);
          if (!reviewed || reviewed.review.status !== "pass" || reviewed.review.head !== expected ||
              reviewed.review.baseRef !== remote.branch || (approval && reviewed.review.base !== approval.base)) throw new Error("병합한 PR의 검토 근거를 확인해 주세요.");
          record.approvals[pullId] = { head: proof.head, branch: proof.base, completion: plan.completionVersion };
        }
        record.pulls.push(proof);
        delete record.error;
        await save();
        validate(await latestPlan());
      }

      let saves = Promise.resolve();
      const engine = remoteCompletion(folder, () => catalog, {
        suppliedPull: (ref, branch) => record!.pulls.find(pull =>
          pull.repository === ref.repository && pull.number === ref.number && pull.base === branch),
        busy: async () => false,
        remote: id => repos.get(id)?.remote,
        async sync(id, commits) {
          const previous = Object.hasOwn(record!.map, id) ? record!.map[id] : [];
          record!.map = { ...record!.map, [id]: [...new Set([...previous, ...commits])].sort() };
          saves = saves.catch(() => {}).then(save);
          await saves;
          const ack = await waitFor(waitMilliseconds, async () => {
            const ack = await readFinishFile<FinishAck>(ackPath);
            return finishAck(record!, ack) && (ack!.error || ack!.publications?.[id]) ? ack : undefined;
          });
          if (!ack?.publications?.[id]) throw new Error(ack?.error ?? "지도 반영을 기다리는 중입니다. 지도 갱신 뒤 같은 명령을 이어서 실행해 주세요.");
          return ack.publications[id];
        },
        async current(id, published) {
          const entry = repos.get(id);
          if (!entry?.remote || await cleanBranch(entry.path, entry.remote).catch(() => "") !== published.tip) return false;
          const ack = await readFinishFile<FinishAck>(ackPath);
          if (!finishAck(record!, ack) || ack?.publications?.[id]?.publication !== published.publication) return false;
          try {
            const port = (await readFile(join(config, "browser-port"), "utf8")).trim();
            if (!/^\d{1,5}$/.test(port)) return false;
            const projectId = createHash("sha256").update(project).digest("hex");
            const query = new URLSearchParams({ key, request: record!.request, repository: id, publication: published.publication });
            const response = await fetch("http://127.0.0.1:" + port + "/api/finish-pr-publication?" + query,
              { headers: { "X-World-Map-Project": projectId }, signal: AbortSignal.timeout(4000) });
            return response.ok && response.headers.get("X-World-Map-Project") === projectId && (await response.json()).current === true;
          } catch { return false; }
        },
        cleanup: preparation.inspectCleanup, alreadyRemoved: preparation.alreadyRemoved,
        async remove(plan, targets, recheck) {
          record!.state = "removing";
          await save();
          await preparation.removePrepared(plan, targets, recheck);
        },
        changed: () => {},
      });
      try {
        const progress = await engine.advance(task.key, id, record.request, approval ? phase : undefined);
        if (!progress.completed) {
          if (!progress.removing) record.state = "waiting";
          if (progress.error) record.error = progress.error;
          await save();
          return { status: "pending", merged: record.pulls.length, required: record.required, reason: progress.error,
            ...(approval ? {
              mergeCommit: known()?.merge, phaseCompleted: progress.phaseCompleted,
              map: record.map,
            } : {}) } as const;
        }
      } finally { await engine.close(); }
      record.state = "completed";
      delete record.error;
      await save();
      return await acknowledgment();
    } catch (error) {
      if (record && record.state !== "completed" && await readFinish(config, key).catch(() => undefined)) {
        record.error = error instanceof Error ? error.message : "PR 마무리 상태를 확인해 주세요.";
        await save().catch(() => {});
      }
      throw error;
    } finally { await catalog.close(); }

    async function legacyRecord(task: string, phase?: string) {
      const path = join(config, "remote-completion", completionSlot(task, id!, phase) + ".json");
      const data = await readFinishFile<{ key: string; id: string; phaseId?: string; state: string }>(path);
      if (!data) return;
      if (data.key !== task || data.id !== id || data.phaseId !== phase) throw new Error("기존 PR 마무리 기록을 확인해 주세요.");
      return { path, data };
    }

    async function acknowledgment() {
      const ack = await waitFor(waitMilliseconds, async () => {
        const ack = await readFinishFile<FinishAck>(ackPath);
        return ack?.completed && finishAck(record!, ack) ? ack : undefined;
      });
      if (!ack) return { status: "awaiting_world_map", merged: record!.pulls.length, required: record!.required } as const;
      for (const scope of Object.keys(record!.scopes)) {
        const phase = JSON.parse(scope) as string | null;
        const prior = await legacyRecord(record!.task.key, phase ?? undefined);
        if (prior?.data.state === "waiting") await rm(prior.path, { force: true });
      }
      if (!Object.hasOwn(record!.scopes, "null")) {
        const parent = await legacyRecord(record!.task.key);
        if (parent?.data.state === "waiting") await rm(parent.path, { force: true });
      }
      await approval?.completed(record!);
      await clearTemporary(folder);
      return { status: "completed", merged: record!.pulls.length, required: record!.required } as const;
    }
  });
}
