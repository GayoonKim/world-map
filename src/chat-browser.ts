import type { ReviewChatSelection } from "./pr-review.js";
import type { ChatView, ModelChoice } from "./chat.js";
import type { ChatFlowDelivery, ChatFlowResult } from "./chat-flow.js";
import type { PermissionMode, PermissionProfiles } from "./chat-permissions.js";
import type { CompletedTask, TaskItem } from "./plan.js";

const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const empty: ChatView = { messages: [], approvals: [], running: false };
type Item = ChatView["messages"][number];
type ChatRow = { items: Item[]; title?: string };
type Approval = ChatView["approvals"][number];
type Result = ChatView & { models?: ModelChoice[]; permissions?: PermissionProfiles };
type ReadMode = "view" | "history" | "open";
type FlowRequest = {
  id: string;
  publications: Record<string, string>;
  sending: boolean;
  checking?: boolean;
  checkAgain?: boolean;
  dismissed?: boolean;
};
const permissionModes: Record<PermissionMode, readonly [string, string]> = {
  ask: ["승인 요청", "외부 파일 수정이나 인터넷 사용에 승인이 필요하면 직접 확인합니다."],
  automatic: ["나 대신 승인", "승인이 필요한 작업을 Codex가 먼저 검토합니다."],
  full: ["전체 권한", "파일과 인터넷을 확인 없이 사용할 수 있습니다."],
};
const appliedPermission = (list: PermissionProfiles | undefined): string | undefined =>
  list?.currentMode ? `mode:${list.currentMode}` : list?.current ? `profile:${list.current}` : undefined;
