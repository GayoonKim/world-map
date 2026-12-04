import { spawnSync } from "node:child_process";

const secretPatterns = [
  ["개인 키", /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/],
  ["GitHub 토큰", /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40,})\b/],
  ["OpenAI 프로젝트 키", /\bsk-proj-[A-Za-z0-9_-]{32,}/],
  ["AWS 액세스 키 ID", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
];

function git(args, { input, allowNoMatch = false } = {}) {
  const result = spawnSync("git", args, { input, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.status === 0 || (allowNoMatch && result.status === 1)) return result.stdout;
  throw new Error(`Git의 ${args[0]} 명령을 완료하지 못했습니다.`);
}

function checkStaged() {
  const paths = git(["diff", "--cached", "--no-renames", "--name-only", "--diff-filter=ACMT", "-z"])
    .split("\0").filter(Boolean);
  if (!paths.length) return;

  const ignored = new Set(git(["check-ignore", "--no-index", "--stdin", "-z"], {
    input: paths.join("\0") + "\0", allowNoMatch: true,
  }).split("\0"));

  for (const path of paths) {
    if (ignored.has(path)) {
      console.error(`Git 제외 규칙에 해당하는 파일이 스테이징되었습니다. ${JSON.stringify(path)}`);
      process.exitCode = 1;
      continue;
    }

    const patch = git(["--literal-pathspecs", "diff", "--cached", "--no-renames", "--no-ext-diff",
      "--no-textconv", "--no-color", "--unified=0", "--output-indicator-new=+", "--", path]);
    const firstHunk = patch.indexOf("\n@@ ");
    if (firstHunk === -1) continue;
    const addedLines = patch.slice(firstHunk).split("\n")
      .filter((line) => line.startsWith("+")).map((line) => line.slice(1));
    for (const [type, pattern] of secretPatterns) {
      if (!addedLines.some((line) => pattern.test(line))) continue;
      console.error(`${type} 형식의 문자열이 스테이징되었습니다. ${JSON.stringify(path)}`);
      process.exitCode = 1;
    }
  }
}

try {
  checkStaged();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

if (process.exitCode) console.error("해당 파일의 스테이징 내용을 확인한 뒤 다시 커밋하세요.");
