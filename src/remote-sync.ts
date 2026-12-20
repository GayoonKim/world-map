import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";

const exec = promisify(execFile);
const noHooks = process.platform === "win32" ? "NUL" : "/dev/null";
export type RemoteBranch = { repository: string; branch: string };
export type PullReference = { repository: string; number: number };
export type MergedPull = PullReference & { base: string; head: string; merge: string; targetTip?: string };
export type PullLookup = { ref: PullReference; branch: string; verifyTarget?: boolean };
export type GraphqlQuota = { remaining: number; resetAt: number };
export type PullReadControl = {
  blocked(): boolean;
  pause(until?: number): void;
  observeGraphqlQuota?(quota: GraphqlQuota): void;
};
export class PullQueryError extends Error {
  constructor(readonly kind: "timeout" | "rate" | "unavailable") {
    super(kind === "timeout" ? "GitHub PR 조회 시간이 초과됐습니다." :
      kind === "rate" ? "GitHub 호출 제한이 해제되면 PR 확인을 이어갑니다." :
        "GitHub PR 상태를 확인하지 못했습니다. GitHub CLI 로그인과 저장소 권한을 확인해 주세요.");
  }
}
const githubOptions = (cwd: string) => ({
  cwd, timeout: 8_000, maxBuffer: 256 * 1024,
  env: { ...process.env, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1" },
});
const pullFields = "number url state mergedAt baseRefName headRefOid mergeCommit { oid } reviewDecision";
const validPull = ({ ref, branch }: PullLookup) => validRepository(ref.repository) &&
  Number.isSafeInteger(ref.number) && ref.number > 0 && validBranch(branch);
const branchEndpoint = ({ ref, branch }: PullLookup) => "repos/" + ref.repository + "/branches/" + encodeURIComponent(branch);

export const validRepository = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z\d-]+\/(?!\.{1,2}$)[a-z\d_.-]+$/i.test(value);
export const validBranch = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z\d][a-z\d/_.-]{0,199}$/i.test(value) &&
  !value.includes("..") && !value.includes("//") && !value.endsWith("/") &&
  value.split("/").every(part => !part.startsWith(".") && !part.endsWith(".") && !part.endsWith(".lock"));
const revision = (value: unknown): value is string => typeof value === "string" && /^[a-f\d]{40}$/i.test(value);

export function githubRepository(url: string): string | undefined {
  const match = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(url);
  return validRepository(match?.[1]) ? match[1].toLowerCase() : undefined;
}

export async function git(folder: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", ["-c", "core.hooksPath=" + noHooks, "-c", "submodule.recurse=false",
    "-c", "protocol.ext.allow=never", "-C", folder, ...args], {
    timeout: 60_000, maxBuffer: 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" },
  });
  return stdout.trim();
}

export async function includesCommit(folder: string, commit: string, tip: string): Promise<boolean> {
  if (!revision(commit) || !revision(tip)) return false;
  return git(folder, "merge-base", "--is-ancestor", commit, tip).then(() => true, () => false);
}

export async function verifyPreparationRemote(folder: string, remote: RemoteBranch, commits: readonly string[],
  approvedBase?: string): Promise<string> {
  const url = await git(folder, "config", "--get", "remote.origin.url").catch(() => "");
  if (!validBranch(remote.branch) || githubRepository(url) !== remote.repository) {
    throw new Error("등록된 원격 저장소와 대상 브랜치를 확인해 주세요.");
  }
  const snapshot = "refs/world-map/preparation/" + randomUUID();
  try {
    await git(folder, "fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--refmap=",
      "origin", "refs/heads/" + remote.branch + ":" + snapshot);
    const tip = await git(folder, "rev-parse", "--verify", snapshot + "^{commit}");
    if (!revision(tip) || (approvedBase !== undefined && !await includesCommit(folder, approvedBase, tip))) {
      throw new Error("등록된 대상 브랜치에서 승인한 기준 커밋을 확인할 수 없습니다.");
    }
    const included = await Promise.all(commits.map(commit => includesCommit(folder, commit, approvedBase ?? tip)));
    if (included.includes(false)) {
      throw new Error(approvedBase ? "승인한 기준 커밋에 현재 계획의 선행 PR 병합이 포함되지 않습니다."
        : "등록된 대상 브랜치에서 선행 PR 병합을 확인할 수 없습니다.");
    }
    return tip;
  } catch (error) {
    if (error instanceof Error && !("code" in error)) throw error;
    throw new Error("원격 대상 브랜치를 확인하지 못했습니다. 연결과 접근 권한을 확인해 주세요.");
  } finally {
    await git(folder, "update-ref", "-d", snapshot);
  }
}

