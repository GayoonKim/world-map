import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commonPolicyDigest, pullKey } from "./pr-review.js";
import type { PublicationContext } from "./pr-review.js";
import { mergeReviewedPull } from "./pr-review-merge.js";
import { publishPrReview } from "./pr-review-publisher.js";
import type { ReviewCheck, ReviewComment } from "./pr-review-publisher.js";
import { github, mergedPull, validBranch, validRepository } from "./remote-sync.js";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const merge = args[0] === "--merge";
  const [task, id, repository, numberText, ...rest] = merge ? args.slice(1) : args;
  const number = Number(numberText);
  const base = merge && rest.length === 1 && validBranch(rest[0]) ? rest[0] : undefined;
  if ((merge ? !base : rest.length > 0) || !task || !id || !validRepository(repository) ||
      !Number.isSafeInteger(number) || number < 1) {
    throw new Error(merge
      ? "사용법은 npm run pr:merge -- <작업 폴더명> <작업 ID> <owner/repo> <PR 번호> <대상 브랜치>입니다."
      : "사용법은 npm run pr:publish -- <작업 폴더명> <작업 ID> <owner/repo> <PR 번호>입니다.");
  }
  const project = await realpath(process.cwd());
  const config = join(project, ".worldmap");
  if (await realpath(config) !== config) throw new Error("World Map을 실행한 프로젝트에서 실행해 주세요.");
  const port = (await readFile(join(config, "browser-port"), "utf8")).trim();
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error("실행 중인 World Map의 포트를 확인해 주세요.");
  }
  const ref = { repository: repository.toLowerCase(), number };
  const query = new URLSearchParams({ task, id, pullRepository: ref.repository, pull: String(number) });
  const prefix = "repos/" + ref.repository;
  const issue = prefix + "/issues/" + number + "/comments";
  const directory = join(config, "pr-review-publication");
  await mkdir(directory, { mode: 0o700 }).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  });
  if (await realpath(directory) !== directory || !(await lstat(directory)).isDirectory()) {
    throw new Error("PR 게시 기록 폴더의 실제 경로를 확인해 주세요.");
  }
  const key = createHash("sha256").update(pullKey(ref)).digest("hex");
  const lock = join(directory, key);
  await mkdir(lock, { mode: 0o700 }).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("같은 PR의 게시 또는 병합이 진행 중입니다. 해당 실행을 확인해 주세요.");
    throw error;
  });
  const api = (args: string[]) => github(project, ["api", "--hostname", "github.com", ...args]);
  async function load(): Promise<PublicationContext> {
    const response = await fetch("http://127.0.0.1:" + port + "/api/task-pr-review?" + query,
      { redirect: "error", signal: AbortSignal.timeout(20_000) });
    const result = await response.json() as PublicationContext & { error?: string };
    const projectId = createHash("sha256").update(project).digest("hex");
    if (!response.ok || response.headers.get("X-World-Map-Project") !== projectId ||
        !result.review || pullKey(result.review) !== pullKey(ref)) {
      throw new Error(result.error ?? "같은 World Map에서 최신 PR 판정을 확인해 주세요.");
    }
    if (await commonPolicyDigest() !== result.review.commonPolicy) throw new Error("YWYP 공통 기준이 달라졌습니다. 최신 기준으로 다시 판정해 주세요.");
    if (result.review.projectPolicy) {
      const path = (result.review.projectPolicyPath ?? "REVIEW.md").split("/").map(encodeURIComponent).join("/");
      const basis = await api([prefix + "/contents/" + path + "?ref=" + result.review.base]) as { content?: string; encoding?: string };
      if (basis.encoding !== "base64" || !basis.content ||
          createHash("sha256").update(Buffer.from(basis.content, "base64")).digest("hex") !== result.review.projectPolicy) {
        throw new Error("대상 브랜치의 REVIEW.md 기준으로 다시 판정해 주세요.");
      }
    }
    return result;
  }
  async function write<T>(method: "POST" | "PATCH" | "PUT", endpoint: string, value: object): Promise<T> {
    const temp = await mkdtemp(join(tmpdir(), "worldmap-pr-publication-"));
    try {
      const file = join(temp, "input.json");
      await writeFile(file, JSON.stringify(value), { mode: 0o600, flag: "wx" });
      return await api(["--method", method, endpoint, "--input", file]) as T;
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
  try {
    if (base) {
      const result = await mergeReviewedPull(base, {
        load,
        async check(review) {
          const pull = await github(project, ["pr", "view", String(number), "--repo", "github.com/" + ref.repository,
            "--json", "number,url,state,isDraft,headRefOid,baseRefName,baseRefOid,mergeStateStatus,reviewDecision"]) as {
            number?: number; url?: string; state?: string; isDraft?: boolean; headRefOid?: string; baseRefName?: string;
            baseRefOid?: string; mergeStateStatus?: string; reviewDecision?: string;
          };
          if (pull?.number !== number || pull.url?.toLowerCase() !== "https://github.com/" + ref.repository + "/pull/" + number ||
              pull.state !== "OPEN" || pull.isDraft !== false || pull.headRefOid !== review.head ||
              pull.baseRefName !== base || pull.baseRefOid !== review.base) {
            throw new Error("PR의 최신 커밋과 기준 브랜치를 다시 검증해 주세요.");
          }
          if (pull.reviewDecision === "REVIEW_REQUIRED" || pull.reviewDecision === "CHANGES_REQUESTED") {
            return { status: "review", reason: "GitHub에서 사람 리뷰 또는 요청한 변경이 남아 있습니다.",
              nextAction: "GitHub PR에서 담당자 리뷰와 요청 사항을 확인해 주세요." };
          }
          if (pull.mergeStateStatus !== "CLEAN") {
            throw new Error("GitHub의 병합 조건이 충족되지 않았습니다. 최신 리뷰와 검사 상태를 확인해 주세요.");
          }
        },
        async merge(head) {
          await write("PUT", prefix + "/pulls/" + number + "/merge", { sha: head, merge_method: "merge" });
        },
        confirm: () => mergedPull(project, ref, base),
        async matchesParents(merge, baseCommit, head) {
          const result = await api([prefix + "/git/commits/" + merge]) as {
            sha?: string; parents?: { sha?: string }[];
          };
          return result?.sha === merge && result.parents?.length === 2 &&
            result.parents[0].sha === baseCommit && result.parents[1].sha === head;
        },
      });
      console.log(JSON.stringify(result));
      if (result.status !== "merged") process.exitCode = 1;
      return;
    }
    const actor = process.env.WORLDMAP_REVIEW_PUBLISHER ?? (await api(["user"]) as { login?: string }).login;
    if (!actor || !/^[a-z\d-]+(?:\[bot\])?$/i.test(actor)) throw new Error("GitHub 게시 계정을 확인해 주세요.");
    const published = await publishPrReview(load, {
      comments: async () => (await api(["--paginate", "--slurp", issue + "?per_page=100"]) as ReviewComment[][]).flat(),
      checks: async head => (await api(["--paginate", "--slurp", prefix + "/commits/" + head +
        "/check-runs?per_page=100&filter=all"]) as { check_runs: ReviewCheck[] }[]).flatMap(page => page.check_runs),
      comment: (body, commentId) => commentId === undefined ? write("POST", issue, { body }) :
        write("PATCH", prefix + "/issues/comments/" + commentId, { body }),
      check: (input, checkId) => {
        if (checkId === undefined) return write("POST", prefix + "/check-runs", input);
        const { head_sha, ...update } = input;
        return write("PATCH", prefix + "/check-runs/" + checkId, update);
      },
    }, actor);
    console.log(JSON.stringify(published));
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

void main().catch(error => { console.error((error as Error).message); process.exitCode = 1; });
