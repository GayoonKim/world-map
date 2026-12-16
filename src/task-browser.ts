import type { MapSelection, MapTaskProgress } from "./mcp-contract.js";
import { showFloatingWindow } from "./source-window-browser.js";
import type { CompletedTask, PhasePreview, TaskItem, TaskList, TaskPreview,
  TaskReview, TaskReviewAlternative } from "./plan.js";

import type { IssueView, ReviewChatSelection, ReviewView } from "./pr-review.js";

export type ReviewSourceTarget = Pick<ReviewView, "repository" | "number" | "head" | "source"> & { issueId?: string };

const statusText = { review: "리뷰 필요", hold: "검증 보류" } as const;

const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const taskViewKey = ({ key, id }: Pick<TaskItem, "key" | "id">): string => JSON.stringify([key, id]);

function button(title: string, value: string, pressed: boolean, pick: () => void): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = "button";
  element.textContent = title;
  element.dataset.navigationKey = value;
  element.setAttribute("aria-pressed", String(pressed));
  element.addEventListener("click", pick);
  return element;
}

function replaceNavigation(container: HTMLElement, children: HTMLElement[]): void {
  const active = document.activeElement;
  const focus = active instanceof HTMLElement && container.contains(active) ? active.dataset.navigationKey : undefined;
  container.replaceChildren(...children);
  if (focus) Array.from(container.querySelectorAll<HTMLElement>("[data-navigation-key]"))
    .find(item => item.dataset.navigationKey === focus)?.focus();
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
  events: EventTarget, selectChat: (task?: TaskItem, reviewedPlan?: string, phaseId?: string) => void, graphFetch: (path: string, init?: RequestInit) => Promise<Response>,
  openRelatedCode: (task: TaskItem, review: ReviewSourceTarget, trigger: HTMLButtonElement) => Promise<void>,
) {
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
  const direction = get("task-review-details");
  const phaseDetails = get("task-phase-details");
  const alternativesPanel = get("task-review-alternatives");
  const alternativeTables = get("task-review-alternative-tables");
  let catalog: TaskList = { tasks: [], revision: 0 };
  let repositoryNames = new Map<string, string>();
  let selected: TaskItem | undefined;
  let selectedPhase: string | undefined;
  let viewingMcpMap = false;
  let phaseProgress = new Map<string, MapTaskProgress["status"]>();
  let listRequest = 0;
  let previewRequest = 0;
  const cache = new Map<string, { revision: number; preview: TaskPreview }>();
  const planTab = get<HTMLButtonElement>("task-plan-tab");
  const prTab = get<HTMLButtonElement>("task-pr-tab");
  const testsTab = get<HTMLButtonElement>("task-tests-tab");
  const tabs = [planTab, testsTab, prTab];
  let activeTab = planTab;
  let renderedPullReviews = "";
  let highlightedReview: string | undefined;
  let highlightedContext: ReviewChatSelection | undefined;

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
    contextChanged();
  }

  function setTabHidden(tab: HTMLButtonElement, hidden: boolean): void {
    tab.hidden = hidden;
    if (!hidden || activeTab !== tab) return;
    const panel = get(tab.getAttribute("aria-controls")!);
    const focused = document.activeElement === tab || panel.contains(document.activeElement);
    showTab(planTab);
    if (focused) planTab.focus();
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

  function showApproach(container: HTMLElement, approach: TaskReview["approach"]): void {
    const method = get("task-review-approach");
    if (method.parentElement !== container) container.firstElementChild!.after(method, get("task-review-rationale"));
    renderReviewText(get("task-review-technology"), approach.technology, true);
    renderReviewText(get("task-review-method"), approach.method);
    renderReviewText(get("task-review-reason"), approach.reason);
    const architecture = get("task-review-architecture");
    architecture.hidden = approach.architectureImpact === undefined;
    renderReviewText(architecture.querySelector("p")!, approach.architectureImpact ?? "");
    showReviewComparisons(approach);
  }

  function showPlan(): void {
    const task = selected;
    if (!task) return;
    const preview = cache.get(taskViewKey(task))?.preview;
    const phase = preview?.phases?.find(({ id }) => id === selectedPhase);
    const review = preview?.review;
    get("task-phase").hidden = selectedPhase === undefined;
    get("task-review").hidden = selectedPhase !== undefined || !review;
    get("task-phase-title").textContent = task.phases.find(({ id }) => id === selectedPhase)?.title ?? "";
    renderReviewText(get("task-phase-summary"), phase?.summary ?? "");
    get("task-phase-changes").hidden = !phase?.changes.length;
    get("task-phase-change-list").replaceChildren(...(phase?.changes ?? []).map(({ reason }) => {
      const item = document.createElement("li");
      renderReviewText(item, reason);
      return item;
    }));
    phaseDetails.hidden = !phase?.approach;
    if (phase?.approach) showApproach(phaseDetails, phase.approach);
    setTabHidden(testsTab, selectedPhase === undefined);
    showTests(phase);
    showPullReviews(task, preview?.pullReviews ?? [], preview?.pullReviewError);
    if (selectedPhase !== undefined || !review) return;
    const problem = review.problem ?? review.intent;
    get("task-review-problem").hidden = problem === undefined;
    renderReviewText(get("task-review-problem-text"), problem ?? "");
    const intent = get("task-review-intent");
    const intentText = review.problem === undefined ? undefined : review.intent;
    intent.hidden = intentText === undefined;
    renderReviewText(intent, intentText ?? "");
    renderReviewText(get("task-review-change"), review.change);
    showApproach(direction, review.approach);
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

  function showTests(phase: PhasePreview | undefined): void {
    const tests = phase?.tests ?? [];
    const title = get("task-tests-title");
    title.hidden = phase === undefined;
    title.textContent = phase?.title ?? "";
    get("task-tests-empty").hidden = !phase || Boolean(tests.length);
    get("task-tests").replaceChildren(...tests.map((test, index) => {
      const article = document.createElement("article");
      article.className = "task-test-card";
      const heading = document.createElement("h3");
      heading.id = `task-test-${index}`;
      renderReviewText(heading, test.name);
      article.setAttribute("aria-labelledby", heading.id);
      const fields: [string, string][] = [["확인 방법", test.steps], ["통과 기준", test.expected]];
      if (test.basis) fields.push(["운영 근거", test.basis]);
      article.append(heading, reviewFacts(fields));
      return article;
    }));
  }

  function reviewLink(label: string, url: string, showArrow = true): HTMLAnchorElement {
    const link = document.createElement("a");
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = label;
    if (showArrow) {
      const external = document.createElement("span");
      external.textContent = " ↗";
      external.setAttribute("aria-hidden", "true");
      link.append(external);
    }
    return link;
  }

  function reviewAction(control: HTMLElement, description: string, id: string): HTMLElement {
    const action = document.createElement("div");
    action.className = "task-pr-action";
    control.classList.add("task-pr-control");
    control.setAttribute("aria-describedby", id);
    const destination = document.createElement("small");
    destination.id = id;
    destination.textContent = description;
    action.append(control, destination);
    return action;
  }

  function showPullReviews(task: TaskItem, reviews: ReviewView[], error?: string): void {
    setTabHidden(prTab, selectedPhase !== undefined || !task.reviewStatus);
    const taskKey = taskViewKey(task);
    const rendered = JSON.stringify([taskKey, reviews, error]);
    if (rendered === renderedPullReviews) return;
    renderedPullReviews = rendered;
    const list = get("task-pr-reviews");
    if (error) {
      highlightedReview = highlightedContext = undefined;
      const message = codeMessage();
      message.textContent = `PR 검토 기록을 확인해 주세요. ${error}`;
      message.hidden = false;
      list.replaceChildren(message);
      return;
    }
    const reviewKeys = reviews.map(({ repository, number }) => JSON.stringify([taskKey, repository, number]));
    if (highlightedReview) {
      const highlighted = reviews[reviewKeys.indexOf(highlightedReview)];
      if (!highlighted || JSON.stringify(selectionFor(task, highlighted)) !== JSON.stringify(highlightedContext)) {
        highlightedReview = highlightedContext = undefined;
      }
    }
    replaceNavigation(list, reviews.map((review, index) => {
      const key = reviewKeys[index];
      const id = `task-pr-review-${index}`;
      const article = document.createElement("article");
      article.className = "task-tab-entry";
      article.setAttribute("aria-labelledby", `${id}-title`);
      const meta = document.createElement("div");
      meta.className = "task-pr-meta";
      const badge = document.createElement("span");
      badge.className = "task-pr-status";
      badge.dataset.status = review.status;
      badge.textContent = statusText[review.status];
      const label = `${review.repository.split("/").at(-1)} #${review.number}`;
      const filesUrl = `https://github.com/${review.repository}/pull/${review.number}/files`;
      const heading = document.createElement("h2");
      heading.id = `${id}-title`;
      heading.textContent = review.title ?? label;
      meta.append(badge);
      if (review.title) {
        const number = reviewLink(label, filesUrl, false);
        number.className = "task-pr-number";
        number.title = "GitHub PR 변경 파일, 새 탭";
        meta.append(number);
      }
      const highlight = document.createElement("button");
      highlight.type = "button";
      highlight.className = "task-pr-highlight visually-hidden";
      highlight.dataset.navigationKey = key;
      highlight.setAttribute("aria-label", `${label} 강조`);
      highlight.setAttribute("aria-pressed", String(highlightedReview === key));
      article.toggleAttribute("data-highlighted", highlightedReview === key);
      highlight.addEventListener("click", () => {
        const previous = list.querySelector("[data-highlighted]");
        previous?.removeAttribute("data-highlighted");
        previous?.querySelector(".task-pr-highlight")?.setAttribute("aria-pressed", "false");
        const active = highlightedReview !== key;
        highlightedReview = active ? key : undefined;
        highlightedContext = active ? selectionFor(task, review) : undefined;
        article.toggleAttribute("data-highlighted", active);
        highlight.setAttribute("aria-pressed", String(active));
        contextChanged();
      });
      article.addEventListener("click", event => {
        if (event.target instanceof Element && event.target.closest("a, button")) return;
        if (window.getSelection()?.isCollapsed === false) return;
        highlight.click();
      });
      const facts: [string, string][] = [];
      if (review.reason) facts.push(["문제", review.reason]);
      if (review.discussion) facts.push(["논의할 점", review.discussion]);
      if (review.nextAction) facts.push([review.status === "review" ? "논의할 점" : "다음 조치", review.nextAction]);
      if (review.owner) facts.push(["담당 역할", review.owner]);
      const actions = document.createElement("div");
      actions.className = "task-pr-actions";
      if (review.status === "review" || !review.log || !review.title) {
        actions.append(reviewAction(reviewLink("GitHub에서 리뷰", filesUrl), "PR 변경 파일, 새 탭", `${id}-files`));
      }
      if (review.log) {
        actions.append(reviewAction(reviewLink("검사 로그 보기", review.log), "GitHub Actions 실행 상세, 새 탭", `${id}-log`));
      }
      article.append(highlight, meta, heading);
      if (facts.length) article.append(reviewFacts(facts));
      if (review.issues?.length) {
        const issues = document.createElement("div");
        issues.className = "task-pr-issues";
        for (const [index, issue] of review.issues.entries()) issues.append(issueSection(task, issue, `${id}-issue-${index}`));
        article.append(issues);
      }
      const message = codeMessage();
      if (review.source) actions.append(codeAction(task, review, message, `${id}-source`));
      article.append(actions, message);
      return article;
    }));
  }

  function codeMessage(): HTMLParagraphElement {
    const message = document.createElement("p");
    message.className = "message task-error";
    message.setAttribute("role", "status");
    message.hidden = true;
    return message;
  }

  function codeAction(task: TaskItem, review: ReviewSourceTarget, message: HTMLParagraphElement, id: string): HTMLElement {
    const source = document.createElement("button");
    source.type = "button";
    source.textContent = "관련 코드 보기";
    source.addEventListener("click", async () => {
      message.hidden = true;
      source.disabled = true;
      try {
        await openRelatedCode(task, review, source);
      } catch (error) {
        message.textContent = review.issueId
          ? "지도에서 같은 커밋을 열 수 없습니다. 검토 커밋의 코드 링크를 이용해 주세요."
          : (error as Error).message;
        message.hidden = false;
      } finally {
        source.disabled = false;
      }
    });
    return reviewAction(source, "World Map 코드 지도와 원문", id);
  }

  function issueSection(task: TaskItem, issue: IssueView, id: string): HTMLElement {
    const status = {
      decision: undefined, verification: "검증 근거 필요", stale: "최신 기준 검증 필요",
      failed: "검증 조치 필요", confirmed: "검증 확인",
    }[issue.state];
    const section = document.createElement("section");
    section.className = "task-pr-issue";
    section.dataset.issueId = issue.id;
    const heading = document.createElement("h3");
    heading.textContent = issue.question;
    heading.id = `${id}-question`;
    section.setAttribute("aria-labelledby", heading.id);
    if (issue.decision) {
      const check = document.createElement("span");
      check.className = "task-pr-agreement";
      check.setAttribute("role", "img");
      check.setAttribute("aria-label", "합의됨");
      check.textContent = "✓";
      heading.prepend(check);
    }
    const facts = reviewFacts(status ? [["문제", issue.observation], ["검증", status]] : [["문제", issue.observation]]);
    const actions = document.createElement("div");
    actions.className = "task-pr-actions";
    const message = codeMessage();
    const evidence = [...issue.evidence.map(item => ({ item, verification: false })),
      ...(issue.verificationEvidence ?? []).map(item => ({ item, verification: true }))];
    for (const [index, { item, verification }] of evidence.entries()) {
      const key = `${id}-evidence-${index}`;
      if (item.kind === "source" && item.head) {
        const path = item.path.split("/").map(encodeURIComponent).join("/");
        const url = `https://github.com/${item.repository}/blob/${item.head}/${path}#L${item.line}`;
        if (!verification) {
          const target = { repository: item.repository, number: item.number, head: item.head, issueId: issue.id,
            source: { path: item.path, line: item.line } };
          actions.append(codeAction(task, target, message, `${key}-map`));
        }
        actions.append(reviewAction(reviewLink(verification ? "검증 커밋의 코드" : "검토 커밋의 코드", url),
          `${item.path}:${item.line}, 새 탭`, key));
      } else if (item.kind === "log") {
        actions.append(reviewAction(reviewLink(verification ? "기록된 검증 로그" : "검토 근거 로그", item.url),
          "GitHub Actions 실행 상세, 새 탭", key));
      } else if (item.kind === "artifact") {
        const path = document.createElement("small");
        path.textContent = `${verification ? "검증 결과" : "검토 근거"} 파일 ${item.path}`;
        actions.append(path);
      }
    }
    section.append(heading, facts, actions, message);
    return section;
  }

  function selectionFor(task: TaskItem, review: ReviewView): ReviewChatSelection | undefined {
    const issueHeads = review.issues?.map(({ id, head }) => ({ id, head }));
    if (!task.id || !issueHeads?.length) return;
    return { taskKey: task.key, taskId: task.id, repository: review.repository, number: review.number,
      head: issueHeads[0].head, issueIds: issueHeads.map(issue => issue.id), issueHeads };
  }

  function reviewContext(): ReviewChatSelection | undefined {
    if (!selected?.id || selected.error || selectedPhase !== undefined) return;
    return highlightedContext;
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
    const expanded = new Map(Array.from(navigation.querySelectorAll("details"), group =>
      [group.querySelector("summary")?.dataset.navigationKey, group.open]));
    const expandedTasks = new Set(Array.from(navigation.querySelectorAll<HTMLElement>("details.task-folder[open]"),
      group => group.dataset.taskKey));
    replaceNavigation(navigation, Array.from(groups, ([repository, tasks]) => {
      const entry = document.createElement("li");
      const folder = document.createElement("details");
      folder.dataset.repository = repository;
      const heading = document.createElement("summary");
      heading.dataset.navigationKey = JSON.stringify([repository]);
      folder.open = expanded.get(heading.dataset.navigationKey) ?? true;
      heading.textContent = repositoryNames.get(repository) ?? "저장소 미지정";
      const list = document.createElement("ul");
      for (const task of tasks) {
        const item = document.createElement("li");
        const taskFolder = document.createElement("details");
        taskFolder.className = "task-folder";
        const taskHeading = document.createElement("summary");
        const taskKey = taskViewKey(task);
        taskFolder.dataset.taskKey = taskKey;
        taskHeading.dataset.navigationKey = JSON.stringify([repository, taskKey]);
        taskHeading.title = task.title;
        const sameTask = selected !== undefined && taskViewKey(selected) === taskKey;
        taskFolder.open = (sameTask && selectedPhase !== undefined) ||
          (expanded.get(taskHeading.dataset.navigationKey) ?? expandedTasks.has(taskKey));
        if (sameTask && selectedPhase === undefined) taskHeading.setAttribute("aria-current", "true");
        taskHeading.addEventListener("click", event => {
          event.preventDefault();
          taskFolder.open = !taskFolder.open;
          selectConversation(task);
        });
        const name = document.createElement("span");
        name.textContent = task.title;
        taskHeading.append(name);
        if (task.finish || task.reviewStatus) {
          const status = document.createElement("span");
          status.className = "task-row-status";
          if (task.finish) {
            status.textContent = `${task.finish.merged}/${task.finish.required} 병합`;
            if (task.finish.error) {
              status.dataset.status = "hold";
              status.title = task.finish.error;
              status.textContent += ", 정리 보류";
            }
          } else if (task.reviewStatus) {
            status.dataset.status = task.reviewStatus;
            status.textContent = statusText[task.reviewStatus];
          }
          taskHeading.append(" ", status);
        }
        taskFolder.append(taskHeading);
        if (task.error) {
          const error = document.createElement("p");
          error.className = "message task-error";
          error.textContent = task.error;
          taskFolder.append(error);
        }
        const phases = document.createElement("ul");
        for (const phase of task.phases) {
          const phaseItem = document.createElement("li");
          const active = sameTask && selectedPhase === phase.id;
          const row = button(phase.title, JSON.stringify([repository, taskKey, phase.id]), active,
            () => selectConversation(task, phase.id));
          row.className = "sidebar-tree-item";
          row.title = phase.title;
          const label = document.createElement("span");
          label.className = "task-row-title";
          label.textContent = phase.title;
          row.replaceChildren(label);
          const progress = phaseProgress.get(JSON.stringify([task.key, phase.id]));
          if (progress) {
            const state = document.createElement("span");
            state.className = "task-row-status";
            state.textContent = progress === "completed" ? "완료" : "작업 공간 준비됨";
            row.append(state);
          }
          phaseItem.append(row);
          phases.append(phaseItem);
        }
        taskFolder.append(phases);
        item.append(taskFolder);
        list.append(item);
      }
      folder.append(heading, list);
      entry.append(folder);
      return entry;
    }));
  }

  function close(): void {
    viewingMcpMap = false;
    selected = undefined;
    selectedPhase = undefined;
    highlightedReview = highlightedContext = undefined;
    renderedPullReviews = "";
    selectChat();
    previewRequest++;
    taskMap.hidden = back.hidden = true;
    base.hidden = false;
    map.setAttribute("aria-labelledby", "map-heading");
    listView();
    showCompletion();
    contextChanged();
  }

  function selectConversation(task: TaskItem, phaseId?: string): void {
    viewingMcpMap = false;
    const changedTask = !selected || taskViewKey(selected) !== taskViewKey(task);
    showTab(planTab);
    open(task, phaseId);
    if (changedTask) events.dispatchEvent(new CustomEvent<TaskItem>("task-selected", { detail: task }));
    events.dispatchEvent(new Event("task-conversation-selected"));
  }

  function open(task: TaskItem, phaseId?: string): void {
    if (!selected || taskViewKey(selected) !== taskViewKey(task) || selectedPhase !== phaseId) {
      highlightedReview = highlightedContext = undefined;
      renderedPullReviews = "";
    }
    selected = task;
    selectedPhase = phaseId;
    contextChanged();
    const key = taskViewKey(task);
    const cached = cache.get(key);
    const current = !task.error && cached?.revision === catalog.revision;
    selectChat(task, current ? cached.preview.planVersion : undefined, phaseId);
    const number = ++previewRequest;
    completionWindow.cancelDrag();
    base.hidden = !viewingMcpMap;
    taskMap.hidden = viewingMcpMap;
    back.hidden = false;
    map.setAttribute("aria-labelledby", viewingMcpMap ? "map-heading" : "task-title");
    get("task-title").textContent = task.title;
    listView();
    showPlan();
    const showError = (message: string) => {
      notice.textContent = `${cache.has(key) ? "마지막 유효 미리보기를 표시합니다. " : ""}${message}`;
    };
    if (task.error) showError(task.error);
    else notice.textContent = "";
    spinner.hidden = Boolean(task.error) || cache.has(key);
    if (task.error || current) return;
    const revision = catalog.revision;
    const params = new URLSearchParams({ task: task.key, revision: String(revision) });
    void getJson<TaskPreview>(`/api/task?${params}`).then((result) => {
      if (number !== previewRequest) return;
      spinner.hidden = true;
      if (result.stale) { void refresh(); return; }
      if (result.review) {
        cache.set(key, { revision, preview: result });
        showPlan();
        selectChat(task, result.planVersion, phaseId);
      } else if (result.pullReviews !== undefined) {
        const old = cache.get(key)?.preview;
        cache.set(key, { revision: cached?.revision ?? -1, preview: {
          ...old, pullReviews: result.pullReviews, pullReviewError: result.pullReviewError,
        } });
        showPlan();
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
        const key = taskViewKey(selected);
        const phaseId = selectedPhase;
        const task = data.tasks.find(task => taskViewKey(task) === key);
        if (task) {
          const keptPhase = task.error || task.phases.some(({ id }) => id === phaseId) ? phaseId : undefined;
          open(task, keptPhase);
        } else close();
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
  events.addEventListener("open", () => void refresh());
  events.addEventListener("error", () => {
    listRequest++;
    previewRequest++;
    spinner.hidden = true;
  });
  events.addEventListener("tasks", () => void refresh());
  events.addEventListener("mcp-task-progress", event => {
    phaseProgress = new Map((event as CustomEvent<MapTaskProgress[]>).detail
      .map(({ taskKey, phaseId, status }) => [JSON.stringify([taskKey, phaseId]), status]));
    listView();
  });
  async function currentPreview(task: TaskItem): Promise<TaskPreview> {
    const selection = previewRequest;
    const params = new URLSearchParams({ task: task.key, revision: String(catalog.revision) });
    const preview = await getJson<TaskPreview>(`/api/task?${params}`);
    if (selection !== previewRequest || preview.stale) {
      throw new Error("선택 또는 계획이 바뀌었습니다. 현재 선택을 다시 확인해 주세요.");
    }
    return preview;
  }

  async function readSelectedTask() {
    const repositories = [...repositoryNames.keys()];
    const task = selected;
    if (!task || taskMap.hidden) return { repositories, selected: null };
    const phaseId = selectedPhase;
    const preview = await currentPreview(task);
    if (!preview.review) throw new Error(preview.error ?? "선택한 작업의 계획을 확인할 수 없습니다.");
    const identity = { key: task.key, id: task.id, title: task.title };
    if (phaseId === undefined) return { repositories, selected: {
      scope: "task", task: identity, review: preview.review, phases: task.phases, planVersion: preview.planVersion,
    } };
    const phase = preview.phases?.find(({ id }) => id === phaseId);
    if (!phase) throw new Error("선택한 하위 단계의 계획을 확인할 수 없습니다.");
    return { repositories, selected: { scope: "phase", task: identity, phaseId, phase } };
  }

  async function readSelectedPull() {
    const task = selected;
    const highlight = highlightedReview;
    if (!task?.id || !highlight || taskMap.hidden || activeTab !== prTab) return { selected: null };
    const preview = await currentPreview(task);
    if (highlight !== highlightedReview || activeTab !== prTab) {
      throw new Error("선택한 PR이 바뀌었습니다. 현재 선택을 다시 확인해 주세요.");
    }
    const review = preview.pullReviews?.find(({ repository, number }) => JSON.stringify([taskViewKey(task), repository, number]) === highlight);
    if (!review) throw new Error(preview.error ?? "선택한 PR의 최신 검토 기록을 확인해 주세요.");
    return { selected: { task: { key: task.key, id: task.id, title: task.title }, planVersion: preview.planVersion, review } };
  }

  function contextChanged() {
    queueMicrotask(() => events.dispatchEvent(new Event("mcp-selection")));
  }

  function mapSelection(): MapSelection {
    if (!selected?.id) return null;
    const pr = activeTab === prTab && highlightedContext ?
      { repository: highlightedContext.repository, number: highlightedContext.number } : undefined;
    return { taskId: selected.id, phaseId: selectedPhase, pr };
  }

  async function restoreMapSelection(selection: MapSelection) {
    if (!selection) return;
    const before = previewRequest;
    if (!catalog.tasks.some(item => item.id === selection.taskId)) await refresh();
    if (before !== previewRequest) return;
    const task = catalog.tasks.find(item => item.id === selection.taskId);
    if (task) {
      selectConversation(task, task.phases.some(phase => phase.id === selection.phaseId) ? selection.phaseId : undefined);
      if (selection.pr && !selectedPhase) {
        const preview = await currentPreview(task).catch(() => undefined);
        const pr = selection.pr;
        const matching = preview?.pullReviews?.find(pull => pull.repository === pr.repository && pull.number === pr.number);
        if (matching && selected === task && !prTab.hidden) {
          highlightedReview = JSON.stringify([taskViewKey(task), matching.repository, matching.number]);
          highlightedContext = selectionFor(task, matching);
          renderedPullReviews = "";
          showPlan();
          showTab(prTab);
        }
      }
    }
  }

  function showMcpMap() {
    viewingMcpMap = true;
    base.hidden = false;
    taskMap.hidden = true;
    map.setAttribute("aria-labelledby", "map-heading");
  }

  const updateTaskRepositories = (names: Map<string, string>) => {
    if (names.size === repositoryNames.size && Array.from(names).every(([id, name]) => repositoryNames.get(id) === name)) return;
    repositoryNames = names;
    listView();
  };
  return { updateTaskRepositories, reviewContext, readSelectedTask, readSelectedPull, mapSelection, restoreMapSelection, showMcpMap };
}
