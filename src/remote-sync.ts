import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const noHooks = process.platform === "win32" ? "NUL" : "/dev/null";
export type RemoteBranch = { repository: string; branch: string };
export type PullReference = { repository: string; number: number };
export type MergedPull = PullReference & { base: string; head: string; merge: string };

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
    const { stdout } = await exec("gh", args, { cwd: folder, timeout: 8_000, maxBuffer: 256 * 1024,
      env: { ...process.env, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1" } });
    return JSON.parse(stdout);
  } catch {
    throw new Error("GitHub PR 상태를 확인하지 못했습니다. GitHub CLI 로그인과 저장소 권한을 확인해 주세요.");
  }
}

export async function mergedPull(folder: string, ref: PullReference, branch: string): Promise<MergedPull | undefined> {
  if (!validRepository(ref.repository) || !Number.isSafeInteger(ref.number) || ref.number < 1 || !validBranch(branch)) return;
  const result = await github(folder, ["pr", "view", String(ref.number), "--repo", "github.com/" + ref.repository, "--json",
    "number,url,state,mergedAt,baseRefName,headRefOid,mergeCommit,reviewDecision"]) as {
    number?: number; url?: string; state?: string; mergedAt?: string; baseRefName?: string; headRefOid?: string;
    mergeCommit?: { oid?: string }; reviewDecision?: string | null;
  };
  if (!result || result.number !== ref.number ||
      result.url?.toLowerCase() !== "https://github.com/" + ref.repository.toLowerCase() + "/pull/" + ref.number ||
      result.baseRefName !== branch) throw new Error("계획에 연결된 PR과 지도용 목표 브랜치를 확인해 주세요.");
  if (result.state !== "MERGED" || !result.mergedAt || !revision(result.headRefOid) || !revision(result.mergeCommit?.oid)) return;
  if (result.reviewDecision !== "APPROVED") {
    if (result.reviewDecision) throw new Error("연결된 PR의 필요한 리뷰 승인을 확인해 주세요.");
    const settings = await github(folder, ["api", "--hostname", "github.com", "repos/" + ref.repository +
      "/branches/" + encodeURIComponent(branch)]) as { protected?: boolean; name?: string };
    if (settings?.name !== branch || settings.protected !== false) {
      throw new Error("목표 브랜치의 리뷰 요건이 충족됐는지 확인해 주세요.");
    }
  }
  return { ...ref, base: branch, head: result.headRefOid, merge: result.mergeCommit!.oid! };
}