export async function cleanBranch(folder: string, remote: RemoteBranch): Promise<string> {
  const [url, branch, status, tip] = await Promise.all([
    git(folder, "config", "--get", "remote.origin.url"),
    git(folder, "symbolic-ref", "-q", "HEAD").catch(() => ""),
    git(folder, "status", "--porcelain", "--untracked-files=all"),
    git(folder, "rev-parse", "HEAD"),
  ]);
  if (githubRepository(url) !== remote.repository || branch !== "refs/heads/" + remote.branch || !revision(tip)) {
    throw new Error("지도용 저장소에서 지정한 원격 저장소와 기준 브랜치를 확인해 주세요.");
  }
  if (status) throw new Error("지도용 폴더에 미커밋 변경이 있습니다. 변경을 보존한 뒤 다시 확인해 주세요.");
  return tip;
}

export async function syncRemote(folder: string, remote: RemoteBranch): Promise<string> {
  const previous = await cleanBranch(folder, remote);
  const target = "refs/remotes/origin/" + remote.branch;
  try {
    await git(folder, "fetch", "--no-tags", "--no-recurse-submodules", "origin", "+refs/heads/" + remote.branch + ":" + target);
  } catch {
    throw new Error("원격 브랜치를 확인하지 못했습니다. Git 연결과 저장소 접근 권한을 확인해 주세요.");
  }
  if (await cleanBranch(folder, remote) !== previous) {
    throw new Error("원격 확인 중 지도용 브랜치가 바뀌었습니다. 다음 갱신에서 다시 확인합니다.");
  }
  const next = await git(folder, "rev-parse", "--verify", target);
  if (!await includesCommit(folder, previous, next)) {
    throw new Error("지도용 로컬 브랜치와 원격 브랜치가 갈라졌습니다. 두 브랜치의 변경을 확인해 주세요.");
  }
  if (next !== previous) {
    try {
      await git(folder, "merge", "--ff-only", "--no-edit", "--no-overwrite-ignore", next);
    } catch {
      throw new Error("지도용 폴더에 원격 변경을 반영하지 못했습니다. 같은 경로의 로컬 파일과 Git 상태를 확인해 주세요.");
    }
  }
  if (await cleanBranch(folder, remote) !== next) throw new Error("병합 코드가 반영된 로컬 브랜치를 확인해 주세요.");
  return next;
}

export async function github(folder: string, args: string[]): Promise<unknown> {
  try {
    const { stdout } = await exec("gh", args, githubOptions(folder));
    return JSON.parse(stdout);
  } catch {
    throw new PullQueryError("unavailable");
  }
}

export async function finishPull(folder: string, ref: PullReference, head: string,
  method: "merge" | "squash" | "rebase", recheck: () => Promise<void>, watchIntervalSeconds = 3): Promise<void> {
  if (!validRepository(ref.repository) || !Number.isSafeInteger(ref.number) || ref.number <= 0 || !revision(head)) {
    throw new Error("병합을 승인한 PR과 커밋을 확인해 주세요.");
  }
  const args = [String(ref.number), "--repo", "github.com/" + ref.repository];
  try {
    await exec("gh", ["pr", "checks", ...args, "--required", "--watch", "--interval", String(watchIntervalSeconds)],
      { ...githubOptions(folder), timeout: 120_000 });
  } catch (error) {
    const failure = error as { code?: unknown; stderr?: unknown };
    // gh reports an empty check list as exit 1. GitHub still enforces its merge rules.
    const noRequired = failure.code === 1 && typeof failure.stderr === "string" &&
      /^no (?:required )?checks reported on the '[^\r\n]+' branch$/.test(failure.stderr.trim());
    if (!noRequired) throw new Error("PR 필수 검사의 통과를 확인하지 못했습니다. 검사 상태를 확인한 뒤 다시 실행해 주세요.");
  }
  await recheck();
  await exec("gh", ["pr", "merge", ...args, "--match-head-commit", head, "--" + method], githubOptions(folder));
}

