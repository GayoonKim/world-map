import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { parseReviewFile, reviewView } from "../dist/pr-review.js";
import { publishPrReview } from "../dist/pr-review-publisher.js";

const base = { repository: "Team/Fixture", number: 12, head: "1".repeat(40), base: "2".repeat(40), baseRef: "main" };
const planVersion = "4".repeat(64);
const waiting = { ...base, status: "review", reason: "공용 코드가 바뀌었습니다.", nextAction: "두 화면을 확인해 주세요.",
  owner: "기능 담당", source: { path: "src/fixture.ts", line: 3 } };
const passed = { ...base, status: "pass" };
const file = (value, schemaVersion = 2) => parseReviewFile({ schemaVersion, planVersion, reviews: [value] });
const context = (value, approved = true) => ({ planVersion, approved, review: file(value).reviews[0] });

function publisher() {
  const comments = [];
  const checks = [];
  let nextId = 1;
  const client = {
    comments: async () => comments,
    checks: async head => checks.filter(item => item.head_sha === head),
    comment: async (body, id) => {
      const entry = { id: id ?? nextId++, body, user: { login: "tester" } };
      if (id === undefined) comments.push(entry);
      else comments[comments.findIndex(comment => comment.id === id)] = entry;
      return entry;
    },
    check: async (input, id) => {
      const entry = { ...input, id: id ?? nextId++ };
      if (id === undefined) checks.push(entry);
      else checks[checks.findIndex(check => check.id === id)] = entry;
      return entry;
    },
  };
  return { client, comments, checks };
}

test("공통 판정 항목으로 새 검토 기록과 이전 버전의 기록을 읽는다", () => {
  const current = file(passed).reviews[0];
  assert.deepEqual(current, { ...passed, repository: "team/fixture" });
  const previous = { commonPolicy: "3".repeat(64), risk: "low", planMatched: true,
    verification: { author: "작성자", reviewer: "검증 담당", head: base.head, evidence: "실행 기록" } };
  for (const record of [passed, waiting]) {
    assert.deepEqual(file({ ...record, ...previous }, 1).reviews, file(record).reviews);
  }
});

test("PR 검토 원문의 버전과 증거, 코드 위치 및 검사 로그 주소를 확인한다", () => {
  assert.equal(file(waiting).reviews[0].repository, "team/fixture");
  assert.throws(() => file({ ...waiting, source: { path: "../other.ts", line: 2 } }), /경로/);
  assert.throws(() => file({ ...waiting, log: "https://example.com/Team/Fixture/actions/runs/3" }), /검사 실행 주소/);
  assert.throws(() => file({ ...passed, head: "잘못된 커밋" }), /최신 커밋/);
  assert.throws(() => file({ ...passed, status: "unknown" }), /판정 상태/);
  assert.throws(() => parseReviewFile({ schemaVersion: 2, planVersion, reviews: [waiting, waiting] }), /하나만/);
  assert.equal(reviewView(file(waiting).reviews[0], { ...base, open: true, draft: false }, true).status, "review");
  assert.equal(reviewView(file(passed).reviews[0], { ...base, open: true, draft: true }, true), undefined);
  assert.equal(reviewView(file(passed).reviews[0], { ...base, open: true, draft: false, head: base.base }, true).status, "hold");
  assert.equal(reviewView(file(passed).reviews[0], { ...base, open: true, draft: false }, false).status, "hold");
});

test("같은 PR의 요약 댓글을 갱신하고, 검증을 통과한 커밋에만 Check를 남긴다", async () => {
  const { client, comments, checks } = publisher();
  const first = await publishPrReview(async () => context(waiting), client, "tester");
  const nextHead = "5".repeat(40);
  const second = await publishPrReview(async () => context({ ...waiting, status: "hold", head: nextHead,
    nextAction: "실행 증거를 연결해 주세요." }), client, "tester");
  assert.equal(comments.length, 1);
  assert.equal(first.commentId, second.commentId);
  assert.match(comments[0].body, /5555555/);
  assert.match(comments[0].body, /실행 증거를 연결해 주세요/);
  assert.equal(checks.length, 0);
  await assert.rejects(publishPrReview(async () => context(passed, false), client, "tester"), /승인 계획/);
  const success = await publishPrReview(async () => context(passed), client, "tester");
  const repeated = await publishPrReview(async () => context(passed), client, "tester");
  assert.equal(success.commentId, first.commentId);
  assert.equal(success.checkId, repeated.checkId);
  assert.equal(checks.length, 1);
  assert.equal(checks[0].head_sha, base.head);
  assert.equal(checks[0].conclusion, "success");
  assert.equal(checks[0].name, "World Map PR 판정");
  assert.match(checks[0].output.summary, /검토 기록에 통과가 저장/);
  const reopened = await publishPrReview(async () => context(waiting), client, "tester");
  assert.equal(reopened.checkId, success.checkId);
  assert.equal(checks[0].conclusion, "action_required");
});

