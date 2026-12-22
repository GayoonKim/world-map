import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { finishKey, readFinishFile, withFinishLock, writeFinishFile } from "./finish-record.js";
import { RequestError } from "./local-http.js";
import type { PullRequestReference } from "./plan.js";
import { currentPull, matchesPull, type CurrentPull, type ReviewBasis } from "./pr-review.js";
import { registeredRepositories, verifyWorktree } from "./registered-repositories.js";
import { git, githubRepository } from "./remote-sync.js";

const worldMapRepository = "gayoonkim/world-map";
const exec = promisify(execFile);
const maxOutput = 8 * 1024 * 1024;
const verificationError = "최신 PR 커밋의 CI 통과 또는 유효한 로컬 Mac 검사 기록과 필요한 리뷰 승인을 확인해 주세요.";

type LocalVerification = ReviewBasis & {
  schemaVersion: 1;
  platform: "darwin";
  node: string;
  completedAt: string;
  testOutput: string;
};

function recordPath(config: string, ref: PullRequestReference, head: string) {
  return join(config, "local-pr-verification", finishKey(JSON.stringify([ref.repository, ref.number, head])) + ".json");
}

function passingTests(output: string) {
  const summary = /(?:^|\n)# tests (\d+)\r?\n# suites \d+\r?\n# pass (\d+)\r?\n# fail 0\r?\n# cancelled 0\r?\n# skipped 0\r?\n# todo 0\r?\n# duration_ms [\d.]+$/.exec(output.trimEnd());
  const count = Number(summary?.[1]);
  return Number.isSafeInteger(count) && count > 0 && count === Number(summary?.[2]) ? count : undefined;
}

export async function phaseVerification(config: string, ref: PullRequestReference, current: CurrentPull): Promise<string | undefined> {
  if (current.reviewDecision === "CHANGES_REQUESTED" || current.reviewDecision === "REVIEW_REQUIRED") return;
  if (current.checks === "success") return "github";
  if (!current.noChecks || ref.repository !== worldMapRepository || current.baseRef !== "main") return;
  const record = await readFinishFile<LocalVerification>(recordPath(config, ref, current.head), maxOutput * 3).catch(() => undefined);
  if (record?.schemaVersion !== 1 || record.platform !== "darwin" || record.repository !== ref.repository ||
      record.number !== ref.number || !matchesPull(record, current) || typeof record.node !== "string" ||
      !Number.isFinite(Date.parse(record.completedAt)) || typeof record.testOutput !== "string" || !passingTests(record.testOutput)) return;
  return createHash("sha256").update(JSON.stringify(record)).digest("hex");
}

export async function requirePhaseVerification(config: string, ref: PullRequestReference, current: CurrentPull, approved?: unknown) {
  const verification = await phaseVerification(config, ref, current);
  if (!verification || (verification === "github" ? approved !== undefined : approved !== verification)) {
    throw new RequestError(409, verificationError);
  }
}

export async function verifyPr(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: {
    pr: { type: "string" }, project: { type: "string" }, worktree: { type: "string" },
  } });
  if (!values.pr || !/^[1-9]\d*$/.test(values.pr) || !Number.isSafeInteger(Number(values.pr))) {
    throw new Error("world-map verify-pr --pr 번호 [--project 경로] [--worktree 경로]로 실행해 주세요.");
  }
  if (process.platform !== "darwin") throw new Error("로컬 PR 검사는 Mac에서 실행해 주세요.");
  const project = await realpath(resolve(values.project ?? process.cwd()));
  const worktree = await realpath(resolve(values.worktree ?? process.cwd()));
  const config = join(project, ".worldmap");
  const registered = await registeredRepositories(join(config, "repository.json"));
  const repo = [...registered.values()].find(repo => repo.remote?.repository === worldMapRepository && repo.remote.branch === "main");
  if (!repo || githubRepository(await git(repo.path, "config", "--get", "remote.origin.url")) !== worldMapRepository) {
    throw new Error("이 프로젝트에 World Map 저장소와 main 브랜치를 등록해 주세요.");
  }
  if (worktree !== await realpath(repo.path)) await verifyWorktree(worktree, repo.path);
  const ref = { repository: worldMapRepository, number: Number(values.pr) };
  const pull = await currentPull(project, ref);
  if (!pull.open || pull.draft || pull.baseRef !== "main" || await git(worktree, "rev-parse", "HEAD") !== pull.head) {
    throw new Error("열려 있는 World Map PR의 최신 커밋으로 작업 공간을 맞춰 주세요.");
  }

  const path = recordPath(config, ref, pull.head);
  const folder = join(config, "local-pr-verification");
  await withFinishLock(config, finishKey(path), async () => {
    await mkdir(folder, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    if (await realpath(folder) !== folder) throw new Error("로컬 PR 검사 기록 경로를 확인해 주세요.");
    await rm(path, { force: true });
    const isolated = await mkdtemp(join(tmpdir(), "worldmap-pr-tests-"));
    try {
      const archive = join(isolated, "source.tar");
      const source = join(isolated, "source");
      await mkdir(source);
      await git(worktree, "archive", "--format=tar", "--output=" + archive, pull.head);
      await exec("tar", ["-xf", archive, "-C", source]);
      const env = { ...process.env };
      // Start a standalone test runner even when the CLI is invoked by a Node test.
      delete env.NODE_TEST_CONTEXT;
      const npm = (command: "ci" | "test") => exec("npm", [command], {
        cwd: source, env, timeout: 20 * 60_000, maxBuffer: maxOutput,
      })
        .catch((error: { stdout?: string; stderr?: string }) => {
          if (error.stdout) process.stdout.write(error.stdout);
          if (error.stderr) process.stderr.write(error.stderr);
          throw new Error("npm " + command + " 실행이 실패했습니다. 검사 출력을 확인해 주세요.");
        });
      await npm("ci");
      const { stdout: testOutput } = await npm("test");
      const count = passingTests(testOutput);
      if (!count) {
        process.stdout.write(testOutput);
        throw new Error("전체 테스트의 TAP 통과 결과를 확인할 수 없습니다.");
      }
      const latest = await currentPull(project, ref);
      const basis = { ...ref, head: pull.head, base: pull.base, baseRef: pull.baseRef };
      if (!latest.open || latest.draft || !matchesPull(basis, latest)) {
        throw new Error("검사 중 PR 커밋 또는 기준 브랜치가 바뀌었습니다. 최신 커밋에서 다시 실행해 주세요.");
      }
      const record: LocalVerification = {
        ...basis, schemaVersion: 1, platform: "darwin", node: process.version, completedAt: new Date().toISOString(), testOutput,
      };
      await writeFinishFile(path, record);
      console.log(ref.repository + "#" + ref.number + " " + pull.head + " macOS 테스트 " + count + "개 통과");
      console.log(path);
    } finally { await rm(isolated, { recursive: true, force: true }); }
  });
}