async function confirmPull({ ref, branch, verifyTarget }: PullLookup, response: unknown,
  readBranch: () => Promise<unknown>): Promise<MergedPull | undefined> {
  const result = response as {
    number?: number; url?: string; state?: string; mergedAt?: string; baseRefName?: string; headRefOid?: string;
    mergeCommit?: { oid?: string }; reviewDecision?: string | null;
  } | null | undefined;
  if (!result || result.number !== ref.number || typeof result.url !== "string" ||
      result.url.toLowerCase() !== "https://github.com/" + ref.repository.toLowerCase() + "/pull/" + ref.number ||
      result.baseRefName !== branch) throw new Error("계획에 연결된 PR과 지도용 목표 브랜치를 확인해 주세요.");
  if (result.state !== "MERGED" || !result.mergedAt || !revision(result.headRefOid) || !revision(result.mergeCommit?.oid)) return;
  const approved = result.reviewDecision === "APPROVED";
  if (!approved && result.reviewDecision) throw new Error("연결된 PR의 필요한 리뷰 승인을 확인해 주세요.");
  let targetTip: string | undefined;
  if (!approved || verifyTarget) {
    const settings = await readBranch() as { protected?: boolean; name?: string; commit?: { sha?: string } };
    if (settings?.name !== branch || (!approved && settings.protected !== false)) {
      throw new Error("목표 브랜치의 리뷰 요건이 충족됐는지 확인해 주세요.");
    }
    if (verifyTarget) {
      if (!revision(settings.commit?.sha)) throw new Error("등록 대상 브랜치의 최신 커밋을 확인해 주세요.");
      targetTip = settings.commit.sha;
    }
  }
  return { ...ref, base: branch, head: result.headRefOid, merge: result.mergeCommit!.oid!, ...(targetTip ? { targetTip } : {}) };
}

export async function mergedPull(folder: string, ref: PullReference, branch: string, verifyTarget = false): Promise<MergedPull | undefined> {
  const target = { ref, branch, verifyTarget };
  if (!validPull(target)) return;
  const result = await github(folder, ["pr", "view", String(ref.number), "--repo", "github.com/" + ref.repository, "--json",
    "number,url,state,mergedAt,baseRefName,headRefOid,mergeCommit,reviewDecision"]);
  return confirmPull(target, result, () => github(folder, ["api", "--hostname", "github.com", branchEndpoint(target)]));
}

type GraphEnvelope = {
  data?: Record<string, Record<string, unknown> | null> | null;
  errors?: { path?: unknown; type?: string; message?: string }[];
  message?: string;
};