test("게시 응답을 잃은 뒤 재시도해도 댓글과 검사를 중복 생성하지 않는다", async () => {
  const { client, comments, checks } = publisher();
  const post = client.comment;
  const setCheck = client.check;
  client.comment = async (...args) => { await post(...args); throw new Error("응답 유실"); };
  await assert.rejects(publishPrReview(async () => context(waiting), client, "tester"), /응답 유실/);
  client.comment = post;
  await publishPrReview(async () => context(waiting), client, "tester");
  assert.equal(comments.length, 1);
  client.check = async (...args) => { await setCheck(...args); throw new Error("응답 유실"); };
  await assert.rejects(publishPrReview(async () => context(passed), client, "tester"), /응답 유실/);
  client.check = setCheck;
  await publishPrReview(async () => context(passed), client, "tester");
  assert.equal(checks.length, 1);
  assert.equal(comments.length, 1);
});

test("판정 기준이 달라지면 현재 커밋에 오래된 판정을 게시하지 않는다", async () => {
  const { client, comments, checks } = publisher();
  let calls = 0;
  const changed = { ...waiting, head: "9".repeat(40) };
  await assert.rejects(publishPrReview(async () => context(calls++ ? changed : waiting), client, "tester"), /기준이 바뀌었습니다/);
  assert.deepEqual(comments, []);
  assert.deepEqual(checks, []);
});

test("수동 게시 CLI가 별도 정책 조회 없이 공통 검토 기록으로 Check를 게시한다", async t => {
  const project = await realpath(await mkdtemp(join(tmpdir(), "worldmap-review-cli-")));
  t.after(() => rm(project, { recursive: true, force: true }));
  const config = join(project, ".worldmap");
  const output = join(project, "check.json");
  await mkdir(config);
  await writeFile(join(project, "gh"), `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const endpoint = args.at(-1);
if (args.includes("--method")) {
  const index = args.indexOf("--method");
  if (args[index + 1] !== "POST" || args[index + 2] !== "repos/team/fixture/check-runs") process.exit(1);
  fs.copyFileSync(endpoint, ${JSON.stringify(output)}, fs.constants.COPYFILE_EXCL);
  console.log(JSON.stringify({ id: 17 }));
} else if (endpoint === "repos/team/fixture/issues/12/comments?per_page=100") {
  console.log("[[]]");
} else if (endpoint === ${JSON.stringify("repos/team/fixture/commits/" + base.head + "/check-runs?per_page=100&filter=all")}) {
  console.log('[{"check_runs":[]}]');
} else {
  process.exit(1);
}
`, { mode: 0o755 });
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    if (url.pathname !== "/api/task-pr-review" || url.searchParams.get("pull") !== "12") {
      response.writeHead(404).end();
      return;
    }
    response.setHeader("X-World-Map-Project", createHash("sha256").update(project).digest("hex"));
    response.end(JSON.stringify(context(passed)));
  }).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  await writeFile(join(config, "browser-port"), String(server.address().port));

  const cli = fileURLToPath(new URL("../dist/pr-review-cli.js", import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [cli, "photo", "photo-size", "team/fixture", "12"], {
    cwd: project, timeout: 8_000,
    env: { ...process.env, PATH: [project, process.env.PATH].join(delimiter), WORLDMAP_REVIEW_PUBLISHER: "tester" },
  });
  assert.deepEqual(JSON.parse(stdout), { head: base.head, checkId: 17 });
  const check = JSON.parse(await readFile(output, "utf8"));
  assert.equal(check.name, "World Map PR 판정");
  assert.equal(check.head_sha, base.head);
  assert.equal(check.conclusion, "success");
});