const retryDelays = [250, 500, 1_000, 2_000, 4_000];
const retryLimit = retryDelays.length;
const effortLabel = (effort: string): string => ({
  none: "없음", minimal: "최소", low: "낮음", medium: "보통", high: "높음", xhigh: "매우 높음", max: "최대",
})[effort] ?? effort;
const duration = (ms: number): string => {
  const seconds = Math.max(0, Math.floor(ms / 1_000));
  if (seconds < 60) return `${seconds}초`;
  return `${Math.floor(seconds / 60)}분 ${seconds % 60}초`;
};
const time = new Intl.DateTimeFormat("ko-KR", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const dateTime = new Intl.DateTimeFormat("ko-KR", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

function isActivity(item?: Item): boolean {
  return Boolean(item?.activity && item.activity !== "작업 진행");
}

function activityTitle(item: Item): { title: string; body: string } | undefined {
  if (item.activity !== "작업 진행") return undefined;
  const end = item.text.indexOf("\n");
  const first = end === -1 ? item.text : item.text.slice(0, end);
  const match = /^작업 제목[ \t]*:[ \t]*(.+)$/u.exec(first.trim());
  const title = match?.[1].trim().replace(/\s+중$/u, "");
  if (title) return { title, body: end === -1 ? "" : item.text.slice(end + 1).trimStart() };
}

function showMessage(element: HTMLLIElement, { items, title }: ChatRow, waiting: boolean): void {
  const item = items[0];
  const previous = element.dataset.kind;
  const kind = item.timing ? "timing" : isActivity(item) ? "detail" : "message";
  if (previous !== kind) {
    element.dataset.kind = kind;
    if (kind === "detail") {
      const details = document.createElement("details");
      const summary = document.createElement("summary");
      const label = document.createElement("span");
      const action = document.createElement("span");
      action.textContent = "상세 보기";
      summary.append(label, action);
      details.addEventListener("toggle", () => { action.textContent = details.open ? "접기" : "상세 보기"; });
      details.append(summary, document.createElement("pre"));
      element.replaceChildren(details);
    } else if (kind === "message") {
      const speaker = document.createElement("span");
      speaker.className = "visually-hidden";
      element.replaceChildren(speaker, document.createElement("p"));
    } else element.replaceChildren();
  }
  if (item.timing) {
    const { status, duration: elapsed, endedAt } = item.timing;
    element.className = "chat-timing";
    element.textContent = [status === "completed" ? "작업 완료" : status === "interrupted" ? "작업 중단" : "작업 실패",
      elapsed === undefined ? "" : `${duration(elapsed)} 소요`, endedAt === undefined ? "" : `${time.format(endedAt)} 종료`,
    ].filter(Boolean).join(", ");
    element.title = endedAt === undefined ? "" : dateTime.format(endedAt);
    element.removeAttribute("aria-label");
  } else if (kind === "detail") {
    element.className = "chat-detail";
    const active = items.filter(entry => entry.active).at(-1);
    const status = active ? waiting ? "승인 대기" : "중" : "";
    const label = title ? [title, status].filter(Boolean).join(" ") :
      active ? [active.subject, active.activity, status].filter(Boolean).join(" ") :
      Array.from(new Set(items.map(entry => entry.activity))).join(", ") +
      (items.length > 1 ? ` ${items.length}건` : "");
    element.querySelector("summary span")!.textContent = label;
    element.querySelector("pre")!.textContent = items.map(entry =>
      [entry.activity, entry.text].filter(Boolean).join("\n")).join("\n\n");
    element.removeAttribute("aria-label");
  } else {
    element.className = `chat-message chat-message--${item.role}${item.activity ? " chat-progress-note" : ""}`;
    element.firstElementChild!.textContent = item.role === "user" ? "사용자 메시지" : "Codex 메시지";
    element.lastElementChild!.textContent = item.text;
  }
}

function disclosure(label: string): HTMLDetailsElement {
  const section = document.createElement("details");
  const summary = document.createElement("summary");
  summary.textContent = label;
  section.append(summary);
  return section;
}

function approvalCard(approval: Approval, answer: (choice: number) => void): HTMLElement {
  const card = document.createElement("section");
  card.className = "chat-approval";
  card.dataset.id = approval.id;
  card.tabIndex = -1;
  const heading = document.createElement("h3");
  heading.textContent = approval.title;
  card.append(heading);
  if (approval.target) {
    const target = document.createElement("p");
    target.className = "chat-approval-target";
    target.textContent = `${approval.target.label} ${approval.target.text}`;
    target.title = target.textContent;
    card.append(target);
  }
  const details = approval.details.filter(detail => typeof detail === "string" || detail.label !== "요청 이유");
  const legacyReason = approval.details.find(detail => typeof detail !== "string" && detail.label === "요청 이유");
  const reason = approval.reason || (typeof legacyReason === "object" ? legacyReason.text : "");
  if (reason.trim()) {
    const paragraph = document.createElement("p");
    paragraph.className = "chat-approval-reason";
    paragraph.textContent = reason.trim();
    card.append(paragraph);
  }
  const actions = document.createElement("div");
  actions.className = "chat-approval-actions";
  const other = disclosure("다른 선택지");
  const disclosures = document.createElement("div");
  disclosures.className = "chat-approval-disclosures";
  const options = document.createElement("ul");
  other.append(options);
  const hasDecline = approval.choices.includes("거절");
  approval.choices.forEach((label, choice) => {
    const legacyRule = /^명령 허용 규칙 추가 \(([\s\S]*)\)$/u.exec(label);
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = legacyRule ? "명령 허용 규칙 추가" : label;
    button.addEventListener("click", () => answer(choice));
    if (label === "이번 요청 허용" || label === "허용") {
      button.textContent = "허용";
      button.dataset.primary = "true";
      actions.prepend(button);
    } else if (label === "거절" || (label === "취소" && !hasDecline)) {
      button.textContent = "거절";
      if (label === "취소") button.title = "이 승인 요청을 취소합니다.";
      actions.append(button);
    } else {
      const option = document.createElement("li");
      option.append(button);
      const description = approval.choiceDescriptions?.[choice];
      if (description) {
        const note = document.createElement("small");
        note.textContent = description;
        option.append(note);
      }
      const scope = approval.choiceScopes?.[choice] ?? legacyRule?.[1];
      if (scope) {
        const ruleDetails = disclosure("규칙 보기");
        const rule = document.createElement("pre");
        rule.textContent = scope;
        ruleDetails.append(rule);
        option.append(ruleDetails);
      }
      options.append(option);
    }
  });
  if (details.length) {
    const section = disclosure("상세 보기");
    const fields = document.createElement("dl");
    for (const detail of details) {
      const { label, text } = typeof detail === "string" ? { label: "요청 세부 내용", text: detail } : detail;
      const name = document.createElement("dt");
      name.textContent = label;
      const value = document.createElement("dd");
      const source = document.createElement("pre");
      source.textContent = text;
      value.append(source);
      fields.append(name, value);
    }
    section.append(fields);
    disclosures.append(section);
  }
  if (options.childElementCount) disclosures.append(other);
  if (disclosures.childElementCount) card.append(disclosures);
  if (actions.childElementCount) card.append(actions);
  return card;
}

export function showChat(
  graphEvents: EventTarget, graphFetch: (path: string, init?: RequestInit) => Promise<Response>,
  currentPublications: () => Record<string, string>, reviewContext: () => ReviewChatSelection | undefined,
): (task?: TaskItem, reviewedPlan?: string, phaseId?: string) => void {
  const workspace = get("workspace");
  if (workspace.dataset.chatEnabled !== "true") return () => {};
  const independent = workspace.dataset.chatIndependent === "true";
  const fetchChat = independent ? window.fetch.bind(window) : graphFetch;
  let base = "";
  const title = get("chat-title");
  const form = get<HTMLFormElement>("chat-form");
  const input = get<HTMLTextAreaElement>("chat-input");
  const connection = get("chat-connection");
  const fresh = get<HTMLButtonElement>("chat-new");
  const status = get("chat-status");
  const output = get("chat-messages");
  const scroll = get("chat-scroll");
  const nearChatEnd = (height = scroll.clientHeight) => scroll.scrollHeight - scroll.scrollTop - height < 48;
  let previousChatHeight = scroll.clientHeight;
  new ResizeObserver(() => {
    const height = scroll.clientHeight;
    if (height && height < previousChatHeight && nearChatEnd(previousChatHeight)) {
      scroll.scrollTop = scroll.scrollHeight;
    }
    previousChatHeight = height;
  }).observe(scroll);
  const approvals = get("chat-approvals");
  const working = get("chat-working");
  const awaiting = get<HTMLButtonElement>("chat-awaiting");
  const modelButton = get<HTMLButtonElement>("chat-model");
  const modelLabel = get("chat-model-label");
  const nextModel = get("chat-next-model");
  const context = get("chat-context");
  const limits = get("chat-limits");
  const mainThread = get("chat-main-thread");
  const picker = get<HTMLDialogElement>("chat-model-picker");
  const options = get<HTMLSelectElement>("chat-model-options");
  const efforts = get<HTMLSelectElement>("chat-effort");
  const modelError = get("chat-model-error");
  const apply = get<HTMLButtonElement>("chat-model-apply");
  const permissionButton = get<HTMLButtonElement>("chat-permission");
  const permissionPicker = get<HTMLDialogElement>("chat-permission-picker");
  const permissionForm = get<HTMLFormElement>("chat-permission-form");
  const permissionOptions = get<HTMLFieldSetElement>("chat-permission-options");
  const permissionError = get("chat-permission-error");
  const permissionNext = get("chat-permission-next");
  const permissionApply = get<HTMLButtonElement>("chat-permission-apply");
  const drafts = new Map<string, string>();
  const completions = new Map<string, { task: CompletedTask; id: string; sending: boolean }>();
  const remoteRequests = new Map<string, { key: string; id: string; error?: string }>();
  const remoteRequestsKey = "worldmap-remote-requests";
  try {
    const saved = JSON.parse(sessionStorage.getItem(remoteRequestsKey) ?? "[]") as [string, { key: string; id: string }][];
    for (const [request, entry] of saved) {
      if (typeof request === "string" && typeof entry?.key === "string" && typeof entry.id === "string") {
        remoteRequests.set(request, { key: entry.key, id: entry.id });
      }
    }
  } catch {}
  const remoteFailure = document.createElement("p");
  remoteFailure.hidden = true;
  remoteFailure.setAttribute("role", "status");
  remoteFailure.className = "chat-connection";
  form.before(remoteFailure);
  const messageState = new WeakMap<Element, string>();
  let selected: TaskItem | undefined;
  let reviewedPlan: string | undefined;
  let currentFlow: FlowRequest | undefined;
  let selectedPhase: string | undefined;
  let scope = "";
  let epoch = 0;
  let read = 0;
  let state = empty;
  let posting = false;
  let connected = false;
  let streamAttempt = 0;
  let chatAttempt = 0;
  let retryTimer: number | undefined;
  let syncing: Exclude<ReadMode, "view"> | undefined;
  let pendingRefresh = false;
  let fault = "";
  let approvalSignature = "";
  let models: ModelChoice[] = [];
  let permissionList: PermissionProfiles | undefined;

  function chatConnected(): boolean {
    return connected && syncing !== "open" && !state.connectionLost && !state.resumeFailed
      && (!chatAttempt || Boolean(state.mainThread));
  }

  function updateTime(): void {
    working.hidden = !state.running || !connected || !awaiting.hidden;
    working.textContent = state.startedAt === undefined ? "작업 중" : `작업 중 ${duration(Date.now() - state.startedAt)}`;
  }
  window.setInterval(updateTime, 500);

  function route(history = false): string {
    const params = new URLSearchParams();
    if (selected && selected.id) {
      params.set("task", selected.key);
      params.set("id", selected.id);
      if (selectedPhase !== undefined) params.set("phase", selectedPhase);
    }
    if (history) params.set("history", "1");
    return `${base}/api/chat?${params}`;
  }

  function recoveryNotice(attempt: number): string {
    if (!attempt) return "";
    if (attempt <= retryLimit) return `재연결 중 (${attempt}/${retryLimit})`;
    if (streamAttempt) return "연결할 수 없습니다. 네트워크 상태를 확인한 뒤 새로고침해 주세요.";
    if (state.resumeFailed) return "저장된 Codex 대화를 재개할 수 없습니다.";
    if (state.historyUnavailable && !state.connectionLost) {
      return "Codex 대화 이력을 확인할 수 없습니다. 연결 상태를 확인한 뒤 새로고침해 주세요.";
    }
    return "Codex 대화에 연결할 수 없습니다. 연결 상태를 확인한 뒤 새로고침해 주세요.";
  }

  function draw(): void {
    const nearEnd = nearChatEnd();
    const invalid = selected && (!selected.id || selected.error);
    const attempt = streamAttempt || chatAttempt;
    const canAct = chatConnected() && !posting;
    const notice = invalid ? "" : recoveryNotice(attempt);
    if (connection.textContent !== notice) connection.textContent = notice;
    status.textContent = invalid ? "유효한 작업 계획을 확인한 뒤 대화를 열어 주세요."
      : attempt ? "" : fault || state.error || "";
    input.disabled = Boolean(invalid) || (independent && !base && streamAttempt === 0);
    fresh.hidden = Boolean(invalid) || !connected || !state.resumeFailed || attempt <= retryLimit;
    fresh.disabled = posting || state.running;
    awaiting.hidden = !state.approvals.some(approval => !approval.answered);
    updateTime();

    const previous = new Map(Array.from(output.children, child => [(child as HTMLLIElement).dataset.id, child as HTMLLIElement]));
    const pendingItems = new Set(state.approvals.filter(item => !item.answered).map(item => item.itemId));
    const rows: ChatRow[] = [];
    let group: ChatRow | undefined;
    let title: string | undefined;
    for (const item of state.messages) {
      if (!item.text && !item.activity && !item.timing) continue;
      if (isActivity(item)) {
        if (!group) {
          group = { items: [], title };
          rows.push(group);
        }
        group.items.push(item);
        continue;
      }
      group = undefined;
      const progress = activityTitle(item);
      title = progress?.title;
      if (!progress) rows.push({ items: [item] });
      else if (progress.body) rows.push({ items: [{ ...item, text: progress.body }] });
    }
    rows.forEach((row, index) => {
      const { items } = row;
      const { id } = items[0];
      const element = previous.get(id) ?? document.createElement("li");
      previous.delete(id);
      element.dataset.id = id;
      const activeItem = items.filter(item => item.active).at(-1);
      const waiting = Boolean(activeItem && pendingItems.has(activeItem.id));
      const content = JSON.stringify([row, waiting]);
      if (messageState.get(element) !== content) {
        showMessage(element, row, waiting);
        messageState.set(element, content);
      }
      const current = output.children[index];
      if (element !== current) output.insertBefore(element, current ?? null);
    });
    for (const element of previous.values()) element.remove();
    const signature = JSON.stringify([canAct, state.approvals]);
    if (signature !== approvalSignature) {
      const priorCards = new Map(Array.from(approvals.children, element => [(element as HTMLElement).dataset.id, element as HTMLElement]));
      state.approvals.forEach((approval, index) => {
        const card = priorCards.get(approval.id) ??
          approvalCard(approval, choice => void post({ action: "answer", request: approval.id, choice }));
        priorCards.delete(approval.id);
        card.dataset.pending = String(!approval.answered);
        for (const button of card.querySelectorAll("button")) button.disabled = !canAct || Boolean(approval.answered);
        const current = approvals.children[index];
        if (card !== current) approvals.insertBefore(card, current ?? null);
      });
      for (const card of priorCards.values()) card.remove();
      approvalSignature = signature;
    }
    const model = state.nextModel ?? state.model;
    modelLabel.textContent = model
      ? [model.name ?? model.model, model.effort].filter(Boolean).join(" ")
      : "모델 선택";
    modelLabel.lang = model ? "en" : "ko";
    nextModel.hidden = !state.nextModel;
    modelButton.disabled = Boolean(invalid) || !canAct;
    permissionButton.disabled = Boolean(invalid) || !canAct;
    if (permissionPicker.open) {
      const chosen = new FormData(permissionForm).get("permission");
      permissionApply.disabled = !canAct || typeof chosen !== "string" || chosen === appliedPermission(permissionList);
    }
    context.hidden = state.contextRemaining === undefined;
    context.textContent = state.contextRemaining === undefined ? "" : `Context ${100 - state.contextRemaining}% used`;
    const weekly = state.rateWindows?.find(window => window.minutes === 10_080);
    limits.hidden = !weekly;
    limits.textContent = weekly ? `weekly ${100 - weekly.used}% left` : "";
    limits.title = weekly?.resetsAt === undefined ? "" : `주간 한도 초기화 ${dateTime.format(weekly.resetsAt)}`;
    mainThread.hidden = !state.mainThread || !connected || Boolean(invalid);
    if (nearEnd) scroll.scrollTop = scroll.scrollHeight;
  }

  function resetRecovery(): void {
    window.clearTimeout(retryTimer);
    retryTimer = undefined;
    chatAttempt = 0;
    syncing = undefined;
    pendingRefresh = false;
  }

  function retryRead(mode: ReadMode): void {
    if (chatAttempt >= retryLimit) {
      chatAttempt = retryLimit + 1;
      return;
    }
    const delay = retryDelays[chatAttempt++];
    retryTimer = window.setTimeout(() => {
      retryTimer = undefined;
      void refresh(mode);
    }, delay);
  }

  async function refresh(mode: ReadMode = "view"): Promise<void> {
    if (!connected || (selected && (!selected.id || selected.error))) return;
    if (syncing || retryTimer !== undefined) {
      pendingRefresh = true;
      return;
    }
    syncing = mode === "view" ? undefined : mode;
    if (syncing === "open") draw();
    const version = epoch;
    const number = ++read;
    try {
      const response = await fetchChat(route(mode === "history"), mode === "open"
        ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "open" }) }
        : undefined);
      const next = await response.json();
      if (epoch !== version || number !== read) return;
      if (Array.isArray(next.messages)) state = next;
      const reopen = next.connectionLost || next.resumeFailed || (mode === "open" && response.status === 409);
      if (reopen || next.historyUnavailable || response.status >= 500) {
        if (chatAttempt <= retryLimit) retryRead(reopen || mode === "open" ? "open" : "history");
      } else {
        chatAttempt = 0;
        if (!response.ok && !Array.isArray(next.messages)) {
          state = { ...state, error: next.error ?? "Codex 대화 연결을 확인해 주세요." };
        }
      }
    } catch {
      if (epoch !== version || number !== read) return;
      if (chatAttempt <= retryLimit) retryRead(mode === "open" ? "open" : "history");
    } finally {
      if (epoch === version && number === read) {
        syncing = undefined;
        draw();
        if (pendingRefresh && retryTimer === undefined) {
          pendingRefresh = false;
          void refresh();
        }
      }
    }
  }

  async function post(body: object, accepted?: (result: Result) => void, rejected?: (message: string) => void,
    prepare?: () => Promise<void>): Promise<boolean> {
    if (!connected || posting || (selected && (!selected.id || selected.error))) return false;
    const version = epoch;
    const path = route();
    posting = true;
    fault = "";
    draw();
    try {
      await prepare?.();
      const response = await fetchChat(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const result = await response.json();
      if (version !== epoch) {
        if (response.ok && !rejected) accepted?.(result);
        return response.ok;
      }
      if (!response.ok) {
        if (Array.isArray(result.messages)) state = result;
        throw new Error(result.error ?? "Codex 요청을 다시 확인해 주세요.");
      }
      accepted?.(result);
      return true;
    } catch (error) {
      if (version === epoch) {
        if (rejected) rejected((error as Error).message);
        else fault = (error as Error).message;
      }
      return false;
    } finally {
      if (version === epoch) {
        posting = false;
        draw();
        void refresh();
      }
    }
  }

  async function checkCompletion(request: string): Promise<void> {
    const entry = completions.get(request);
    if (!entry || entry.sending) return;
    const path = `${base}/api/chat?completion=${request}`;
    try {
      const response = await fetchChat(path);
      if (response.status === 404) {
        completions.delete(request);
        return;
      }
      if (!response.ok || (await response.json()).status !== "completed" || completions.get(request) !== entry) return;
      completions.delete(request);
      graphEvents.dispatchEvent(new CustomEvent<CompletedTask>("task-completed", { detail: entry.task }));
      void fetchChat(path, { method: "POST" }).catch(() => {});
    } catch {}
  }

  function remoteRoute(task: { key: string; id: string }, request: string): string {
    return "/api/task-completion?" + new URLSearchParams({ task: task.key, id: task.id, request });
  }

  function saveRemoteRequests(): void {
    try {
      sessionStorage.setItem(remoteRequestsKey, JSON.stringify([...remoteRequests].map(([request, { key, id }]) => [request, { key, id }])));
    } catch {}
  }

  function showRemoteFailure(): void {
    const failure = [...remoteRequests.values()].find(entry => entry.key === selected?.key && entry.id === selected.id && entry.error);
    remoteFailure.textContent = failure?.error ?? "";
    remoteFailure.hidden = !failure;
  }

  async function checkRemote(request: string): Promise<void> {
    const entry = remoteRequests.get(request);
    if (!entry) return;
    try {
      const response = await graphFetch(remoteRoute(entry, request));
      if (remoteRequests.get(request) !== entry) return;
      if (response.status === 404) {
        remoteRequests.delete(request);
        saveRemoteRequests();
        showRemoteFailure();
        return;
      }
      if (!response.ok) return;
      const state = await response.json() as { status: string; summary?: CompletedTask; error?: string };
      if (remoteRequests.get(request) !== entry) return;
      entry.error = state.error;
      if (state.status === "completed") {
        remoteRequests.delete(request);
        saveRemoteRequests();
        if (state.summary) graphEvents.dispatchEvent(new CustomEvent<CompletedTask>("task-completed", { detail: state.summary }));
      }
      showRemoteFailure();
    } catch {}
  }

  function remoteAction(task: { key: string; id: string }, request: string, action: "prepare" | "resume" | "cancel") {
    return graphFetch(remoteRoute(task, request), {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action }),
    });
  }

  graphEvents.addEventListener("task-selected", event => {
    const task = (event as CustomEvent<TaskItem>).detail;
    if (!task.id || task.error) return;
    const selectedTask = { key: task.key, id: task.id };
    const request = crypto.randomUUID();
    void remoteAction(selectedTask, request, "resume").then(async response => {
      if (response.ok && (await response.json()).request === request) {
        remoteRequests.set(request, selectedTask);
        saveRemoteRequests();
        void checkRemote(request);
      }
    }).catch(() => {});
  });
  graphEvents.addEventListener("remote-completion", event => {
    const { key, id } = JSON.parse((event as MessageEvent<string>).data);
    for (const [request, entry] of remoteRequests) if (entry.key === key && entry.id === id) void checkRemote(request);
  });
  graphEvents.addEventListener("open", () => {
    for (const request of remoteRequests.keys()) void checkRemote(request);
  });

  async function checkFlow(): Promise<void> {
    const entry = currentFlow;
    if (!entry || entry.sending) return;
    if (entry.checking) {
      entry.checkAgain = true;
      return;
    }
    entry.checking = true;
    const path = `${base}/api/chat?` + new URLSearchParams({ flow: entry.id });
    try {
      const response = await fetchChat(path);
      if (currentFlow !== entry) return;
      if (response.status === 404) currentFlow = undefined;
      if (response.status !== 200) return;
      const result = await response.json() as ChatFlowResult;
      if (currentFlow !== entry || result.requestId !== entry.id) return;
      currentFlow = undefined;
      if (!entry.dismissed) graphEvents.dispatchEvent(new CustomEvent<ChatFlowDelivery>("chat-flow-result", {
        detail: { result, publications: entry.publications },
      }));
      void fetchChat(path, { method: "POST" }).catch(() => {});
    } catch {
      // 같은 탭에서 다시 연결하면 아직 보관 중인 결과를 확인합니다.
    } finally {
      entry.checking = false;
      if (currentFlow === entry && entry.checkAgain) {
        entry.checkAgain = false;
        void checkFlow();
      }
    }
  }

  graphEvents.addEventListener("chat-flow-dismissed", () => {
    if (currentFlow) currentFlow.dismissed = true;
  });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const text = input.value;
    const origin = scope;
    if (!text.trim() || state.running || posting || !chatConnected() || (selected && (!selected.id || selected.error))) return;
    const flow = selected ? undefined : { id: crypto.randomUUID(), publications: currentPublications(), sending: true };
    if (flow) currentFlow = flow;
    const completion = selected?.id ? crypto.randomUUID() : undefined;
    const target = selected?.id ? { key: selected.key, id: selected.id } : undefined;
    if (completion && selected?.id) {
      const { id, key, title, summary } = selected;
      completions.set(completion, { task: { key, title, summary }, id, sending: true });
    }
    const review = selected && selectedPhase === undefined ? reviewContext() : undefined;
    void post({ action: "send", text, completion, reviewedPlan, flowRequest: flow?.id, reviewContext: review }, undefined, undefined, completion && target ? async () => {
      const response = await remoteAction(target, completion, "prepare");
      if (!response.ok) throw new Error((await response.json()).error ?? "현재 작업의 마무리 상태를 확인해 주세요.");
      remoteRequests.set(completion, target);
      saveRemoteRequests();
    } : undefined).then(sent => {
      if (sent) {
        if (origin === scope && input.value === text) {
          input.value = "";
          draw();
        } else if (origin !== scope && drafts.get(origin) === text) drafts.delete(origin);
      } else if (completion && target) {
        remoteRequests.delete(completion);
        saveRemoteRequests();
        void remoteAction(target, completion, "cancel").catch(() => {});
      }
      if (flow && currentFlow === flow) {
        if (sent) {
          flow.sending = false;
          void checkFlow();
        } else currentFlow = undefined;
      }
      if (!completion) return;
      const entry = completions.get(completion);
      if (entry) entry.sending = false;
      void checkCompletion(completion);
      void checkRemote(completion);
    });
  });
  input.addEventListener("keydown", event => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (input.value.trim() && !event.repeat) form.requestSubmit();
  });
  awaiting.addEventListener("click", () => {
    const card = approvals.querySelector<HTMLElement>(".chat-approval[data-pending='true']");
    card?.scrollIntoView({ block: "start" });
    card?.focus({ preventScroll: true });
  });
  function updateEfforts(selectedEffort?: string): void {
    const selected = models.find(model => model.model === options.value);
    efforts.replaceChildren(...(selected?.efforts ?? []).map(effort => new Option(effortLabel(effort), effort)));
    efforts.disabled = !efforts.options.length;
    const choice = selectedEffort && selected?.efforts.includes(selectedEffort) ? selectedEffort : selected?.defaultEffort;
    if (choice) efforts.value = choice;
  }
  modelButton.addEventListener("click", () => {
    modelError.textContent = "";
    options.replaceChildren();
    updateEfforts();
    apply.disabled = true;
    picker.showModal();
    void post({ action: "models" }, (result) => {
      models = result.models ?? [];
      const current = result.nextModel ?? result.model;
      options.replaceChildren(...models.map(model => new Option(model.name, model.model)));
      if (current && models.some(model => model.model === current.model)) options.value = current.model;
      updateEfforts(current?.model === options.value ? current?.effort : undefined);
      apply.disabled = !models.length;
      modelError.textContent = models.length ? "" : "선택할 수 있는 모델이 없습니다.";
    }, message => { modelError.textContent = message; });
  });
  options.addEventListener("change", () => updateEfforts());
  get("chat-model-cancel").addEventListener("click", () => picker.close());
  get("chat-model-form").addEventListener("submit", event => {
    event.preventDefault();
    if (!options.value || posting) return;
    apply.disabled = true;
    modelError.textContent = "";
    void post({ action: "model", model: options.value, effort: efforts.value || undefined }, () => picker.close(), message => {
      apply.disabled = false;
      modelError.textContent = message;
    });
  });
  function showPermissionProfiles(list: PermissionProfiles): void {
    permissionList = list;
    const current = appliedPermission(list);
    const builtIns = new Map<string, readonly [string, string]>([
      [":read-only", ["읽기 전용", "파일을 읽을 수 있습니다."]],
      [":workspace", ["작업 폴더 수정 허용", "현재 작업 폴더의 파일을 수정할 수 있습니다."]],
      [":danger-full-access", ["전체 접근", "파일과 인터넷에 제한 없이 접근할 수 있습니다."]],
    ]);
    let index = 0;
    function option(value: string, name: string, description: string | undefined, allowed: boolean): HTMLElement {
      index++;
      const label = document.createElement("label");
      label.className = "chat-permission-option";
      if (value === "mode:full") label.dataset.broad = "true";
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "permission";
      radio.value = value;
      radio.checked = value === current;
      radio.disabled = !allowed;
      const copy = document.createElement("span");
      const title = document.createElement("strong");
      title.id = `chat-permission-name-${index}`;
      title.textContent = name;
      radio.setAttribute("aria-labelledby", title.id);
      copy.append(title);
      const note = document.createElement("small");
      note.id = `chat-permission-description-${index}`;
      note.textContent = [description, !allowed && "이 대화에서 사용할 수 없습니다."].filter(Boolean).join(" ");
      if (note.textContent) {
        radio.setAttribute("aria-describedby", note.id);
        copy.append(note);
      }
      label.append(radio, copy);
      if (radio.checked) {
        const applied = document.createElement("span");
        applied.className = "chat-permission-current";
        applied.setAttribute("role", "img");
        applied.setAttribute("aria-label", "현재 권한");
        applied.textContent = "✓";
        label.append(applied);
      }
      return label;
    }
    const modeRows = (list.modes ?? []).map(mode => option(`mode:${mode.id}`, ...permissionModes[mode.id], mode.allowed));
    const others = list.profiles.filter(profile => profile.id !== ":workspace" && profile.id !== ":danger-full-access" ||
      !modeRows.length || (!list.currentMode && profile.id === list.current));
    permissionOptions.replaceChildren(...modeRows);
    if (others.length) {
      const alternatives = disclosure("다른 권한 프로필");
      alternatives.className = "chat-permission-alternatives";
      alternatives.open = !modeRows.length || (!list.currentMode && others.some(profile => profile.id === list.current));
      for (const profile of others) {
        const [name, description] = builtIns.get(profile.id) ?? [profile.id, profile.description] as const;
        alternatives.append(option(`profile:${profile.id}`, name, description, profile.allowed));
      }
      permissionOptions.append(alternatives);
    }
    permissionOptions.hidden = !modeRows.length && !others.length;
    permissionNext.hidden = !list.next;
    if (permissionOptions.hidden) permissionError.textContent = "선택할 수 있는 권한이 없습니다.";
  }

  permissionButton.addEventListener("click", () => {
    permissionList = undefined;
    permissionOptions.replaceChildren();
    permissionOptions.hidden = permissionNext.hidden = true;
    permissionError.textContent = "";
    permissionApply.disabled = true;
    permissionPicker.showModal();
    void post({ action: "permission-profiles" }, result => {
      if (result.permissions) showPermissionProfiles(result.permissions);
    }, message => { permissionError.textContent = message; });
  });
  permissionOptions.addEventListener("change", draw);
  get("chat-permission-close").addEventListener("click", () => permissionPicker.close());
  permissionForm.addEventListener("submit", event => {
    event.preventDefault();
    const selection = new FormData(permissionForm).get("permission");
    if (!permissionList || typeof selection !== "string" || permissionApply.disabled) return;
    const list = permissionList;
    const change = selection.startsWith("mode:") ? { action: "permission-mode", mode: selection.slice(5) } :
      { action: "permission-profile", profile: selection.slice(8) };
    permissionError.textContent = "";
    void post({ ...change, threadId: list.threadId }, () => {
      queueMicrotask(() => {
        if (!permissionPicker.open) return;
        permissionPicker.close();
        permissionButton.focus();
      });
    }, message => { permissionError.textContent = message; });
  });
  fresh.addEventListener("click", () => {
    const home = !selected;
    void post({ action: "new" }, () => {
      if (home) currentFlow = undefined;
    });
  });
  function observe(events: EventTarget): void {
    events.addEventListener("open", () => {
      if (streamAttempt > retryLimit) return;
      const wasDisconnected = !connected;
      connected = true;
      streamAttempt = 0;
      if (wasDisconnected) resetRecovery();
      void refresh(wasDisconnected && selected && !state.mainThread ? "open" : "history");
      for (const request of completions.keys()) void checkCompletion(request);
      void checkFlow();
    });
    events.addEventListener("chat", (event) => {
      const data = JSON.parse((event as MessageEvent<string>).data);
      if (data.all || (data.taskId === (selected?.id ?? null) &&
          data.taskKey === (selected?.key ?? null) && data.phaseId === (selectedPhase ?? null))) void refresh();
      if (data.flow) void checkFlow();
      if (data.completion) {
        for (const [request, entry] of completions) {
          if (entry.id === data.taskId && entry.task.key === data.taskKey) void checkCompletion(request);
        }
      }
    });
    events.addEventListener("error", () => {
      if (streamAttempt > retryLimit) return;
      connected = false;
      read++;
      resetRecovery();
      // 첫 오류는 단절을 알리고 이후 오류는 브라우저가 실제 재접속에 실패할 때 도착한다.
      const stream = events instanceof EventSource ? events : undefined;
      streamAttempt = stream?.readyState === EventSource.CLOSED ? retryLimit + 1 : streamAttempt + 1;
      if (streamAttempt > retryLimit) stream?.close();
      draw();
    });
  }

  async function connectIndependent(): Promise<void> {
    try {
      const response = await graphFetch("/api/chat-connection", { method: "POST" });
      if (!response.ok) throw new Error();
      const connection = await response.json();
      if (typeof connection.base !== "string" || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/[a-f0-9]{64}$/.test(connection.base)) {
        throw new Error();
      }
      base = connection.base;
      const events = new EventSource(base + "/api/events");
      observe(events);
      window.addEventListener("pagehide", event => { if (!event.persisted) events.close(); });
    } catch {
      streamAttempt = retryLimit + 1;
      draw();
    }
  }

  draw();
  if (independent) void connectIndependent();
  else observe(graphEvents);
  return (task, planVersion, phaseId) => {
    reviewedPlan = planVersion;
    selectedPhase = phaseId;
    const next = task ? JSON.stringify([task.key, task.id, phaseId ?? null, Boolean(task.error)]) : "";
    selected = task;
    showRemoteFailure();
    title.textContent = task ? "작업 대화" : "프로젝트 대화";
    const phaseTitle = task?.phases.find(({ id }) => id === phaseId)?.title;
    title.title = task && phaseTitle ? `${task.title} / ${phaseTitle}` : task?.title ?? title.textContent;
    input.placeholder = task ? "메시지" : "";
    if (scope === next) return;
    drafts.set(scope, input.value);
    scope = next;
    input.value = drafts.get(scope) ?? "";
    epoch++;
    resetRecovery();
    if (picker.open) picker.close();
    if (permissionPicker.open) permissionPicker.close();
    state = empty;
    fault = "";
    posting = false;
    output.replaceChildren();
    approvals.replaceChildren();
    approvalSignature = "";
    draw();
    if (task?.id && !task.error) void refresh("open");
    else void refresh();
  };
}