async function githubResponse(folder: string, endpoint: string[], control: PullReadControl) {
  if (control.blocked()) throw new PullQueryError("rate");
  let output: string;
  try {
    ({ stdout: output } = await exec("gh", ["api", "--hostname", "github.com", "--include", ...endpoint], githubOptions(folder)));
  } catch (error) {
    const failure = error as { stdout?: string; killed?: boolean; code?: number };
    if (failure.killed) throw new PullQueryError("timeout");
    if (failure.code !== 1 || !failure.stdout) throw new PullQueryError("unavailable");
    output = failure.stdout;
  }
  const separator = /\r?\n\r?\n/.exec(output);
  if (!separator) throw new PullQueryError("unavailable");
  const [line, ...raw] = output.slice(0, separator.index).split(/\r?\n/);
  const status = Number(/^HTTP\/\S+\s+(\d{3})\b/.exec(line)?.[1]);
  if (!status) throw new PullQueryError("unavailable");
  const headers = new Headers();
  for (const value of raw) {
    const at = value.indexOf(":");
    if (at > 0) headers.append(value.slice(0, at), value.slice(at + 1).trim());
  }
  let body: GraphEnvelope | undefined;
  try { body = JSON.parse(output.slice(separator.index + separator[0].length)); } catch {}
  const errors = Array.isArray(body?.errors) ? body.errors : [];
  const remaining = headers.get("x-ratelimit-remaining");
  const reset = headers.get("x-ratelimit-reset");
  if (endpoint[0] === "graphql" && remaining !== null && /^\d+$/.test(remaining) && reset !== null && /^\d+$/.test(reset)) {
    const quota = { remaining: Number(remaining), resetAt: Number(reset) * 1_000 };
    if (Number.isSafeInteger(quota.remaining) && Number.isSafeInteger(quota.resetAt)) control.observeGraphqlQuota?.(quota);
  }
  const exhausted = remaining === "0";
  const retry = headers.get("retry-after");
  const limited = status === 429 || retry !== null ||
    errors.some(error => error?.type === "RATE_LIMITED" || /rate limit/i.test(error?.message ?? "")) ||
    (status === 403 && (exhausted || /rate limit/i.test(body?.message ?? "")));
  const now = Date.now();
  const resetAt = exhausted ? Number(reset) * 1_000 : 0;
  const expiredPrimary = resetAt > 0 && resetAt <= now;
  const secondary = status === 429 || retry !== null ||
    [body?.message, ...errors.map(error => error?.message)].some(message => /secondary rate limit/i.test(message ?? ""));
  if (secondary || (!expiredPrimary && (exhausted || limited))) {
    const retryAt = retry && /^\d+$/.test(retry) ? now + Number(retry) * 1_000 : retry ? Date.parse(retry) : 0;
    const until = Math.max(resetAt, retryAt || 0);
    control.pause(Number.isFinite(until) && until > now ? until : undefined);
  }
  if (limited && !(status === 200 && body?.data)) throw new PullQueryError("rate");
  if (status === 502 || status === 504 || (!body?.data && errors.some(error => /timed? out|timeout|respond to your request in time/i.test(error?.message ?? "")))) {
    throw new PullQueryError("timeout");
  }
  if (status < 200 || status >= 300 || !body) throw new PullQueryError("unavailable");
  return { body, errors, limited };
}

export async function mergedPullBatch(folder: string, targets: readonly PullLookup[], control: PullReadControl) {
  const repositories = new Map<string, { alias: string; pulls: string[] }>();
  const selections = targets.map((target, index) => {
    const { ref } = target;
    if (!validPull(target) || ref.number > 2_147_483_647) return;
    const name = ref.repository.toLowerCase();
    let group = repositories.get(name);
    if (!group) {
      group = { alias: "r" + repositories.size, pulls: [] };
      repositories.set(name, group);
    }
    const pull = "p" + index;
    group.pulls.push(pull + ":pullRequest(number:" + ref.number + "){...PullFields}");
    return { repository: group.alias, pull };
  });
  if (!repositories.size) return targets.map(() => Promise.resolve(undefined));
  const groups = [...repositories].map(([repository, group]) => {
    const [owner, name] = repository.split("/");
    return group.alias + ":repository(owner:" + JSON.stringify(owner) + ",name:" + JSON.stringify(name) +
      "){" + group.pulls.join(" ") + "}";
  });
  const query = "query{" + groups.join(" ") + "} fragment PullFields on PullRequest{" + pullFields + "}";
  const { body, errors, limited } = await githubResponse(folder, ["graphql", "-f", "query=" + query], control);
  const rate = new PullQueryError(limited ? "rate" : "unavailable");
  if (!body.data || errors.some(error => {
    const path = error?.path;
    return !Array.isArray(path) || !selections.some(entry =>
      entry && entry.repository === path[0] && (path.length === 1 || entry.pull === path[1]));
  })) throw rate;

  const branches = new Map<string, Promise<unknown>>();
  let previous: Promise<unknown> = Promise.resolve();
  function readBranch(target: PullLookup) {
    const endpoint = branchEndpoint(target);
    let result = branches.get(endpoint);
    if (!result) {
      result = previous.catch(() => {}).then(async () => (await githubResponse(folder, [endpoint], control)).body);
      previous = result;
      branches.set(endpoint, result);
    }
    return result;
  }
  return targets.map(async (target, index) => {
    const entry = selections[index];
    if (!entry) return;
    const item = body.data?.[entry.repository]?.[entry.pull];
    if (!item || errors.some(({ path }) => Array.isArray(path) && path[0] === entry.repository &&
      (path.length === 1 || path[1] === entry.pull))) throw rate;
    return confirmPull(target, item, () => readBranch(target));
  });
}
