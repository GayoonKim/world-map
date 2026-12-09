import assert from "node:assert/strict";
import { test } from "node:test";
import { parseReviewFile, reviewView } from "../dist/pr-review.js";
import { mergeReviewedPull } from "../dist/pr-review-merge.js";
import { publishPrReview } from "../dist/pr-review-publisher.js";

const base = { repository: "Team/Fixture", number: 12, head: "1".repeat(40), base: "2".repeat(40), baseRef: "main",
  commonPolicy: "3".repeat(64) };
const planVersion = "4".repeat(64);
const waiting = { ...base, status: "review", reason: "공용 코드가 바뀌었습니다.", nextAction: "두 화면을 확인해 주세요.",
  owner: "기능 담당", source: { path: "src/fixture.ts", line: 3 } };
const passed = { ...base, status: "pass", risk: "low", planMatched: true,
  verification: { author: "작성자", reviewer: "검증 담당", head: base.head, evidence: "독립 실행 원본",
    checks: [{ name: "회귀 검사", result: "pass", evidence: "회귀 검사 실행 로그" }] } };
const file = value => parseReviewFile({ schemaVersion: 1, planVersion, reviews: [value] });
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

test("변경 유형 없이 통과를 읽고 기존 유형 필드도 수용한다", () => {
  const current = file(passed).reviews[0];
  assert.equal(current.status, "pass");
  assert.deepEqual(file({ ...passed, allowedType: "안내 문서" }).reviews[0], current);
  assert.throws(() => file({ ...passed, risk: "medium" }), /저위험/);
  assert.throws(() => file({ ...passed, planMatched: false }), /승인된 계획/);
  assert.throws(() => file({ ...passed, verification: { ...passed.verification, checks: [] } }), /필수 검사/);
});

test("PR 검토 원문의 버전과 증거, 코드 위치 및 검사 로그 주소를 확인한다", () => {
  assert.equal(file(waiting).reviews[0].repository, "team/fixture");
  assert.throws(() => file({ ...waiting, source: { path: "../other.ts", line: 2 } }), /경로/);
  assert.throws(() => file({ ...waiting, log: "https://example.com/Team/Fixture/actions/runs/3" }), /검사 실행 주소/);
  assert.throws(() => file({ ...passed, verification: { ...passed.verification, head: base.base } }), /비작성자 검증/);
  assert.throws(() => file({ ...passed, verification: { ...passed.verification, reviewer: "작성자" } }), /비작성자 검증/);
  assert.throws(() => file({ ...passed, verification: { ...passed.verification, checks: [{ result: "skipped" }] } }), /필수 검사/);
  assert.throws(() => parseReviewFile({ schemaVersion: 1, planVersion, reviews: [waiting, waiting] }), /하나만/);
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
  await assert.rejects(publishPrReview(async () => context(passed, false), client, "tester"), /승인한 계획/);
  const success = await publishPrReview(async () => context(passed), client, "tester");
  const repeated = await publishPrReview(async () => context(passed), client, "tester");
  assert.equal(success.commentId, first.commentId);
  assert.equal(success.checkId, repeated.checkId);
  assert.equal(checks.length, 1);
  assert.equal(checks[0].head_sha, base.head);
  assert.equal(checks[0].conclusion, "success");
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

function mergeClient() {
  const merge = "a".repeat(40);
  const merged = { repository: "team/fixture", number: 12, base: "main", head: base.head, merge };
  const requests = [];
  const client = {
    load: async () => context(passed),
    check: async () => {},
    merge: async head => { requests.push(head); },
    confirm: async () => merged,
    matchesParents: async (commit, first, second) => commit === merge && first === base.base && second === base.head,
  };
  return { client, requests, merged };
}

test("병합 위임 브랜치, 계획 승인 또는 판정이 맞지 않으면 병합 요청을 보내지 않는다", async () => {
  const { client, requests } = mergeClient();
  assert.equal((await mergeReviewedPull("release", client)).status, "hold");
  client.load = async () => context(waiting);
  assert.deepEqual(await mergeReviewedPull("main", client), {
    status: "review", reason: waiting.reason, nextAction: waiting.nextAction,
  });
  client.load = async () => context({ ...waiting, status: "hold" });
  assert.equal((await mergeReviewedPull("main", client)).status, "hold");
  client.load = async () => context(passed, false);
  assert.equal((await mergeReviewedPull("main", client)).status, "hold");
  let reads = 0;
  client.load = async () => reads++ ? context(waiting) : context(passed);
  assert.equal((await mergeReviewedPull("main", client)).status, "hold");
  client.load = async () => context(passed);
  client.check = async () => { throw new Error("필수 검사 실패"); };
  assert.equal((await mergeReviewedPull("main", client)).reason, "필수 검사 실패");
  client.check = async () => ({ status: "review", reason: "GitHub 리뷰 대기", nextAction: "담당자가 리뷰해 주세요." });
  assert.equal((await mergeReviewedPull("main", client)).status, "review");
  assert.deepEqual(requests, []);
});

test("검증한 head로 한 번 요청하고 원격에 기록된 병합과 부모 커밋을 확인한다", async () => {
  const { client, requests, merged } = mergeClient();
  assert.deepEqual(await mergeReviewedPull("main", client), { status: "merged", ...merged });
  assert.deepEqual(requests, [base.head]);

  client.merge = async () => { throw new Error("응답 유실"); };
  assert.deepEqual(await mergeReviewedPull("main", client), { status: "merged", ...merged });
  client.confirm = async () => undefined;
  assert.equal((await mergeReviewedPull("main", client)).status, "hold");
  client.confirm = async () => merged;
  client.matchesParents = async () => false;
  assert.equal((await mergeReviewedPull("main", client)).status, "merged-review");
});
