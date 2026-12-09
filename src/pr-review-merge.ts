import { publicationDigest } from "./pr-review.js";
import type { PublicationContext, ReviewAssessment } from "./pr-review.js";
import type { MergedPull } from "./remote-sync.js";

type Stop = { status: "review" | "hold"; reason: string; nextAction: string };

type MergeClient = {
  load(): Promise<PublicationContext>;
  check(review: ReviewAssessment): Promise<Stop | void>;
  merge(head: string): Promise<void>;
  confirm(): Promise<MergedPull | undefined>;
  matchesParents(merge: string, base: string, head: string): Promise<boolean>;
};

const hold = (reason: string, nextAction = "작업 대화에서 최신 PR과 검증 결과를 다시 확인해 주세요.") =>
  ({ status: "hold" as const, reason, nextAction });

export async function mergeReviewedPull(base: string, client: MergeClient) {
  const loaded = await client.load();
  const { review } = loaded;
  if (review.baseRef !== base) return hold("PR의 기준 브랜치가 이번 병합 대상과 다릅니다.");
  if (review.status !== "pass") {
    const { status, reason, nextAction } = review;
    return { status, reason, nextAction };
  }
  if (!loaded.approved) return hold("현재 계획의 승인 기록을 확인하지 못했습니다.");

  try {
    const stop = await client.check(review);
    if (stop) return stop;
    if (publicationDigest(await client.load()) !== publicationDigest(loaded)) {
      return hold("병합 직전에 계획이나 PR 판정이 바뀌었습니다.");
    }
  } catch (error) {
    return hold(error instanceof Error ? error.message : "병합 조건을 확인하지 못했습니다.");
  }

  // 요청 응답이 유실돼도 즉시 재시도하지 않고 원격 결과를 확인한다.
  await client.merge(review.head).catch(() => undefined);
  const result = await client.confirm().catch(() => undefined);
  if (!result) {
    return hold("GitHub에서 병합 완료를 확인하지 못했습니다.", "재시도하기 전에 GitHub에서 PR 상태를 확인해 주세요.");
  }
  if (result.head !== review.head ||
      !await client.matchesParents(result.merge, review.base, review.head).catch(() => false)) {
    return { status: "merged-review" as const, ...result,
      reason: "원격에서 병합을 확인했지만 검증한 기준과 병합 커밋의 부모를 모두 대조하지 못했습니다.",
      nextAction: "GitHub에서 병합 커밋의 부모와 변경 내용을 확인해 주세요." };
  }
  return { status: "merged" as const, ...result };
}
