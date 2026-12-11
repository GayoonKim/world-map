import assert from "node:assert/strict";
import { test } from "node:test";
import { parseReviewFile, reviewView } from "../dist/pr-review.js";

const base = { repository: "Team/Fixture", number: 12, head: "1".repeat(40), base: "2".repeat(40), baseRef: "main" };
const planVersion = "4".repeat(64);
const waiting = { ...base, status: "review", reason: "공용 코드가 바뀌었습니다.", nextAction: "두 화면을 확인해 주세요.",
  owner: "기능 담당", source: { path: "src/fixture.ts", line: 3 } };
const passed = { ...base, status: "pass" };
const file = (value, schemaVersion = 2) => parseReviewFile({ schemaVersion, planVersion, reviews: [value] });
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
  const remote = { ...base, open: true, draft: false };
  const review = file(waiting).reviews[0];
  assert.equal(reviewView(review, remote, true).status, "review");
  const pendingPlan = reviewView(review, remote, false);
  assert.equal(pendingPlan.status, "hold");
  assert.equal(pendingPlan.reason, waiting.reason);
  assert.equal(pendingPlan.discussion, waiting.nextAction);
  assert.equal(reviewView(review, { ...remote, head: base.base }, false).discussion, undefined);
  assert.equal(reviewView(file(passed).reviews[0], { ...base, open: true, draft: true }, true), undefined);
  assert.equal(reviewView(file(passed).reviews[0], { ...base, open: true, draft: false, head: base.base }, true).status, "hold");
  assert.equal(reviewView(file(passed).reviews[0], { ...base, open: true, draft: false }, false).status, "hold");
});

test("검사 커밋이 다르거나 이전 기록에 검사 커밋이 누락되면 통과를 표시하지 않는다", () => {
  for (const [schemaVersion, verification] of [[1, { head: base.base }], [1, undefined], [2, { head: base.base }]]) {
    const [result] = file({ ...passed, verification }, schemaVersion).reviews;
    assert.equal(result.status, "hold");
    assert.match(result.reason, /검사 대상 커밋/);
  }
  assert.equal(file({ ...passed, verification: { head: base.head } }).reviews[0].status, "pass");
});
