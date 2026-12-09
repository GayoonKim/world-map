import { publicationDigest, pullKey, reviewCheckName } from "./pr-review.js";
import type { PublicationContext } from "./pr-review.js";

const marker = "<!-- worldmap-ywyp-pr-summary -->";
const safe = (text: string) => text.replace(/[\\`*_\[\]<>]/g, "\\$&").replace(/@/g, "@\u200b").replace(/\s+/g, " ");

export type ReviewComment = { id: number; body: string; user?: { login?: string }; html_url?: string };
export type ReviewCheck = { id: number; name: string; external_id?: string; conclusion?: string;
  html_url?: string; output?: { title?: string; summary?: string }; app?: { slug?: string } };
export type CheckOutput = { title: string; summary: string };
export interface ReviewPublishing {
  comments(): Promise<ReviewComment[]>;
  checks(head: string): Promise<ReviewCheck[]>;
  comment(body: string, id?: number): Promise<ReviewComment>;
  check(input: { name: string; head_sha: string; external_id: string; status: "completed";
    conclusion: "success" | "action_required"; output: CheckOutput }, id?: number): Promise<ReviewCheck>;
}

type Publication = { commentId?: number; commentUrl?: string; checkId?: number; checkUrl?: string; head: string };

export async function publishPrReview(load: () => Promise<PublicationContext>, client: ReviewPublishing,
  author: string): Promise<Publication> {
  const context = await load();
  const { review } = context;
  const initial = publicationDigest(context);
  const checkCurrent = async () => {
    if (publicationDigest(await load()) !== initial) {
      throw new Error("계획이나 PR 검토 기준이 바뀌었습니다. 최신 판정을 다시 확인해 주세요.");
    }
  };
  const verification = review.status === "pass" ? review.verification : undefined;
  if (review.status === "pass" && (!context.approved || !verification)) {
    throw new Error("승인한 계획과 YWYP 검증 근거를 확인해 주세요.");
  }

  const [comments, checks] = await Promise.all([client.comments(), client.checks(review.head)]);
  const owned = comments.filter(comment => comment.body?.startsWith(marker + "\n") &&
    comment.user?.login?.toLowerCase() === author.toLowerCase());
  const checkKey = "worldmap-ywyp:" + pullKey(review);
  const published = checks.filter(check => check.name === reviewCheckName && check.external_id === checkKey);
  if (owned.length > 1 || published.length > 1) throw new Error("중복 게시 기록을 확인한 뒤 다시 시도해 주세요.");
  const output: Publication = { head: review.head };

  async function comment(body: string): Promise<void> {
    const previous = owned[0];
    if (previous?.body === body) {
      output.commentId = previous.id;
      output.commentUrl = previous.html_url;
      return;
    }
    await checkCurrent();
    const result = await client.comment(body, previous?.id);
    if (result.user?.login?.toLowerCase() !== author.toLowerCase() || (previous && result.id !== previous.id)) {
      throw new Error("게시된 댓글의 작성자와 댓글 ID를 확인해 주세요.");
    }
    output.commentId = result.id;
    output.commentUrl = result.html_url;
  }

  async function check(conclusion: "success" | "action_required", detail: CheckOutput): Promise<void> {
    await checkCurrent();
    const previous = published[0];
    if (previous?.conclusion === conclusion && previous.output?.title === detail.title && previous.output.summary === detail.summary) {
      output.checkId = previous.id;
      output.checkUrl = previous.html_url;
      return;
    }
    const result = await client.check({ name: reviewCheckName, head_sha: review.head, external_id: checkKey,
      status: "completed", conclusion, output: detail }, previous?.id);
    output.checkId = result.id;
    output.checkUrl = result.html_url;
  }

  const url = "https://github.com/" + review.repository;
  const reviewed = "검토한 커밋 " + "[" + review.head.slice(0, 7) + "](" + url + "/commit/" + review.head + ")";
  if (review.status !== "pass") {
    if (published[0]?.conclusion === "success") {
      await check("action_required", { title: "추가 조치 필요", summary: "최신 판정은 PR의 YWYP 검토 요약을 확인해 주세요." });
    }
    const location = review.source;
    const code = location ? "[관련 코드](" + url + "/blob/" + review.head + "/" +
      location.path.split("/").map(encodeURIComponent).join("/") + "#L" + location.line + ")" : undefined;
    const links = [reviewed, code, review.log && "[검사 로그](" + review.log + ")"].filter(Boolean).join(" | ");
    await comment([marker, review.status === "review" ? "**리뷰 대기**" : "**검증 보류**",
      "", "**멈춘 이유** " + safe(review.reason), "**다음 조치** " + safe(review.nextAction),
      review.owner ? "**담당 역할** " + safe(review.owner) : undefined, "", links].filter(line => line !== undefined).join("\n"));
  } else if (verification) {
    await check("success", { title: "YWYP 독립 검증 통과",
      summary: "승인한 계획과 변경을 대조하고 비작성자 실행 검증 및 필수 검사 " +
        verification.checks.length + "개를 확인했습니다.\n\n" + reviewed +
        "\n\n<!-- worldmap-review-version:" + initial + " -->" });
    if (owned[0]) await comment([marker, "**조치 완료**", "", "최신 판정에서 요청한 조치가 해소됐습니다. 검증 결과는 Checks를 확인해 주세요.", "", reviewed].join("\n"));
  }
  await checkCurrent();
  return output;
}
