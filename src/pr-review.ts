import { createHash } from "node:crypto";
import { validIssueId, type IssueDecision, type PlannedTest, type PullRequestReference } from "./plan.js";
import { github, validBranch, validRepository } from "./remote-sync.js";

export const pullReviewFile = "worldmap-pr-review.json";
export const pullKey = ({ repository, number }: PullRequestReference) => repository.toLowerCase() + "#" + number;
const commit = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export type SourceLocation = { path: string; line: number };
type HoldStatus = "review" | "hold";
export type ReviewBasis = PullRequestReference & { head: string; base: string; baseRef: string };
export type ReviewAssessment = ReviewBasis & (
  { status: HoldStatus; reason: string; nextAction: string; owner?: string; source?: SourceLocation; log?: string } |
  { status: "pass" }
);
export type ReviewView = PullRequestReference & {
  status: HoldStatus; title?: string; reason?: string; nextAction?: string; discussion?: string;
  owner?: string; head?: string; source?: SourceLocation; log?: string; issues?: IssueView[];
};
type Evidence = (PullRequestReference & ({ kind: "source" } & SourceLocation | { kind: "log"; url: string })) |
  { kind: "artifact"; path: string };
type IssueVerification = { result: "pass" | "fail"; criteria: string; pulls: (ReviewBasis & { merge?: string })[]; evidence: Evidence[] };
export type ReviewIssue = { id: string; observation: string; question: string; pulls: ReviewBasis[];
  evidence: Evidence[]; verification?: IssueVerification };
export type ReviewFile = { schemaVersion: 1 | 2; planVersion: string; reviews: ReviewAssessment[] } |
  { schemaVersion: 3; planVersion: string; reviews: ReviewAssessment[]; issues: ReviewIssue[] };
export type CurrentPull = Omit<ReviewBasis, keyof PullRequestReference> & {
  open: boolean; draft: boolean; title?: string; merge?: string;
  reviewDecision?: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED";
  checks?: "success" | "pending" | "failed";

};
export type IssueDecisionSource = { phaseId: string; file: string; changeId: string; criteria: string };
export type IssueEvidenceView = Evidence & { head?: string };
export type IssueView = Pick<ReviewIssue, "id" | "observation" | "question"> & {
  head: string; decision?: IssueDecisionSource; state: "decision" | "verification" | "stale" | "failed" | "confirmed";
  evidence: IssueEvidenceView[]; verificationEvidence?: IssueEvidenceView[];
};
export type ReviewChatSelection = PullRequestReference & { taskKey: string; taskId: string; head: string; issueIds: string[]; issueHeads?: { id: string; head: string }[] };
export type ReviewChatContext = {
  reviewed: (ReviewBasis & { issueId: string })[];
  current?: { head: string; base: string; baseRef: string; merge?: string };
  issueIds: string[];
  decisions: { id: string; phaseId: string; file: string; changeId: string }[];
};
function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(label + " 형식을 확인해 주세요.");
  return value as Record<string, unknown>;
}

function shortText(value: unknown, label: string, max = 600): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(label + "을 확인해 주세요.");
  return value.trim();
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function repositoryPath(value: unknown): string {
  const path = shortText(value, "저장소 내 상대 경로", 800);
  if (path.includes("\\") || path.split("/").some(part => !part || part === "." || part === "..") ||
      /[\x00-\x1f]/.test(path)) throw new Error("저장소 내 상대 경로를 확인해 주세요.");
  return path;
}

function sourceLocation(value: unknown): SourceLocation {
  const source = record(value, "관련 코드");
  if (!positive(source.line)) throw new Error("관련 코드 줄 번호를 확인해 주세요.");
  return { path: repositoryPath(source.path), line: source.line };
}

function checkLog(value: unknown, repository: string): string {
  const url = new URL(shortText(value, "검사 실행 주소", 1000));
  const prefix = "/" + repository.toLowerCase() + "/actions/runs/";
  if (url.origin !== "https://github.com" || url.username || url.password ||
      !url.pathname.toLowerCase().startsWith(prefix) ||
      !/^\d+(?:\/job\/\d+)?$/.test(url.pathname.slice(prefix.length))) {
    throw new Error("같은 GitHub 저장소의 검사 실행 주소를 지정해 주세요.");
  }
  return url.origin + url.pathname;
}

