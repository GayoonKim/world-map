import type { PullRequestReference } from "./plan.js";
import { github, validBranch, validRepository } from "./remote-sync.js";

export const pullReviewFile = "worldmap-pr-review.json";
export const pullKey = ({ repository, number }: PullRequestReference) => repository.toLowerCase() + "#" + number;
const commit = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export type SourceLocation = { path: string; line: number };
type HoldStatus = "review" | "hold";
export type ReviewAssessment = PullRequestReference & {
  head: string; base: string; baseRef: string;
} & (
  { status: HoldStatus; reason: string; nextAction: string; owner?: string; source?: SourceLocation; log?: string } |
  { status: "pass" }
);
export type ReviewView = PullRequestReference & {
  status: HoldStatus; title?: string; reason: string; nextAction: string; discussion?: string;
  owner?: string; head?: string; source?: SourceLocation; log?: string;
};
export type ReviewFile = { schemaVersion: 1 | 2; planVersion: string; reviews: ReviewAssessment[] };
export type CurrentPull = { head: string; base: string; baseRef: string; open: boolean; draft: boolean; title?: string };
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

function parseAssessment(value: unknown, schemaVersion: ReviewFile["schemaVersion"]): ReviewAssessment {
  const input = record(value, "PR 판정");
  if (!validRepository(input.repository) || !positive(input.number) ||
      !commit(input.head) || !commit(input.base) || !validBranch(input.baseRef)) {
    throw new Error("PR, 최신 커밋과 기준 브랜치를 확인해 주세요.");
  }
  const basis = {
    repository: input.repository.toLowerCase(), number: input.number, head: input.head, base: input.base,
    baseRef: input.baseRef,
  };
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

export function parseReviewFile(value: unknown): ReviewFile {
  const input = record(value, "PR 검토 기록");
  const { schemaVersion, planVersion, reviews: values } = input;
  if ((schemaVersion !== 1 && schemaVersion !== 2) || !digest(planVersion) || !Array.isArray(values) || values.length > 100) {
    throw new Error("PR 검토 기록의 버전, 계획 버전과 판정 목록을 확인해 주세요.");
  }
  const reviews = values.map(value => parseAssessment(value, schemaVersion));
  if (new Set(reviews.map(pullKey)).size !== reviews.length) throw new Error("같은 PR의 판정은 하나만 기록해 주세요.");
  return { schemaVersion, planVersion, reviews };
}

export async function currentPull(folder: string, ref: PullRequestReference): Promise<CurrentPull> {
  if (!validRepository(ref.repository) || !positive(ref.number)) throw new Error("연결된 PR을 확인해 주세요.");
  const path = "repos/" + ref.repository + "/pulls/" + ref.number;
  const data = await github(folder, ["api", "--hostname", "github.com", path]) as {
    number?: number; html_url?: string; state?: string; draft?: boolean; title?: string;
    head?: { sha?: string }; base?: { sha?: string; ref?: string };
  };
  if (data?.number !== ref.number || data.html_url?.toLowerCase() !== "https://github.com/" + ref.repository.toLowerCase() + "/pull/" + ref.number ||
      !commit(data.head?.sha) || !commit(data.base?.sha) || !validBranch(data.base?.ref) ||
      (data.state !== "open" && data.state !== "closed")) throw new Error("GitHub에서 PR의 최신 기준을 확인할 수 없습니다.");
  return { head: data.head.sha, base: data.base.sha, baseRef: data.base.ref,
    open: data.state === "open", draft: data.draft === true, title: typeof data.title === "string" ? data.title.trim() || undefined : undefined };
}

export function matchesPull(review: ReviewAssessment, remote: CurrentPull): boolean {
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
