import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commonPolicyDigest, pullKey } from "./pr-review.js";
import type { PublicationContext } from "./pr-review.js";
import { publishPrReview } from "./pr-review-publisher.js";
import type { ReviewCheck, ReviewComment } from "./pr-review-publisher.js";
import { github, validRepository } from "./remote-sync.js";

async function main(): Promise<void> {
  const [task, id, repository, numberText, ...rest] = process.argv.slice(2);
  const number = Number(numberText);
  if (rest.length || !task || !id || !validRepository(repository) || !Number.isSafeInteger(number) || number < 1) {
    throw new Error("사용법은 npm run pr:publish -- <작업 폴더명> <작업 ID> <owner/repo> <PR 번호>입니다.");
  }
  const project = await realpath(process.cwd());
  const config = join(project, ".worldmap");
  if (await realpath(config) !== config) throw new Error("World Map을 실행한 프로젝트에서 게시해 주세요.");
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
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("같은 PR의 게시가 진행 중입니다. 해당 실행을 확인해 주세요.");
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
    if (!result.review.commonPolicy) throw new Error("YWYP 게시는 기존 정책 판정 기록이 필요합니다.");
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
  async function write<T>(method: "POST" | "PATCH", endpoint: string, value: object): Promise<T> {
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
