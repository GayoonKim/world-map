import { showFloatingWindow } from "./source-window-browser.js";
import type { CompletedTask, TaskItem, TaskList, TaskPreview,
  TaskReview, TaskReviewAlternative, WorkspacePreparationView } from "./plan.js";

import type { ReviewView } from "./pr-review.js";

const statusText = { review: "리뷰 대기", hold: "검증 보류" } as const;

const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const taskViewKey = ({ key, id }: Pick<TaskItem, "key" | "id">): string => JSON.stringify([key, id]);

function button(title: string, value: string, pressed: boolean, pick: () => void): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = "button";
  element.textContent = title;
  element.value = value;
  element.setAttribute("aria-pressed", String(pressed));
  element.addEventListener("click", pick);
  return element;
}

function replaceNavigation(container: HTMLElement, children: HTMLElement[]): void {
  const focus = document.activeElement instanceof HTMLButtonElement && container.contains(document.activeElement)
    ? document.activeElement.value : undefined;
  container.replaceChildren(...children);
  if (focus) Array.from(container.querySelectorAll("button")).find((item) => item.value === focus)?.focus();
}

function renderReviewText(element: HTMLElement, text: string, codeByDefault = false): void {
  const parts = text.split(/(?<!`)`([^`\r\n]+)`(?!`)/u);
  const content = document.createDocumentFragment();
  for (const [index, part] of parts.entries()) {
    if (index % 2 === 1 || (codeByDefault && parts.length === 1)) {
      const code = document.createElement("code");
      code.textContent = part;
      content.append(code);
    } else {
      content.append(part);
    }
  }
  element.replaceChildren(content);
}

type ReviewTableOption = { name: string } & Partial<TaskReviewAlternative>;

function renderReviewTable(candidates: ReviewTableOption[]): HTMLElement {
  const frame = document.createElement("div");
  frame.className = "task-review-comparison";
  const table = document.createElement("table");
  const caption = table.createCaption();
  caption.className = "visually-hidden";
  caption.textContent = `후보 비교 (${candidates.map(({ name }) => name.replaceAll("`", "")).join(", ")})`;
  const header = table.createTHead().insertRow();
  const criteria = document.createElement("th");
  criteria.scope = "col";
  criteria.textContent = "검토 기준";
  header.append(criteria);
  for (const option of candidates) {
    const heading = document.createElement("th");
    heading.scope = "col";
    renderReviewText(heading, option.name);
    if (option.selected) {
      heading.className = "task-review-choice";
      const label = document.createElement("span");
      label.className = "task-review-chosen";
      label.textContent = "채택안";
      heading.append(" ", label);
    }
    header.append(heading);
  }
  const body = table.createTBody();
  for (const [label, field] of [
    ["동작 방식", "intent"], ["아키텍처 영향", "architectureImpact"],
    ["장점", "advantages"], ["단점", "disadvantages"], ["트레이드오프", "tradeoff"],
  ] as const) {
    const row = body.insertRow();
    const term = document.createElement("th");
    term.scope = "row";
    term.textContent = label;
    row.append(term);
    for (const option of candidates) {
      const cell = row.insertCell();
      cell.classList.toggle("task-review-choice", Boolean(option.selected));
      renderReviewText(cell, option[field] ?? "미기록");
    }
  }
  frame.append(table);
  return frame;
}

export function showTaskPreviews(
  events: EventTarget, selectChat: (task?: TaskItem, reviewedPlan?: string) => void, graphFetch: (path: string, init?: RequestInit) => Promise<Response>,
  openRelatedCode: (task: TaskItem, review: ReviewView, trigger: HTMLButtonElement) => Promise<void>,
): (names: Map<string, string>) => void {
  const navigation = get("task-list");
  const back = get<HTMLButtonElement>("show-base-map");
  const base = get("base-map");
  const completionPanel = get("task-completion-summary");
  const completionTitle = get("task-completion-title");
  const completionChanges = get("task-completion-changes");
  const completionLocations = get("task-completion-locations");
  const completionClose = get<HTMLButtonElement>("dismiss-task-completion");
  const completionWindow = showFloatingWindow(completionPanel, {
    header: get("task-completion-header"),
    move: get("move-task-completion"),
    resize: get("resize-task-completion"),
    close: completionClose,
    initialSize: { width: 360, height: 176 },
    minimumSize: { width: 240, height: 120 },
    initialPosition: (area, { width, height }) => ({ x: area.right - width - 48, y: area.bottom - height - 48 }),
    bounds() {
      if (!base.hidden) return { left: 0, top: 0, right: document.documentElement.clientWidth, bottom: document.documentElement.clientHeight };
    },
  });
  window.addEventListener("resize", completionWindow.fit);
  const pendingCompletions: CompletedTask[] = [];
  const taskMap = get("task-map");
  const map = get("base-map").parentElement!;
  const notice = get("task-preview-error");
  const spinner = get("task-preview-spinner");
  const alternativesPanel = get("task-review-alternatives");
  const alternativeTables = get("task-review-alternative-tables");
  const chatEnabled = get("workspace").dataset.chatEnabled === "true";
  const approvalPanel = get("task-preparation");
  const approvalTargets = get("task-preparation-targets");
  const approve = get<HTMLButtonElement>("approve-implementation");
  const preparationMessage = get("task-preparation-status");
  const preparationSpinner = get("task-preparation-spinner");
  let catalog: TaskList = { tasks: [], revision: 0 };
  let repositoryNames = new Map<string, string>();
  let selected: TaskItem | undefined;
  let listRequest = 0;
  let previewRequest = 0;
  let connected = false;
  let reviewedPlan: string | undefined;
  let preparationRequest = 0;
  let preparation: WorkspacePreparationView | undefined;
  let preparationError: string | undefined;
  const sendingApprovals = new Set<string>();
  const cache = new Map<string, TaskPreview>();
  const planTab = get<HTMLButtonElement>("task-plan-tab");
  const prTab = get<HTMLButtonElement>("task-pr-tab");
  const tabs = [planTab, get<HTMLButtonElement>("task-tests-tab"), prTab];
  let activeTab = planTab;
  let renderedPullReviews = "";

  function showTab(next: HTMLButtonElement): void {
    activeTab = next;
    for (const tab of tabs) {
      const active = tab === next;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
      const panel = get(tab.getAttribute("aria-controls")!);
      panel.hidden = !active;
      if (active) panel.prepend(notice, spinner);
    }
  }

  for (const tab of tabs) {
    tab.addEventListener("click", () => showTab(tab));
    tab.addEventListener("keydown", event => {
      const visible = tabs.filter(candidate => !candidate.hidden);
      const index = visible.indexOf(tab);
      const next = event.key === "Home" ? visible[0] : event.key === "End" ? visible.at(-1) :
        event.key === "ArrowRight" ? visible[(index + 1) % visible.length] :
        event.key === "ArrowLeft" ? visible[(index + visible.length - 1) % visible.length] : undefined;
      if (!next) return;
      event.preventDefault();
      showTab(next);
      next.focus();
    });
  }
  let reviewComparison: { approach: TaskReview["approach"]; groupSize: number } | undefined;

  function showReviewComparisons(approach: TaskReview["approach"]): void {
    const options = approach.alternatives ?? [];
    const hasChoice = options.some(option => option.selected);
    alternativesPanel.hidden = options.length === 0 || (hasChoice && options.length === 1);
    const groupSize = alternativesPanel.clientWidth >= 660 ? 3 : 2;
    if (reviewComparison?.approach === approach && reviewComparison.groupSize === groupSize) return;
    reviewComparison = { approach, groupSize };
    if (alternativesPanel.hidden) {
      alternativeTables.replaceChildren();
      return;
    }
    const candidates = hasChoice ? options : [
      { name: approach.technology, intent: approach.method, architectureImpact: approach.architectureImpact, selected: true },
      ...options,
    ];
    const tables = document.createDocumentFragment();
    for (let index = 0; index < candidates.length; index += groupSize) {
      tables.append(renderReviewTable(candidates.slice(index, index + groupSize)));
    }
    alternativeTables.replaceChildren(tables);
  }

  new ResizeObserver(([entry]) => {
    if (entry?.contentRect.width && reviewComparison) showReviewComparisons(reviewComparison.approach);
  }).observe(alternativesPanel);

  function showCompletion(): void {
    if (base.hidden) return;
    if (!completionPanel.hidden) {
      completionWindow.fit();
      return;
    }
    if (!catalog.revision || catalog.error) return;
    const index = pendingCompletions.findIndex(result => !catalog.tasks.some(task => task.key === result.key));
    if (index === -1) return;
    const [result] = pendingCompletions.splice(index, 1);
    completionTitle.title = completionTitle.textContent = `완료한 작업: ${result.title}`;
    completionChanges.replaceChildren(...(result.summary?.changes ?? []).map(change => {
      const item = document.createElement("li");
      item.textContent = change;
      return item;
    }));
    completionLocations.replaceChildren(...(result.summary?.locations ?? []).map(({ name, file }) => {
      const item = document.createElement("li");
      const declaration = document.createElement("code");
      declaration.textContent = name;
      const path = document.createElement("small");
      path.textContent = file;
      item.append(declaration, path);
      return item;
    }));
    completionChanges.hidden = !completionChanges.childElementCount;
    completionLocations.hidden = !completionLocations.childElementCount;
    completionPanel.hidden = false;
    completionWindow.fit();
  }

  completionClose.addEventListener("click", () => {
    completionWindow.cancelDrag();
    completionPanel.hidden = true;
    completionTitle.title = completionTitle.textContent = "";
    completionChanges.replaceChildren();
    completionLocations.replaceChildren();
    showCompletion();
  });
  events.addEventListener("task-completed", (event) => {
    pendingCompletions.push((event as CustomEvent<CompletedTask>).detail);
    showCompletion();
  });

  async function getJson<T>(path: string): Promise<T> {
    const response = await graphFetch(path);
    if (!response.ok) throw new Error("World Map의 응답을 확인할 수 없습니다.");
    return response.json() as Promise<T>;
  }

  function showPreparation(): void {
    approvalPanel.hidden = chatEnabled || !selected?.hasImplementation;
    if (approvalPanel.hidden) return;
    const preparing = sendingApprovals.has(taskViewKey(selected!)) || preparation?.status === "preparing";
    const ready = preparation?.status === "ready" && preparation.planVersion === reviewedPlan;
    const retry = preparation?.status === "failed";
    approve.textContent = retry ? "작업 공간 준비 다시 시도" : "구현 승인";
    approve.hidden = Boolean(ready);
    approve.disabled = Boolean(!connected || preparing || !reviewedPlan || preparation?.planVersion !== reviewedPlan);
    preparationSpinner.hidden = !preparing;
    approvalTargets.replaceChildren(...(preparation?.workspaces ?? []).map(({ repository, path, baseCommit }) => {
      const row = document.createElement("li");
      const commit = document.createElement("code");
      commit.textContent = baseCommit;
      row.append(`${repository} / ${path} / `, commit);
      return row;
    }));
    const error = preparationError ?? preparation?.error;
    preparationMessage.classList.toggle("task-error", Boolean(error));
    preparationMessage.textContent = error ?? (ready ? "전용 작업 공간이 준비됐습니다." : "");
  }

  async function refreshPreparation(): Promise<void> {
    const task = selected;
    if (chatEnabled || !task?.id || !task.hasImplementation) return;
    const request = ++preparationRequest;
    const params = new URLSearchParams({ task: task.key, id: task.id });
    try {
      const response = await graphFetch(`/api/task-preparation?${params}`);
      const result = await response.json() as WorkspacePreparationView;
      if (request !== preparationRequest || !selected || taskViewKey(task) !== taskViewKey(selected)) return;
      preparation = response.ok ? result : undefined;
      preparationError = response.ok ? undefined : result.error ?? "작업 공간 준비 상태를 확인해 주세요.";
    } catch {
      if (request !== preparationRequest) return;
      preparation = undefined;
      preparationError = "작업 공간 준비 상태를 확인할 수 없습니다. 연결을 확인해 주세요.";
    }
    showPreparation();
  }

  approve.addEventListener("click", async () => {
    const task = selected;
    if (!task?.id || !reviewedPlan || approve.disabled) return;
    const params = new URLSearchParams({ task: task.key, id: task.id });
    const key = taskViewKey(task);
    sendingApprovals.add(key);
    showPreparation();
    try {
      const response = await graphFetch(`/api/task-preparation?${params}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ planVersion: reviewedPlan }),
      });
      const result = await response.json() as WorkspacePreparationView;
      if (!response.ok) throw new Error(result.error ?? "구현 승인을 다시 시도해 주세요.");
      if (selected && taskViewKey(task) === taskViewKey(selected)) await refreshPreparation();
    } catch (error) {
      if (selected && taskViewKey(task) === taskViewKey(selected)) {
        preparationError = (error as Error).message;
      }
    } finally {
      sendingApprovals.delete(key);
      showPreparation();
    }
  });

  function showPlan(): void {
    const task = selected;
    if (!task) return;
    const preview = cache.get(taskViewKey(task));
    showTests(preview?.review);
    showPullReviews(task, preview?.pullReviews ?? []);
    const review = preview?.review;
    get("task-review").hidden = !review;
    if (!review) return;
    renderReviewText(get("task-review-change"), review.change);
    renderReviewText(get("task-review-technology"), review.approach.technology, true);
    renderReviewText(get("task-review-method"), review.approach.method);
    renderReviewText(get("task-review-reason"), review.approach.reason);
    for (const [id, text] of [
      ["task-review-intent", review.intent], ["task-review-architecture", review.approach.architectureImpact],
    ] as const) {
      const note = get(id);
      note.hidden = text === undefined;
      renderReviewText(note.querySelector("p")!, text ?? "");
    }
    showReviewComparisons(review.approach);
    get("task-review-analogy").hidden = !review.analogy;
    renderReviewText(get("task-review-analogy-text"), review.analogy ?? "");
    for (const [id, texts] of [
      ["task-review-examples", review.examples], ["task-review-acceptance", review.acceptance],
    ] as const) {
      get(id).replaceChildren(...texts.map(text => {
        const item = document.createElement("li");
        renderReviewText(item, text);
        return item;
      }));
    }
  }

  function reviewFacts(items: [string, string][]): HTMLDListElement {
    const list = document.createElement("dl");
    for (const [label, text] of items) {
      const term = document.createElement("dt");
      const detail = document.createElement("dd");
      term.textContent = label;
      renderReviewText(detail, text);
      list.append(term, detail);
    }
    return list;
  }

  function showTests(review: TaskReview | undefined): void {
    const tests = review?.tests ?? [];
    get("task-tests-empty").hidden = !review || Boolean(tests.length);
    get("task-tests").replaceChildren(...tests.map(test => {
      const section = document.createElement("section");
      section.className = "task-tab-entry";
      const heading = document.createElement("h2");
      heading.textContent = test.name;
      const facts: [string, string][] = [["실행 조건과 절차", test.steps], ["통과 기준", test.expected]];
      if (test.basis) facts.push(["운영 근거", test.basis]);
      section.append(heading, reviewFacts(facts));
      return section;
    }));
  }

  function reviewLink(label: string, url: string): HTMLAnchorElement {
    const link = document.createElement("a");
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = label;
    const external = document.createElement("span");
    external.textContent = " ↗";
    external.setAttribute("aria-hidden", "true");
    link.append(external);
    return link;
  }

  function showPullReviews(task: TaskItem, reviews: ReviewView[]): void {
    prTab.hidden = !task.reviewStatus;
    if (prTab.hidden && activeTab === prTab) {
      const focused = document.activeElement === prTab || get("task-pr-panel").contains(document.activeElement);
      showTab(planTab);
      if (focused) planTab.focus();
    }
    const rendered = JSON.stringify([taskViewKey(task), reviews]);
    if (rendered === renderedPullReviews) return;
    renderedPullReviews = rendered;
    get("task-pr-reviews").replaceChildren(...reviews.map(review => {
      const article = document.createElement("article");
      article.className = "task-tab-entry";
      const badge = document.createElement("span");
      badge.className = "task-pr-status";
      badge.dataset.status = review.status;
      badge.textContent = statusText[review.status];
      const heading = document.createElement("h2");
      heading.textContent = review.repository + " #" + review.number;
      const facts: [string, string][] = [["멈춘 이유", review.reason], ["다음 조치", review.nextAction]];
      if (review.owner) facts.push(["담당 역할", review.owner]);
      const actions = document.createElement("div");
      actions.className = "task-pr-actions";
      actions.append(reviewLink("GitHub에서 리뷰", "https://github.com/" + review.repository + "/pull/" + review.number + "/files"));
      if (review.log) actions.append(reviewLink("검사 로그 보기", review.log));
      const message = document.createElement("p");
      message.className = "message task-error";
      message.setAttribute("role", "status");
      message.hidden = true;
      if (review.source) {
        const source = document.createElement("button");
        source.type = "button";
        source.textContent = "관련 코드 보기";
        source.addEventListener("click", async () => {
          message.hidden = true;
          source.disabled = true;
          try {
            await openRelatedCode(task, review, source);
          } catch (error) {
            message.textContent = (error as Error).message;
            message.hidden = false;
          } finally {
            source.disabled = false;
          }
        });
        actions.append(source);
      }
      article.append(badge, heading, reviewFacts(facts), actions, message);
      return article;
    }));
  }

  function listView(): void {
    get("task-list-message").textContent = catalog.error ?? (catalog.tasks.length ? "" : "진행 중 작업이 없습니다.");
    const groups = new Map<string, TaskItem[]>();
    for (const task of catalog.tasks) {
      const ids = (task.repositoryIds ?? []).filter(id => repositoryNames.has(id));
      for (const id of ids.length ? ids : [""]) {
        const group = groups.get(id) ?? [];
        group.push(task);
        groups.set(id, group);
      }
    }
    const expanded = new Map(Array.from(navigation.querySelectorAll("details"), group => [group.dataset.repository, group.open]));
    replaceNavigation(navigation, Array.from(groups, ([repository, tasks]) => {
      const entry = document.createElement("li");
      const folder = document.createElement("details");
      folder.dataset.repository = repository;
      folder.open = expanded.get(repository) ?? true;
      const heading = document.createElement("summary");
      heading.textContent = repositoryNames.get(repository) ?? "저장소 미지정";
      const list = document.createElement("ul");
      for (const task of tasks) {
        const item = document.createElement("li");
        const row = button(task.title, JSON.stringify([repository, task.key]), task.key === selected?.key,
          () => {
            open(task);
            events.dispatchEvent(new CustomEvent<TaskItem>("task-selected", { detail: task }));
          });
        row.className = "sidebar-tree-item";
        row.title = task.title;
        if (task.reviewStatus) {
          const status = document.createElement("span");
          status.className = "task-row-status";
          status.dataset.status = task.reviewStatus;
          status.textContent = statusText[task.reviewStatus];
          row.classList.add("task-row-with-status");
          row.append(status);
        }
        item.append(row);
        list.append(item);
      }
      folder.append(heading, list);
      entry.append(folder);
      return entry;
    }));
  }

  function close(): void {
    selected = undefined;
    preparationRequest++;
    reviewedPlan = undefined;
    preparation = undefined;
    preparationError = undefined;
    selectChat();
    previewRequest++;
    taskMap.hidden = back.hidden = true;
    base.hidden = false;
    map.setAttribute("aria-labelledby", "map-heading");
    listView();
    showCompletion();
  }

  function open(task: TaskItem): void {
    const changedTask = !selected || taskViewKey(task) !== taskViewKey(selected);
    selected = task;
    reviewedPlan = undefined;
    if (changedTask) {
      preparationRequest++;
      preparation = undefined;
      preparationError = undefined;
      showTab(planTab);
    }
    showPreparation();
    void refreshPreparation();
    selectChat(task);
    const number = ++previewRequest;
    completionWindow.cancelDrag();
    base.hidden = true;
    taskMap.hidden = back.hidden = false;
    map.setAttribute("aria-labelledby", "task-title");
    get("task-title").textContent = task.title;
    listView();
    showPlan();
    const key = taskViewKey(task);
    const showError = (message: string) => {
      notice.textContent = `${cache.has(key) ? "마지막 유효 미리보기를 표시합니다. " : ""}${message}`;
    };
    if (task.error) showError(task.error);
    else notice.textContent = "";
    spinner.hidden = Boolean(task.error) || cache.has(key);
    if (task.error) return;
    const params = new URLSearchParams({ task: task.key, revision: String(catalog.revision) });
    void getJson<TaskPreview>(`/api/task?${params}`).then((result) => {
      if (number !== previewRequest) return;
      spinner.hidden = true;
      if (result.stale) { void refresh(); return; }
      if (result.review) {
        cache.set(key, result);
        showPlan();
        reviewedPlan = result.planVersion;
        selectChat(task, reviewedPlan);
        showPreparation();
      }
      if (result.error) showError(result.error);
      else notice.textContent = "";
    }).catch(() => {
      if (number !== previewRequest) return;
      spinner.hidden = true;
      showError("미리보기를 확인할 수 없습니다. World Map 주소를 확인해 주세요.");
    });
  }

  async function refresh(): Promise<void> {
    const number = ++listRequest;
    try {
      const data = await getJson<TaskList>("/api/tasks");
      if (number !== listRequest) return;
      if (data.error && !data.tasks.length) {
        get("task-list-message").textContent = data.error;
        return;
      }
      catalog = data;
      const valid = new Set(data.tasks.map(taskViewKey));
      for (const key of cache.keys()) if (!valid.has(key)) cache.delete(key);
      if (selected) {
        const task = data.tasks.find((task) => task.key === selected?.key);
        if (task) open(task);
        else close();
      } else {
        listView();
        showCompletion();
      }
    } catch {
      if (number !== listRequest) return;
      get("task-list-message").textContent = "작업 목록을 확인할 수 없습니다. World Map 주소를 확인해 주세요.";
    }
  }

  back.addEventListener("click", close);
  events.addEventListener("open", () => {
    connected = true;
    void refresh();
  });
  events.addEventListener("error", () => {
    connected = false;
    listRequest++;
    previewRequest++;
    preparationRequest++;
    showPreparation();
    spinner.hidden = true;
  });
  events.addEventListener("tasks", () => void refresh());
  events.addEventListener("task-preparation", (event) => {
    if (JSON.parse((event as MessageEvent<string>).data).task === selected?.id) void refreshPreparation();
  });
  return (names) => {
    if (names.size === repositoryNames.size && Array.from(names).every(([id, name]) => repositoryNames.get(id) === name)) return;
    repositoryNames = names;
    listView();
  };
}