function parseBasis(input: Record<string, unknown>): ReviewBasis {
  if (!validRepository(input.repository) || !positive(input.number) ||
      !commit(input.head) || !commit(input.base) || !validBranch(input.baseRef)) {
    throw new Error("PR, 최신 커밋과 기준 브랜치를 확인해 주세요.");
  }
  return { repository: input.repository.toLowerCase(), number: input.number, head: input.head, base: input.base,
    baseRef: input.baseRef };
}

function parseAssessment(value: unknown, schemaVersion: ReviewFile["schemaVersion"]): ReviewAssessment {
  const input = record(value, "PR 판정");
  const basis = parseBasis(input);
  if (input.status === "review" || input.status === "hold") {
    return { ...basis, status: input.status, reason: shortText(input.reason, "멈춘 이유"),
      nextAction: shortText(input.nextAction, "다음 조치"),
      owner: input.owner === undefined ? undefined : shortText(input.owner, "담당 역할", 120),
      source: input.source === undefined ? undefined : sourceLocation(input.source),
      log: input.log === undefined ? undefined : checkLog(input.log, basis.repository) };
  }
  if (input.status !== "pass") throw new Error("PR 판정 상태를 확인해 주세요.");
  const verification = input.verification;
  if ((schemaVersion === 1 || verification !== undefined) &&
      (!verification || typeof verification !== "object" ||
        !("head" in verification) || verification.head !== basis.head)) {
    return { ...basis, status: "hold", reason: "검증 기록의 검사 대상 커밋이 PR과 일치하지 않습니다.",
      nextAction: "최신 PR 커밋의 검증 결과를 기록해 주세요." };
  }
  return { ...basis, status: "pass" };
}

function entries<T>(value: unknown, label: string, parse: (item: unknown) => T, limit = 100): T[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > limit) throw new Error(label + "을 확인해 주세요.");
  return value.map(parse);
}

function issuePulls(value: unknown, parse: (item: Record<string, unknown>) => ReviewBasis & { merge?: string }) {
  const pulls = entries(value, "쟁점의 PR 조합", item => parse(record(item, "쟁점의 PR 기준")));
  if (new Set(pulls.map(pullKey)).size !== pulls.length) throw new Error("쟁점에는 같은 PR 기준을 한 번만 기록해 주세요.");
  return pulls;
}

function issueEvidence(value: unknown, pulls: ReviewBasis[]): Evidence[] {
  return entries(value, "쟁점의 근거 목록", item => {
    const input = record(item, "쟁점 근거");
    if (input.kind === "artifact") return { kind: "artifact", path: repositoryPath(input.path) };
    if (!validRepository(input.repository) || !positive(input.number)) throw new Error("근거의 PR을 확인해 주세요.");
    const ref = { repository: input.repository.toLowerCase(), number: input.number };
    if (!pulls.some(pull => pullKey(pull) === pullKey(ref))) throw new Error("근거의 PR을 해당 쟁점의 PR 조합에 연결해 주세요.");
    if (input.kind === "source") return { ...ref, kind: "source", ...sourceLocation(input) };
    if (input.kind === "log") return { ...ref, kind: "log", url: checkLog(input.url, ref.repository) };
    throw new Error("쟁점 근거의 종류를 확인해 주세요.");
  });
}

function parseIssue(value: unknown): ReviewIssue {
  const input = record(value, "검토 쟁점");
  if (!validIssueId(input.id)) throw new Error("고정 쟁점 ID를 확인해 주세요.");
  const pulls = issuePulls(input.pulls, parseBasis);
  let verification: IssueVerification | undefined;
  if (input.verification !== undefined) {
    const checked = record(input.verification, "쟁점 검증");
    if (!digest(checked.criteria) || (checked.result !== "pass" && checked.result !== "fail")) {
      throw new Error("쟁점 검증 결과와 합격 기준 지문을 확인해 주세요.");
    }
    const tested = issuePulls(checked.pulls, item => {
      if (item.merge !== undefined && !commit(item.merge)) throw new Error("실제로 포함한 병합 커밋을 확인해 주세요.");
      return { ...parseBasis(item), merge: item.merge };
    });
    const evidence = issueEvidence(checked.evidence, tested);
    if (evidence.every(item => item.kind === "source")) throw new Error("실행 결과를 확인할 검사 로그나 결과 파일을 지정해 주세요.");
    verification = { result: checked.result, criteria: checked.criteria, pulls: tested, evidence };
  }
  return { id: input.id, observation: shortText(input.observation, "쟁점에서 관찰한 동작", 2000),
    question: shortText(input.question, "사용자에게 확인할 질문", 2000), pulls,
    evidence: issueEvidence(input.evidence, pulls), verification };
}

