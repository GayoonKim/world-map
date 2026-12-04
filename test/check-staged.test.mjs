import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("커밋 전 검사에서 제외 파일과 새 키 문자열을 값 노출 없이 차단한다", async (t) => {
  const repository = await mkdtemp(join(tmpdir(), "worldmap-git-test-"));
  t.after(() => rm(repository, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

  function git(args, expectedStatus = 0) {
    const result = spawnSync("git", ["-c", "user.name=검사", "-c", "user.email=check@example.invalid", ...args],
      { cwd: repository, env, encoding: "utf8" });
    assert.equal(result.status, expectedStatus, `Git ${args[0]} 종료 상태가 예상과 다릅니다.`);
    return result.stderr;
  }

  git(["init", "--quiet"]);
  for (const name of [".githooks", "scripts"]) await mkdir(join(repository, name));
  for (const name of [".gitignore", ".githooks/pre-commit", "scripts/check-staged.mjs"]) {
    await copyFile(new URL(`../${name}`, import.meta.url), join(repository, name));
  }
  await chmod(join(repository, ".githooks/pre-commit"), 0o755);
  git(["config", "--local", "core.hooksPath", ".githooks"]);

  await writeFile(join(repository, ".env.example"), "SERVICE_TOKEN=\n");
  git(["add", ".gitignore", ".env.example"]);
  git(["commit", "--quiet", "-m", "예시 설정"]);

  const privatePath = ".env.local";
  await writeFile(join(repository, privatePath), "검사용 임의 텍스트\n");
  git(["add", "-f", privatePath]);
  assert.match(git(["commit", "--quiet", "-m", "제외 파일"], 1), /제외 규칙.*\.env\.local/);
  git(["restore", "--staged", privatePath]);

  const fakeToken = "github_" + "pat_" + "x".repeat(40);
  const source = "예시 [사진].txt";
  await writeFile(join(repository, source), `SERVICE_TOKEN=${fakeToken}\n`);
  git(["--literal-pathspecs", "add", "--", source]);
  await writeFile(join(repository, source), "SERVICE_TOKEN=\n");
  const output = git(["commit", "--quiet", "-m", "스테이징된 예시 키"], 1);
  assert.ok(output.includes(source));
  assert.match(output, /GitHub 토큰/);
  assert.ok(!output.includes(fakeToken));

  git(["--literal-pathspecs", "add", "--", source]);
  git(["commit", "--quiet", "-m", "정리한 예시"]);
});
