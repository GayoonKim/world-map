import assert from "node:assert/strict";
import { test } from "node:test";
import { issueCriteria, issueEvidenceView, issueState, parseReviewChatSelection, parseReviewFile, pullKey, reviewView } from "../dist/pr-review.js";
import { parsePhasePlan } from "../dist/plan.js";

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

const second = { ...base, repository: "Team/Backend", number: 18, head: "5".repeat(40) };
const issueId = "photo-message-retry";
const decision = { id: issueId, behavior: "이미 전송한 사진을 재사용합니다.",
  acceptance: [{ test: { phaseId: "send", name: "사진 중복 전송 검사" } }] };
const planned = { name: "사진 중복 전송 검사", steps: "사진 메시지 전송에 실패한 뒤 다시 보냅니다.", expected: "사진을 한 번만 올립니다." };
const observation = { id: issueId, observation: "메시지 전송에 실패하면 사진이 다시 올라갑니다.",
  question: "다시 전송할 때 같은 사진을 쓸까요?", pulls: [base, second],
  evidence: [{ kind: "source", repository: base.repository, number: base.number, path: "src/fixture.ts", line: 3 }] };
const evidence = { kind: "artifact", path: "evidence/photo-retry.json" };
const reviewV3 = issues => parseReviewFile({ schemaVersion: 3, planVersion, reviews: [waiting], issues });
const checked = (pulls, result = "pass", criteria = issueCriteria(issueId, decision, () => planned)) =>
  ({ ...observation, verification: { criteria, pulls, result, evidence: [evidence] } });

test("v3는 쟁점과 관찰 기준을 한 번 기록하고 이전 PR 판정을 함께 읽는다", () => {
  const { issues, reviews } = reviewV3([checked([base, second])]);
  assert.equal(reviews[0].status, "review");
  assert.equal(issues[0].id, issueId);
  assert.deepEqual(issues[0].pulls.map(pull => pull.repository), ["team/fixture", "team/backend"]);
  assert.deepEqual(issueEvidenceView(issues[0].evidence, issues[0].pulls), [{
    ...observation.evidence[0], repository: "team/fixture", head: base.head,
  }]);
  assert.deepEqual(reviewV3([]).issues, []);
  assert.throws(() => reviewV3(undefined), /쟁점 목록/);
  assert.throws(() => reviewV3([observation, observation]), /같은 쟁점 ID/);
  for (const field of [
    { id: "photo-retry-sha 123" }, { question: "" }, { pulls: [base, base] },
    { evidence: [{ ...observation.evidence[0], path: "../secret.txt" }] },
    { evidence: [{ ...observation.evidence[0], number: 99 }] },
    { evidence: [{ kind: "log", ...base, url: "https://github.com/other/fixture/actions/runs/10" }] },
  ]) assert.throws(() => reviewV3([{ ...observation, ...field }]));
  for (const override of [
    { result: "unknown" }, { criteria: "bad" }, { pulls: [{ ...base, merge: "main" }] },
    { evidence: [{ kind: "artifact", path: "../secret.txt" }] }, { evidence: observation.evidence },
  ]) {
    const entry = checked([base]);
    assert.throws(() => reviewV3([{ ...entry, verification: { ...entry.verification, ...override } }]));
  }
});

test("세부 계획의 한 변경에서 기존 테스트의 실제 기준을 해석한다", () => {
  const phase = parsePhasePlan({ id: "send", summary: "메시지를 다시 보냅니다.", tests: [planned],
    changes: [{ id: "retry", reason: "재전송 정책을 합의합니다.", issueDecisions: [decision] }] }, "send");
  assert.deepEqual(phase.changes[0].issueDecisions, [decision]);
  assert.equal(issueCriteria(issueId, decision, () => undefined), undefined);
  const original = issueCriteria(issueId, decision, () => phase.tests[0]);
  assert.match(original, /^[a-f0-9]{64}$/);
  assert.equal(issueCriteria(issueId, decision, () => ({ ...planned })), original);
  assert.notEqual(issueCriteria(issueId, decision, () => ({ ...planned, expected: "메시지를 한 번만 보냅니다." })), original);
  assert.notEqual(issueCriteria(issueId, { ...decision, behavior: "선택을 초기화합니다." }, () => planned), original);
  assert.throws(() => parsePhasePlan({ ...phase, changes: [{ ...phase.changes[0],
    issueDecisions: [{ ...decision, acceptance: [{ ...decision.acceptance[0], text: "중복 기준" }] }] }] }, "send"), /하나/);
});

test("합의와 전체 검증 조합을 분리하며 오래된 근거와 미병합 종료를 확인한다", () => {
  const criteria = issueCriteria(issueId, decision, () => planned);
  const source = { phaseId: "send", file: "worldmap-plan-send.json", changeId: "retry", criteria };
  const first = { ...base, open: true, draft: false };
  const other = { ...second, open: true, draft: false };
  const state = (entry, remotes = [first, other], refs = [base, second], recorded = source) =>
    issueState(reviewV3([entry]).issues[0], recorded, refs, new Map(remotes.filter(Boolean).map(value => [pullKey(value), value])));
  assert.equal(state(observation), "verification");
  assert.equal(state(checked([base, second]), undefined, undefined, null), "stale");
  assert.equal(state(checked([second])), "stale");
  assert.equal(state(checked([second]), undefined, [second]), "stale", "기존 PR을 계획에서 빼도 명시된 검증 조합은 유지합니다.");
  assert.equal(state(checked([base, second])), "confirmed");
  assert.equal(state(checked([base, second], "fail")), "failed");
  assert.equal(state(checked([base, second]), [first]), "stale");
  for (const value of [{ head: "6".repeat(40) }, { base: "6".repeat(40) }, { open: false }, { draft: true }, { baseRef: "release" }]) {
    assert.equal(state(checked([base, second]), [first, { ...other, ...value }]), "stale");
  }
  const merge = "7".repeat(40);
  assert.equal(state(checked([base, { ...second, merge }]), [first, { ...other, open: false, merge }]), "confirmed");
  assert.equal(state(checked([base, { ...second, merge }]), [first, { ...other, open: false, merge: second.head }]), "stale");
  assert.equal(state(checked([base, second]), [first, { ...other, open: false, merge }]), "stale");
});

test("대화 문맥은 고정 ID와 쟁점별 당시 커밋을 확인한다", () => {
  const context = { taskKey: "photo", taskId: "photo-size", ...base, issueIds: [issueId, "second-question"],
    issueHeads: [{ id: issueId, head: base.head }, { id: "second-question", head: second.head }] };
  assert.deepEqual(parseReviewChatSelection(context).issueHeads, context.issueHeads);
  assert.throws(() => parseReviewChatSelection({ ...context, issueIds: [issueId, issueId] }), /중복/);
  assert.throws(() => parseReviewChatSelection({ ...context, issueIds: ["bad id"] }), /ID/);
  assert.throws(() => parseReviewChatSelection({ ...context, head: second.head }), /검토 커밋/);
});