export function parseReviewFile(value: unknown): ReviewFile {
  const input = record(value, "PR 검토 기록");
  const { schemaVersion, planVersion, reviews: values } = input;
  if ((schemaVersion !== 1 && schemaVersion !== 2 && schemaVersion !== 3) || !digest(planVersion) || !Array.isArray(values) || values.length > 100) {
    throw new Error("PR 검토 기록의 버전, 계획 버전과 판정 목록을 확인해 주세요.");
  }
  const reviews = values.map(value => parseAssessment(value, schemaVersion));
  if (new Set(reviews.map(pullKey)).size !== reviews.length) throw new Error("같은 PR의 판정은 하나만 기록해 주세요.");
  if (schemaVersion !== 3) return { schemaVersion, planVersion, reviews };
  const issues = Array.isArray(input.issues) && !input.issues.length ? [] : entries(input.issues, "검토 쟁점 목록", parseIssue);
  if (new Set(issues.map(issue => issue.id)).size !== issues.length) throw new Error("같은 쟁점 ID를 한 번만 기록해 주세요.");
  return { schemaVersion, planVersion, reviews, issues };
}

export function issueCriteria(id: string, decision: IssueDecision,
  resolveTest: (phaseId: string, name: string) => PlannedTest | undefined): string | undefined {
  const acceptance = decision.acceptance.map(item => {
    if ("text" in item) return ["text", item.text];
    const { phaseId, name } = item.test;
    const test = resolveTest(phaseId, name);
    if (test) return ["test", phaseId, name, test.steps, test.expected, test.basis ?? null];
  });
  if (acceptance.some(item => item === undefined)) return;
  const source = JSON.stringify(["worldmap-pr-issue-criteria-v1", id, decision.behavior, acceptance]);
  return createHash("sha256").update(source).digest("hex");
}

export function issueState(issue: ReviewIssue, decision: IssueDecisionSource | undefined,
  refs: ReviewBasis[], pulls: ReadonlyMap<string, CurrentPull | undefined>): IssueView["state"] {
  if (!decision) return issue.verification ? "stale" : "decision";
  const checked = issue.verification;
  if (!checked) return "verification";
  if (checked.criteria !== decision.criteria || refs.length !== issue.pulls.length || checked.pulls.length !== refs.length) return "stale";
  const compatible = refs.every(ref => {
    const key = pullKey(ref);
    const remote = pulls.get(key);
    const tested = checked.pulls.find(pull => pullKey(pull) === key);
    return tested && remote && !remote.draft && (remote.open || remote.merge) &&
      matchesPull(tested, remote) && tested.merge === remote.merge;
  });
  return compatible ? (checked.result === "pass" ? "confirmed" : "failed") : "stale";
}

export function issueEvidenceView(evidence: Evidence[], pulls: ReadonlyArray<ReviewBasis & { merge?: string }>): IssueEvidenceView[] {
  return evidence.map(item => {
    if (item.kind !== "source") return item;
    const pull = pulls.find(candidate => pullKey(candidate) === pullKey(item));
    return { ...item, head: pull?.merge ?? pull?.head };
  });
}

export function parseReviewChatSelection(value: unknown): ReviewChatSelection {
  const input = record(value, "강조한 PR");
  if (!validRepository(input.repository) || !positive(input.number) || !commit(input.head)) {
    throw new Error("강조한 PR과 검토 커밋을 확인해 주세요.");
  }
  const issueIds = entries(input.issueIds, "강조한 PR의 쟁점", item => {
    if (!validIssueId(item)) throw new Error("강조한 PR의 쟁점 ID를 확인해 주세요.");
    return item;
  });
  if (new Set(issueIds).size !== issueIds.length) throw new Error("강조한 PR의 쟁점이 중복됩니다.");
  const issueHeads = input.issueHeads === undefined ? undefined : entries(input.issueHeads, "쟁점별 검토 커밋", value => {
    const item = record(value, "쟁점별 검토 커밋");
    if (!validIssueId(item.id) || !commit(item.head)) throw new Error("쟁점별 검토 커밋을 확인해 주세요.");
    return { id: item.id, head: item.head };
  });
  if (issueHeads && (issueHeads.length !== issueIds.length || issueHeads[0].head !== input.head ||
      issueIds.some((id, index) => issueHeads[index].id !== id))) throw new Error("쟁점과 검토 커밋의 연결을 확인해 주세요.");
  shortText(input.taskKey, "작업 폴더");
  shortText(input.taskId, "작업 ID");
  return { taskKey: input.taskKey as string, taskId: input.taskId as string,
    repository: input.repository.toLowerCase(), number: input.number, head: input.head, issueIds, issueHeads };
}

