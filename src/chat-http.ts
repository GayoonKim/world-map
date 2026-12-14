import type { IncomingMessage, ServerResponse } from "node:http";
import { validCompletionRequest, type ChatService } from "./chat.js";
import { json, readJsonInput, RequestError } from "./local-http.js";
import { parseReviewChatSelection, type ReviewChatContext } from "./pr-review.js";
import type { TaskCatalog } from "./tasks.js";

export async function handleChatRequest(chats: ChatService, catalog: TaskCatalog | undefined,
  taskRoot: string | undefined, url: URL, request: IncomingMessage, response: ServerResponse) {
  const flow = url.searchParams.get("flow");
  if (flow !== null) {
    if (!validCompletionRequest(flow) || ["task", "id", "phase", "completion"].some(key => url.searchParams.has(key))) {
      throw new RequestError(400, "홈 대화의 질문을 확인해 주세요.");
    }
    if (request.method === "POST") {
      chats.acknowledgeFlow(flow);
      json(response, 200, {});
      return;
    }
    const result = chats.flowResult(flow);
    if (result) json(response, 200, result);
    else if (chats.flowPending(flow)) json(response, 202, {});
    else throw new RequestError(404, "질문의 흐름 결과를 찾을 수 없습니다.");
    return;
  }
  const completion = url.searchParams.get("completion");
  if (completion !== null) {
    if (!validCompletionRequest(completion)) throw new RequestError(400, "완료 요청을 확인해 주세요.");
    if (request.method === "POST") {
      chats.forgetCompletion(completion);
      json(response, 200, {});
      return;
    }
    const status = chats.completionStatus(completion);
    if (!status) throw new RequestError(404, "완료 요청을 찾을 수 없습니다.");
    json(response, 200, { status });
    return;
  }
  const key = url.searchParams.get("task");
  const id = url.searchParams.get("id");
  const phaseId = url.searchParams.get("phase");
  const target = key && id ? catalog?.chatTarget(key, id, phaseId ?? undefined) : undefined;
  if ((key !== null || id !== null || phaseId !== null) && !target) {
    throw new RequestError(404, phaseId === null ? "진행 중 작업을 다시 선택해 주세요." : "진행 중 작업의 세부 계획을 다시 선택해 주세요.");
  }
  if (request.method === "GET") {
    if (url.searchParams.get("history") === "1") {
      if (target) await chats.refreshHistory(target);
      else await chats.open(undefined, "existing").catch(() => {});
    }
  } else {
    const input = await readJsonInput(request);
    try {
      if (input.action === "open") await chats.open(target, "restore");
      else if (input.action === "new") await chats.open(target, "new");
      else if (input.action === "models") {
        const models = await chats.models(target);
        json(response, 200, { ...chats.view(target), models });
        return;
      } else if (input.action === "model" && typeof input.model === "string" &&
          (input.effort === undefined || typeof input.effort === "string")) {
        await chats.selectModel(target, input.model, input.effort);
      } else if (input.action === "permission-profiles") {
        const permissions = await chats.permissionProfiles(target);
        json(response, 200, { ...chats.view(target), permissions });
        return;
      } else if (input.action === "permission-profile" && typeof input.threadId === "string" && typeof input.profile === "string") {
        await chats.selectPermissions(target, input.threadId, { profile: input.profile });
      } else if (input.action === "permission-mode" && typeof input.threadId === "string" && typeof input.mode === "string") {
        await chats.selectPermissions(target, input.threadId, { mode: input.mode });
      } else if (input.action === "send" && typeof input.text === "string" && input.text.trim()) {
        if (input.completion !== undefined && (!target || !validCompletionRequest(input.completion))) {
          throw new RequestError(400, "작업과 완료 요청을 확인해 주세요.");
        }
        if (input.phaseId !== undefined && input.phaseId !== target?.phaseId) {
          throw new RequestError(400, "진행 중 작업의 세부 계획을 다시 선택해 주세요.");
        }
        const flowRequest = input.flowRequest;
        if (flowRequest !== undefined && (target || !validCompletionRequest(flowRequest))) {
          throw new RequestError(400, "홈 대화의 질문을 확인해 주세요.");
        }
        const reviewedPlan = typeof input.reviewedPlan === "string" ? input.reviewedPlan : undefined;
        let reviewContext: ReviewChatContext | undefined;
        if (input.reviewContext !== undefined) {
          if (!catalog || !target || target.phaseId !== undefined) {
            throw new RequestError(400, "강조한 PR은 같은 상위 작업 대화에서 확인해 주세요.");
          }
          let selection;
          try { selection = parseReviewChatSelection(input.reviewContext); }
          catch (error) { throw new RequestError(400, (error as Error).message); }
          reviewContext = await catalog.reviewChat(target, selection);
        }
        await chats.send(target, input.text.trim(), input.completion, { taskRoot, reviewedPlan, flowRequest, reviewContext });
      } else if (input.action === "answer" && typeof input.request === "string" &&
          typeof input.choice === "number" && Number.isSafeInteger(input.choice)) {
        chats.answer(target, input.request, input.choice);
      } else throw new RequestError(400, "대화 요청과 입력을 확인해 주세요.");
    } catch (error) {
      if (error instanceof RequestError) throw error;
      json(response, 409, { ...chats.view(target), error: (error as Error).message });
      return;
    }
  }
  json(response, 200, chats.view(target));
}