export async function currentPull(folder: string, ref: PullRequestReference, includeStatus = false): Promise<CurrentPull> {
  if (!validRepository(ref.repository) || !positive(ref.number)) throw new Error("연결된 PR을 확인해 주세요.");
  const [owner, name] = ref.repository.split("/");
  const query = `query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        number url state isDraft title headRefOid baseRefOid baseRefName
        baseRef { name target { oid } }
        mergeCommit { oid }
        ${includeStatus ? "reviewDecision commits(last: 1) { nodes { commit { oid statusCheckRollup { state } } } }" : ""}
      }
    }
  }`;
  const result = await github(folder, ["api", "--hostname", "github.com", "graphql", "-f", "query=" + query,
    "-f", "owner=" + owner, "-f", "name=" + name, "-F", "number=" + ref.number]) as {
    data?: { repository?: { pullRequest?: {
      number?: number; url?: string; state?: string; isDraft?: boolean; title?: string; headRefOid?: string;
      baseRefOid?: string; baseRefName?: string; baseRef?: { name?: string; target?: { oid?: string } };
      mergeCommit?: { oid?: string };
      reviewDecision?: string | null;
      commits?: { nodes?: { commit?: { oid?: string; statusCheckRollup?: { state?: string } } }[] };

    } | null } | null };
  };
  const data = result?.data?.repository?.pullRequest;
  const open = data?.state === "OPEN";
  // The saved PR base can lag behind the branch used for the next merge.
  const base = open ? data?.baseRef?.target?.oid : data?.baseRefOid;
  if (data?.number !== ref.number || data.url?.toLowerCase() !== "https://github.com/" + ref.repository.toLowerCase() + "/pull/" + ref.number ||
      !commit(data.headRefOid) || !commit(base) || !validBranch(data.baseRefName) || typeof data.isDraft !== "boolean" ||
      (open ? data.baseRef?.name !== data.baseRefName : data.state !== "CLOSED" && data.state !== "MERGED")) {
    throw new Error("GitHub에서 PR의 최신 기준을 확인할 수 없습니다.");
  }
  const checked = data.commits?.nodes?.at(-1)?.commit;
  const state = checked?.oid === data.headRefOid ? checked.statusCheckRollup?.state : undefined;
  const checks = state === "SUCCESS" ? "success" : state === "FAILURE" || state === "ERROR" ? "failed" :
    state === "PENDING" || state === "EXPECTED" ? "pending" : undefined;
  const decision = data.reviewDecision;
  const reviewDecision = decision === "APPROVED" || decision === "CHANGES_REQUESTED" || decision === "REVIEW_REQUIRED" ? decision : undefined;
  return { head: data.headRefOid, base, baseRef: data.baseRefName, open, draft: data.isDraft,
    merge: data.state === "MERGED" && commit(data.mergeCommit?.oid) ? data.mergeCommit.oid : undefined,
    title: typeof data.title === "string" ? data.title.trim() || undefined : undefined, reviewDecision, checks };
}

export function matchesPull(review: ReviewBasis, remote: CurrentPull): boolean {
  return review.head === remote.head && review.base === remote.base && review.baseRef === remote.baseRef;
}

export function holdView(ref: PullRequestReference, reason: string): ReviewView {
  return { repository: ref.repository, number: ref.number, status: "hold", reason,
    nextAction: "작업 대화에서 최신 PR과 검증 결과를 다시 확인해 주세요." };
}

const changedReviewBasis = "계획이나 PR의 최신 기준이 바뀌어 다시 검증해야 합니다.";

export function stalePlanReview(view: ReviewView): ReviewView {
  const hold = { ...holdView(view, changedReviewBasis), title: view.title };
  const discussion = view.status === "review" ? view.nextAction : view.discussion;
  return discussion ? { ...hold, reason: view.reason, discussion } : hold;
}

export function reviewView(review: ReviewAssessment, remote: CurrentPull, currentPlan: boolean): ReviewView | undefined {
  if (!remote.open || remote.draft) return;
  if (!matchesPull(review, remote) || (review.status === "pass" && !currentPlan)) {
    return { ...holdView(review, changedReviewBasis), title: remote.title };
  }
  if (review.status === "pass") return;
  const { repository, number, status, reason, nextAction, owner, head, source, log } = review;
  const view = { repository, number, status, title: remote.title, reason, nextAction, owner, head, source, log };
  return currentPlan ? view : stalePlanReview(view);
}
