import type { CodeNode, Graph, GroupView, PublishedSource, RepositorySearch, RepositoryState } from "./graph.js";
import { fileTree } from "./file-tree-browser.js";
import { parseFlowResult, type FlowDelivery } from "./flow-input.js";
import { focusFlowOverview, resolveFlowGraph, type ResolvedFlowGraph } from "./flow-graph.js";
import { renderSourceCode, showSourceWindow } from "./source-window-browser.js";
import { showTaskPreviews, type ReviewSourceTarget } from "./task-browser.js";
import { connectTaskTools } from "./task-mcp-browser.js";
import { connectMcpView } from "./mcp-browser.js";
import type { TaskItem } from "./plan.js";
import { showWorldMap, type MapCallEvidence } from "./world-map-browser.js";

const get = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

function showSidebar(): void {
  const workspace = get("workspace");
  const task = get("task-map");
  const sidebar = get("sidebar");
  const divider = get("sidebar-divider");
  const toggle = get<HTMLButtonElement>("sidebar-toggle");
  const wide = matchMedia("(min-width: 901px)");
  const minimum = 190;
  const snapWidth = 24;
  let visible = true;
  let overlay = false;
  let width: number | undefined;
  let overlayWidth = 420;
  let preview: number | undefined;
  let current = 0;
  let maximum = 0;
  const isExpanded = () => wide.matches ? visible : overlay;

  function draw(): void {
    const expanded = isExpanded();
    workspace.toggleAttribute("data-task-view", !task.hidden);
    maximum = wide.matches ? Math.max(minimum, workspace.clientWidth - 327) : Math.min(420, workspace.clientWidth - 12);
    const desired = preview ?? (wide.matches ? width ?? (task.hidden ? 244 : 202) : overlayWidth);
    const min = preview === undefined && wide.matches ? minimum : 0;
    current = expanded ? Math.max(min, Math.min(desired, maximum)) : 0;
    sidebar.hidden = divider.hidden = !expanded;
    sidebar.toggleAttribute("data-narrowing", expanded && current < minimum);
    toggle.setAttribute("aria-expanded", String(expanded));
    divider.setAttribute("aria-valuemax", String(maximum));
    divider.setAttribute("aria-valuenow", String(current));
    workspace.style.setProperty("--sidebar-width", `${current}px`);
    workspace.style.setProperty("--sidebar-divider", expanded && wide.matches ? "7px" : "0px");
  }

  function setExpanded(expanded: boolean): void {
    if (wide.matches) visible = expanded;
    else overlay = expanded;
    draw();
    if (!expanded) toggle.focus({ preventScroll: true });
  }

  function resize(desired: number, max: number): void {
    const chosen = Math.round(Math.min(max, Math.max(minimum, desired)));
    if (wide.matches) width = chosen;
    else overlayWidth = chosen;
    draw();
  }

  toggle.addEventListener("click", () => setExpanded(!isExpanded()));
  let drag: { id: number; x: number; width: number; max: number } | undefined;
  divider.addEventListener("pointerdown", event => {
    if (event.button !== 0 || drag) return;
    drag = { id: event.pointerId, x: event.clientX, width: current, max: maximum };
    divider.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  divider.addEventListener("pointermove", event => {
    if (drag?.id !== event.pointerId) return;
    preview = Math.max(0, Math.round(Math.min(drag.max, drag.width + event.clientX - drag.x)));
    draw();
  });
  divider.addEventListener("pointerup", event => {
    if (drag?.id !== event.pointerId) return;
    const { x, width, max } = drag;
    const finalWidth = width + event.clientX - x;
    drag = undefined;
    preview = undefined;
    if (finalWidth <= snapWidth) setExpanded(false);
    else if (event.clientX !== x) resize(finalWidth, max);
    else draw();
  });
  divider.addEventListener("lostpointercapture", event => {
    if (drag?.id !== event.pointerId) return;
    drag = undefined;
    preview = undefined;
    draw();
  });
  divider.addEventListener("keydown", event => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home") return;
    event.preventDefault();
    const step = event.key === "ArrowRight" ? 20 : -20;
    if (event.key === "Home" || (step < 0 && current <= minimum)) setExpanded(false);
    else resize(current + step, maximum);
  });
  new ResizeObserver(draw).observe(workspace);
  new MutationObserver(draw).observe(task, { attributes: true, attributeFilter: ["hidden"] });
  draw();
}

function showSidebarTabs(): void {
  const tabs = [get<HTMLButtonElement>("files-tab"), get<HTMLButtonElement>("tasks-tab")];
  function select(target: HTMLButtonElement): void {
    for (const tab of tabs) {
      const active = tab === target;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
      get(tab.getAttribute("aria-controls")!).hidden = !active;
    }
  }
  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => select(tab));
    tab.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const next = tabs[event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : 1 - index];
      select(next);
      next.focus();
    });
  });
}

const retry = get<HTMLButtonElement>("retry");
const retryingRepositories = new Set<string>();
const notice = get("notice");
const connectionNotice = get("map-connection");
const graphSection = get("world-map");
const projectId = get("workspace").dataset.project!;
let graphConnected = false;
let refreshNumber = 0;
let view: GroupView = { repositories: [], connections: [] };
let renderedFiles = "";
let activeFlow: {
  baseDelivery: FlowDelivery;
  followUpDelivery?: FlowDelivery;
  graph: ResolvedFlowGraph;
  publications: string;
} | undefined;

const clearMap = get<HTMLButtonElement>("clear-map-focus");
const searchForm = get<HTMLFormElement>("map-search");
const searchInput = get<HTMLInputElement>("map-search-query");
const searchSpinner = get("map-search-spinner");
const searchMessage = get("map-search-message");
const searchResults = get("map-search-results");
const nodeSource = get("node-source");
const sourceWindow = showSourceWindow(nodeSource);
const sourceBody = get("node-source-body");
const sourceSpinner = get("node-source-spinner");
const sourceMessage = get("node-source-message");
const sourceNavigation = get("node-source-navigation");
const closeSourceButton = get<HTMLButtonElement>("close-node-source");
let searchRepository: string | undefined;
let searchQuery = "";
let searchPublication: string | undefined;
let searchNumber = 0;
let sourceNumber = 0;
type SourceLocation = { head: string; line: number };
type SourceSelection = {
  repository: string; node: string; context: CodeNode; trigger?: HTMLButtonElement; requestedPublication?: string;
  review?: SourceLocation; evidence?: MapCallEvidence;
};
let sourceSelection: SourceSelection | undefined;
const worldMap = showWorldMap((selection, trigger, restored) => {
  const focused = get("world-map").dataset.hasMapFocus === "true";
  clearMap.hidden = !selection && !focused && !activeFlow;
  clearMap.textContent = focused || activeFlow ? "전체 지도 보기" : "선택 해제";
  if (selection && (trigger || restored && selection.restoreSource)) {
    openNodeSource(selection.repository, selection.evidence?.node ?? selection.node, trigger, undefined,
      selection.evidence, selection.node);
  }
  else if (sourceSelection && (!selection || sourceSelection.repository !== selection.repository ||
      sourceSelection.context.id !== selection.node.id || sourceSelection.evidence !== selection.evidence)) {
    closeNodeSource(nodeSource.contains(document.activeElement));
  }
});

async function graphFetch(path: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  headers.set("X-World-Map-Project", projectId);
  const response = await fetch(path, { ...init, headers, redirect: "error" });
  if (response.headers.get("X-World-Map-Project") !== projectId) {
    throw new Error("기존 탭과 같은 프로젝트에서 World Map을 실행해 주세요.");
  }
  return response;
}

async function request<T>(path: string, body?: object): Promise<T> {
  const response = await graphFetch(path, body === undefined ? undefined : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "World Map의 응답을 확인할 수 없습니다.");
  return data as T;
}

function repositoryNames(): Map<string, string> {
  const names = new Map<string, string>();
  for (const { repository } of view.repositories) {
    names.set(repository.id, repository.path.split(/[/\\]/).filter(Boolean).at(-1) ?? repository.path);
  }
  const nameCounts = new Map<string, number>();
  for (const name of names.values()) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  for (const { repository } of view.repositories) {
    if (nameCounts.get(names.get(repository.id)!)! > 1) names.set(repository.id, repository.path);
  }
  return names;
}

function repositoryPublication(id: string | undefined): string | undefined {
  return view.repositories.find(({ repository }) => repository.id === id)?.publication;
}

function clearNodeSourceText(): void {
  sourceBody.hidden = true;
  get("node-source-lines").textContent = "";
  get("node-source-code").textContent = "";
}

function closeNodeSource(restoreFocus: boolean): void {
  const previous = sourceSelection;
  if (!previous) return;
  sourceNumber++;
  sourceSelection = undefined;
  sourceWindow.cancelDrag();
  nodeSource.hidden = sourceSpinner.hidden = true;
  sourceMessage.textContent = "";
  sourceNavigation.replaceChildren();
  clearNodeSourceText();
  if (restoreFocus) {
    if (previous.trigger?.isConnected) previous.trigger.focus({ preventScroll: true });
    else worldMap.focusNode(previous.repository, previous.context.id);
  }
}

function openNodeSource(repository: string, node: CodeNode, trigger?: HTMLButtonElement, review?: SourceLocation,
  evidence?: MapCallEvidence, context = node): void {
  const target: SourceSelection = { repository, node: node.id, context, trigger, review, evidence };
  const { label, path, line } = node;
  sourceNumber++;
  sourceSelection = target;
  sourceWindow.attach(get("map-viewport"));
  nodeSource.hidden = false;
  sourceWindow.fit();
  const title = get("node-source-name");
  title.title = title.textContent = label;
  const location = get("node-source-location");
  location.title = location.textContent = `${repositoryNames().get(target.repository) ?? target.repository} / ${path}:${line}`;
  sourceMessage.textContent = "";
  sourceNavigation.replaceChildren();
  clearNodeSourceText();
  void refreshNodeSource();
  queueMicrotask(() => {
    if (sourceSelection === target) closeSourceButton.focus({ preventScroll: true });
  });
}

function renderSourceNavigation(target: SourceSelection, source: PublishedSource, graph: Graph): void {
  if (activeFlow || target.review) return;
  const { context, repository } = target;
  const currentPublication = () => repositoryPublication(repository) === source.publication;
  const functions = graph.nodes.filter(node => node.kind === "function" && node.path === context.path)
    .sort((a, b) => a.label.localeCompare(b.label) || a.line - b.line);
  function list(summary: string): HTMLDetailsElement {
    const details = document.createElement("details");
    const title = document.createElement("summary");
    title.textContent = summary;
    details.append(title);
    sourceNavigation.append(details);
    return details;
  }
  function action(label: string, click: (button: HTMLButtonElement) => void): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.addEventListener("click", () => {
      if (sourceSelection === target && currentPublication()) click(button);
    });
    return button;
  }
  if (functions.length) {
    const items = document.createElement("ul");
    for (const fn of functions) {
      const row = document.createElement("li");
      const button = action(`${fn.label} / ${fn.line}행`, trigger => { worldMap.reveal(repository, fn.id, trigger); });
      if (context.id === fn.id) button.setAttribute("aria-current", "true");
      row.append(button);
      items.append(row);
    }
    list(`함수 ${functions.length}개`).append(items);
  }
  if (context.kind !== "function") return;

  const known = new Map(graph.nodes.map(node => [node.id, node]));
  const files = new Map(graph.nodes.filter(node => node.kind === "file").map(node => [node.path, node]));
  const related = graph.relations.filter(relation => relation.kind !== "contains" &&
    (relation.from === context.id || relation.to === context.id));
  const unresolved = (source.unresolvedSites ?? []).filter(site => site.caller === context.id).sort((a, b) => a.line - b.line);
  if (!related.length && !unresolved.length) return;
  const details = list("호출 관계");
  const groups = document.createElement("div");
  details.open = true;
  details.append(groups);
  function appendGroup(title: string, items: HTMLLIElement[]): void {
    if (!items.length) return;
    const heading = document.createElement("h3");
    heading.textContent = title;
    const rows = document.createElement("ul");
    rows.append(...items);
    groups.append(heading, rows);
  }
  function callRow(label: string, path: string, line: number, caller: CodeNode, other?: CodeNode): HTMLLIElement {
    const row = document.createElement("li");
    const evidence = action(`${path.split("/").at(-1)}:${line}`, trigger => {
      worldMap.showCallEvidence(repository, context.id, { node: caller, publication: source.publication, line }, trigger);
    });
    evidence.setAttribute("aria-label", `${label} 호출 근거 ${line}행`);
    evidence.title = `${path}:${line}`;
    if (target.evidence?.line === line && target.evidence.node.id === caller.id) evidence.setAttribute("aria-current", "true");
    if (other) {
      const link = action(label, trigger => { worldMap.reveal(repository, other.id, trigger); });
      link.title = `${other.path}:${other.line}`;
      row.append(link);
    } else {
      const name = document.createElement("span");
      name.textContent = label;
      row.append(name);
    }
    row.append(evidence);
    return row;
  }
  for (const direction of ["from", "to"] as const) {
    const rows = related.filter(relation => relation[direction] === context.id).flatMap(relation => {
      const from = known.get(relation.from);
      const other = direction === "from" ? known.get(relation.to) : from;
      const caller = from?.path === relation.path ? from : files.get(relation.path);
      const label = other && (relation.kind === "callback" ? `콜백 ${other.label}` : other.label);
      return caller && other && label ? [callRow(label, relation.path, relation.line, caller, other)] : [];
    });
    appendGroup(direction === "from" ? "나가는 호출" : "들어오는 호출", rows);
  }
  appendGroup("대상 미확정", unresolved.map(site => callRow(site.label, site.path, site.line, context)));
}

async function refreshNodeSource(): Promise<void> {
  const target = sourceSelection;
  if (!target) return;
  const entry = view.repositories.find(({ repository }) => repository.id === target.repository);
  const publication = entry?.publication;
  const path = entry?.graph?.nodes.find(node => node.id === target.node)?.path;
  if (!entry?.graph || !path || !publication || (target.evidence && target.evidence.publication !== publication)) {
    closeNodeSource(nodeSource.contains(document.activeElement));
    return;
  }
  if (target.requestedPublication === publication) return;
  target.requestedPublication = publication;
  const number = ++sourceNumber;
  if (sourceNavigation.contains(document.activeElement)) closeSourceButton.focus({ preventScroll: true });
  sourceNavigation.replaceChildren();
  sourceSpinner.hidden = false;
  sourceMessage.textContent = "";
  try {
    const params = new URLSearchParams({ repository: target.repository, node: target.node, publication });
    if (target.review) params.set("commit", target.review.head);
    const source = await request<PublishedSource>(`/api/node-source?${params}`);
    if (number !== sourceNumber) return;
    if (source.publication !== publication || source.node !== target.node || source.path !== path) {
      throw new Error("그래프와 코드의 기준이 다릅니다. 노드를 다시 선택해 주세요.");
    }
    const lines = source.text.match(/\n/g)?.length ?? 0;
    const count = lines + Number(!source.text.endsWith("\n"));
    const last = source.line + Math.max(0, count - 1);
    const position = last === source.line ? String(source.line) : `${source.line}~${last}`;
    const location = get("node-source-location");
    location.title = location.textContent = `${repositoryNames().get(target.repository) ?? target.repository} / ${source.path}:${position}`;
    const lineNumbers = get("node-source-lines");
    lineNumbers.textContent = Array.from({ length: count }, (_, index) => source.line + index).join("\n");
    let highlight: HTMLElement | undefined;
    const reviewLine = target.review?.line ?? target.evidence?.line;
    if (target.evidence && (target.evidence.line < source.line || target.evidence.line > last)) {
      throw new Error("원문에서 호출 근거 줄을 찾을 수 없습니다. 지도에서 호출을 다시 선택해 주세요.");
    }
    if (reviewLine !== undefined && reviewLine >= source.line && reviewLine <= last) {
      highlight = document.createElement("mark");
      highlight.className = "node-source-review-line";
      highlight.textContent = String(reviewLine);
      const numbers = lineNumbers.textContent.split("\n");
      const offset = reviewLine - source.line;
      lineNumbers.replaceChildren(numbers.slice(0, offset).map(number => number + "\n").join(""),
        highlight, numbers.slice(offset + 1).map(number => "\n" + number).join(""));
    }
    renderSourceCode(get("node-source-code"), source.path, source.text);
    sourceBody.hidden = !source.text;
    sourceSpinner.hidden = true;
    renderSourceNavigation(target, source, entry.graph);
    sourceBody.scrollTo({ top: 0, left: 0, behavior: "instant" });
    highlight?.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    if (!source.text) sourceMessage.textContent = "빈 파일입니다.";
  } catch (error) {
    if (number !== sourceNumber) return;
    clearNodeSourceText();
    sourceNavigation.replaceChildren();
    sourceMessage.textContent = (error as Error).message || "코드를 열 수 없습니다. 지도에서 노드를 다시 선택해 주세요.";
  } finally {
    if (number === sourceNumber) sourceSpinner.hidden = true;
  }
}

closeSourceButton.addEventListener("click", () => closeNodeSource(true));
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && sourceSelection &&
      !get("base-map").hidden) {
    event.preventDefault();
    closeNodeSource(true);
  }
});

function revealMapNode(repository: string, node: string): boolean {
  if (get("base-map").hidden) get<HTMLButtonElement>("show-base-map").click();
  if (activeFlow && !(activeFlow.graph.presentation ?? activeFlow.graph).nodes.some(item =>
    item.repository === repository && item.node.id === node)) {
    leaveFlow();
  }
  return worldMap.reveal(repository, node);
}

async function openRelatedCode(task: TaskItem, review: ReviewSourceTarget, trigger: HTMLButtonElement): Promise<void> {
  const params = new URLSearchParams({ task: task.key, id: task.id ?? "", pullRepository: review.repository,
    pull: String(review.number), head: review.head ?? "" });
  if (review.issueId && review.source) {
    params.set("issue", review.issueId);
    params.set("path", review.source.path);
    params.set("line", String(review.source.line));
  }
  const destination = await request<SourceLocation & { repository: string; node: string; publication: string }>(
    `/api/task-pr-source?${params}`);
  if (!trigger.isConnected) return;
  const entry = view.repositories.find(({ repository }) => repository.id === destination.repository);
  const file = entry?.publication === destination.publication ?
    entry.graph?.nodes.find(node => node.id === destination.node) : undefined;
  if (!file || !revealMapNode(destination.repository, file.id)) {
    throw new Error("지도의 공개본이 바뀌었습니다. 다시 시도하거나 GitHub에서 변경 파일을 확인해 주세요.");
  }
  openNodeSource(destination.repository, file, trigger, destination);
}

function resetSearch(): void {
  searchQuery = "";
  searchPublication = undefined;
  searchNumber++;
  searchSpinner.hidden = searchMessage.hidden = searchResults.hidden = true;
  searchResults.replaceChildren();
}

function setSearchRepository(repository?: string): void {
  if (searchRepository === repository) return;
  searchRepository = repository;
  resetSearch();
  updateSearchScope(repositoryNames());
}

function updateSearchScope(names: Map<string, string>): void {
  searchForm.hidden = !names.size;
  const label = searchRepository ? names.get(searchRepository) : undefined;
  get("map-search-scope").textContent = label ?? "파일 탐색기에서 저장소를 선택해 주세요.";
  searchInput.disabled = get<HTMLButtonElement>("map-search-submit").disabled = !label;
  for (const heading of get("directory-list").querySelectorAll<HTMLElement>("[data-search-repository]")) {
    heading.setAttribute("aria-current", String(heading.dataset.searchRepository === searchRepository));
  }
}

async function searchMap(repository: string, query: string): Promise<void> {
  const number = ++searchNumber;
  searchQuery = query;
  searchPublication = repositoryPublication(repository);
  searchSpinner.hidden = false;
  searchMessage.hidden = true;
  try {
    const result = await request<RepositorySearch>(`/api/search?${new URLSearchParams({ repository, q: query })}`);
    if (number !== searchNumber) return;
    if (result.publication !== repositoryPublication(repository)) {
      searchResults.hidden = true;
      searchMessage.hidden = false;
      searchMessage.textContent = "지도와 검색 결과의 버전이 다릅니다. 최신 결과에서 다시 검색해 주세요.";
      void refresh();
      return;
    }
    searchResults.replaceChildren(...result.matches.map(node => {
      const row = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = node.label;
      const location = document.createElement("small");
      location.textContent = `${node.path}:${node.line}`;
      button.append(location);
      button.addEventListener("click", () => {
        if (number !== searchNumber || !result.publication || result.publication !== repositoryPublication(repository)) return;
        if (revealMapNode(repository, node.id)) openNodeSource(repository, node, button);
      });
      row.append(button);
      return row;
    }));
    searchResults.hidden = !result.matches.length;
    searchMessage.hidden = Boolean(result.matches.length);
    searchMessage.textContent = result.publication ? "이 저장소에서 일치하는 항목을 찾지 못했습니다." :
      "지도에 게시된 코드가 아직 없습니다. 분석 후 검색해 주세요.";
  } catch (error) {
    if (number !== searchNumber) return;
    searchMessage.hidden = false;
    searchMessage.textContent = (error as Error).message || "검색에 실패했습니다. 검색어와 저장소를 확인해 주세요.";
  } finally {
    if (number === searchNumber) searchSpinner.hidden = true;
  }
}

searchInput.addEventListener("input", () => {
  if (!searchInput.value.trim()) resetSearch();
});

searchForm.addEventListener("submit", event => {
  event.preventDefault();
  const query = searchInput.value.trim();
  if (!searchRepository || !query) return;
  if (query !== searchQuery) searchResults.hidden = true;
  void searchMap(searchRepository, query);
});

function showAnalysis(repository: RepositoryState | null, hasGraph: boolean): void {
  const status = repository?.status;
  const watch = repository?.watch;
  const failure = repository?.error ?? "분석에 실패했습니다. 경로를 확인해 주세요.";
  let message = "";
  if (!repository) message = "CLI에서 저장소를 추가하면 코드 관계가 표시됩니다.";
  else if (!hasGraph && status === "failed") message = failure;
  else if (watch?.status === "failed" && hasGraph) {
    message = "파일을 저장해도 지도에 자동으로 반영되지 않습니다.";
  } else if (watch?.status === "interrupted" && hasGraph) {
    message = "자동 갱신이 잠시 중단됐습니다.";
  } else if (watch?.status === "recovering" && hasGraph) {
    message = status === "failed"
      ? `최근에 저장한 코드를 지도에 반영하지 못했습니다. 마지막으로 만든 지도를 표시합니다. ${failure}`
      : "저장한 코드를 지도에 다시 반영하고 있습니다.";
  } else if (status === "failed") {
    message = hasGraph ? `저장한 변경이 그래프에 반영되지 않았습니다. ${failure}` : failure;
  } else if (repository.remoteError) message = repository.remoteError;
  else if (status === "analyzing" && !hasGraph) message = "분석 중";
  get("notice-text").textContent = message;
  get("flight").hidden = hasGraph || status !== "analyzing";
  retry.hidden = !(hasGraph && watch?.status === "failed") &&
    (status !== "failed" || (hasGraph && watch?.status === "interrupted"));
  retry.disabled = repository !== null && retryingRepositories.has(repository.id);
  graphSection.setAttribute("aria-busy", String(hasGraph && status === "analyzing"));
  notice.classList.toggle("map-notice--compact", hasGraph);
  notice.hidden = message === "";
}

function renderFileTree(graph: Graph, addFolder: (name: string, path: string) => HTMLDetailsElement,
  openFile: (file: CodeNode, trigger: HTMLButtonElement) => void): DocumentFragment {
  const root = fileTree(graph).get("")!;
  function render(folder: typeof root): DocumentFragment {
    const entries = document.createDocumentFragment();
    for (const child of folder.folders.values()) {
      const entry = document.createElement("li");
      const details = addFolder(child.name, child.path);
      const children = document.createElement("ul");
      children.append(render(child));
      details.append(children);
      entry.append(details);
      entries.append(entry);
    }
    for (const file of folder.files) {
      const entry = document.createElement("li");
      const label = document.createElement("button");
      label.type = "button";
      label.className = "sidebar-tree-item";
      label.textContent = file.path.split("/").at(-1)!;
      label.title = file.path;
      label.setAttribute("aria-haspopup", "dialog");
      label.addEventListener("click", () => openFile(file, label));
      entry.append(label);
      entries.append(entry);
    }
    return entries;
  }

  return render(root);
}

function drawExplorers(names: Map<string, string>): void {
  const list = get("directory-list");
  const repos = view.repositories.map(({ repository, graph }) => ({ repository, graph,
    paths: graph?.nodes.filter(node => node.kind === "file").map(node => node.path) ?? [] }));
  const fingerprint = JSON.stringify(repos.map(({ repository, paths }) => [repository.id, names.get(repository.id), paths]));
  if (fingerprint === renderedFiles) return;
  const previous = new Map(Array.from(list.querySelectorAll<HTMLDetailsElement>("details"), folder => [folder.dataset.path, folder.open]));
  const focused = list.contains(document.activeElement)
    ? document.activeElement?.closest<HTMLDetailsElement>("details")?.dataset.path : undefined;
  renderedFiles = fingerprint;
  list.replaceChildren(...repos.map(({ repository, graph, paths }) => {
    const addFolder = (name: string, path: string) => {
      const folder = document.createElement("details");
      folder.dataset.path = JSON.stringify([repository.id, path]);
      folder.open = previous.get(folder.dataset.path) ?? false;
      const heading = document.createElement("summary");
      heading.textContent = name;
      heading.title = path || repository.path;
      folder.append(heading);
      return folder;
    };
    const item = document.createElement("li");
    const folder = addFolder(names.get(repository.id)!, "");
    const heading = folder.querySelector("summary")!;
    heading.dataset.searchRepository = repository.id;
    heading.addEventListener("click", () => {
      setSearchRepository(repository.id);
      if (get("base-map").hidden) get<HTMLButtonElement>("show-base-map").click();
    });
    if (graph && paths.length) {
      const files = document.createElement("ul");
      files.append(renderFileTree(graph, addFolder, (file, trigger) => {
        if (revealMapNode(repository.id, file.id)) openNodeSource(repository.id, file, trigger);
      }));
      folder.append(files);
    }
    item.append(folder);
    return item;
  }));
  if (focused) Array.from(list.querySelectorAll<HTMLDetailsElement>("details"))
    .find(folder => folder.dataset.path === focused)?.querySelector("summary")?.focus({ preventScroll: true });
}

function currentRepository(): GroupView["repositories"][number] | undefined {
  return view.repositories.find(({ repository }) => repository.status === "failed" || repository.watch || repository.remoteError) ??
    view.repositories.find(({ graph }) => graph) ?? view.repositories[0];
}

function flowPublications(): string {
  return JSON.stringify(view.repositories.map(({ repository, publication }) => [repository.id, publication]));
}

function leaveFlow(): void {
  activeFlow = undefined;
  events.dispatchEvent(new Event("map-flow-dismissed"));
  closeNodeSource(false);
  worldMap.update(view, repositoryNames());
}

function showView(): void {
  const selected = currentRepository();
  const names = repositoryNames();
  if (activeFlow) {
    const publications = flowPublications();
    if (publications !== activeFlow.publications) {
      const base = resolveFlowGraph(view, activeFlow.baseDelivery);
      const graph = activeFlow.followUpDelivery
        ? focusFlowOverview(base, resolveFlowGraph(view, activeFlow.followUpDelivery)) ?? base
        : base;
      if (graph.nodes.length) activeFlow = { ...activeFlow, graph, publications };
      else {
        activeFlow = undefined;
        closeNodeSource(false);
      }
    }
  }
  worldMap.update(view, names, activeFlow?.graph);
  drawExplorers(names);
  if (searchRepository && !names.has(searchRepository)) setSearchRepository();
  updateSearchScope(names);
  if (searchRepository && searchQuery && searchPublication !== repositoryPublication(searchRepository)) {
    void searchMap(searchRepository, searchQuery);
  }
  void refreshNodeSource();
  updateTaskRepositories(names);
  showAnalysis(selected?.repository ?? null, Boolean(selected?.graph));
}

async function refresh(): Promise<void> {
  const number = ++refreshNumber;
  try {
    const data = await request<GroupView>("/api/group");
    if (number !== refreshNumber) return;
    const previous = new Map(view.repositories.map(entry => [entry.repository.id, entry]));
    view = {
      ...data,
      repositories: data.repositories.map(entry => {
        const old = previous.get(entry.repository.id);
        if (old?.graph && (!entry.graph || entry.publication === old.publication)) {
          return { ...entry, graph: old.graph, publication: old.publication };
        }
        return entry;
      }),
    };
    connectionNotice.hidden = true;
    showView();
  } catch {
    if (number !== refreshNumber) return;
    connectionNotice.hidden = false;
  }
}

clearMap.addEventListener("click", () => {
  if (activeFlow) {
    leaveFlow();
    get("map-stage").focus({ preventScroll: true });
  } else worldMap.clear();
});

retry.addEventListener("click", async () => {
  const id = currentRepository()?.repository.id;
  if (!graphConnected || !id || retryingRepositories.has(id)) return;
  retryingRepositories.add(id);
  retry.disabled = true;
  try {
    await request(`/api/retry?repository=${encodeURIComponent(id)}`, {});
    await refresh();
  } catch (error) {
    if (currentRepository()?.repository.id === id) get("notice-text").textContent = (error as Error).message;
  } finally {
    retryingRepositories.delete(id);
    if (currentRepository()?.repository.id === id) retry.disabled = false;
  }
});

function connectGraph(events: EventTarget): void {
  let source: EventSource | undefined;
  let timer: number | undefined;
  let previousRun: string | undefined;

  function connect(): void {
    const stream = new EventSource("/api/events");
    source = stream;
    let verified = false;
    function disconnect(): void {
      if (source !== stream) return;
      stream.close();
      source = undefined;
      clearTimeout(timer);
      events.dispatchEvent(new Event("error"));
      timer = window.setTimeout(connect, 2_000);
    }
    timer = window.setTimeout(disconnect, 5_000);
    stream.addEventListener("error", disconnect);
    stream.addEventListener("worldmap", (event: MessageEvent<string>) => {
      if (source !== stream || verified) return;
      const [project, run] = event.data.split(":");
      if (project !== projectId || !run) { disconnect(); return; }
      clearTimeout(timer);
      verified = true;
      const reconnected = previousRun !== undefined;
      const restarted = reconnected && previousRun !== run;
      previousRun = run;
      events.dispatchEvent(new CustomEvent("open", { detail: { restarted, reconnected } }));
    });
    for (const name of ["repository", "tasks", "remote-completion", "mcp-view"]) {
      stream.addEventListener(name, (event: MessageEvent<string>) => {
        if (source === stream && verified) events.dispatchEvent(new MessageEvent(name, { data: event.data }));
      });
    }
    stream.addEventListener("task-completed", (event: MessageEvent<string>) => {
      if (source !== stream || !verified) return;
      try { events.dispatchEvent(new CustomEvent("task-completed", { detail: JSON.parse(event.data) })); }
      catch { /* Wait for the next valid completion event. */ }
    });
  }
  window.addEventListener("pagehide", (event) => {
    if (event.persisted) return;
    source?.close();
    source = undefined;
    clearTimeout(timer);
  });
  connect();
}

const events = new EventTarget();
showSidebar();
showSidebarTabs();
const currentPublications = () => Object.fromEntries(view.repositories.flatMap(({ repository, publication }) =>
  publication ? [[repository.id, publication]] : []));
const { updateTaskRepositories, readSelectedTask, readSelectedPull, mapSelection, restoreMapSelection, showMcpMap } =
  showTaskPreviews(events, graphFetch, openRelatedCode);
function renderFlow(delivery: FlowDelivery, openMap = false, resolved = resolveFlowGraph(view, delivery)): ResolvedFlowGraph {
  const publications = flowPublications();
  const previous = activeFlow?.graph;
  const retained = delivery.result.overview?.followUp && activeFlow?.publications === publications
    ? focusFlowOverview(activeFlow.followUpDelivery ? resolveFlowGraph(view, activeFlow.baseDelivery) : activeFlow.graph, resolved)
    : undefined;
  const flow = retained ?? resolved;
  if (flow.nodes.length) {
    if (openMap && get("base-map").hidden) get<HTMLButtonElement>("show-base-map").click();
    const topology = (graph: ResolvedFlowGraph) => JSON.stringify([
      (graph.presentation ?? graph).nodes.map(({ repository, node }) => JSON.stringify([repository, node.id])).sort(),
      (graph.presentation ?? graph).connections.map(({ kind, from, to, http }) =>
        JSON.stringify([kind, from, to, http?.method, http?.path])).sort(),
    ]);
    const changed = !previous || topology(previous) !== topology(flow);
    const presentationChanged = flow.presentation?.summarized && JSON.stringify(previous?.presentation) !== JSON.stringify(flow.presentation);
    const boundariesChanged = JSON.stringify(previous?.boundaries) !== JSON.stringify(flow.boundaries);
    const displayChanged = changed || presentationChanged || boundariesChanged || previous?.title !== flow.title;
    if (displayChanged || retained) {
      activeFlow = retained && activeFlow
        ? { ...activeFlow, followUpDelivery: delivery, graph: flow }
        : { baseDelivery: delivery, graph: flow, publications };
    }
    if (displayChanged) {
      if (changed) closeNodeSource(false);
      worldMap.update(view, repositoryNames(), flow);
    }
  }
  return flow;
}
connectTaskTools(graphFetch, {
  readTask: readSelectedTask,
  readPull: readSelectedPull,
  showFlow(input) {
    const result = parseFlowResult(input, crypto.randomUUID());
    if (!result) throw new Error("흐름의 시작점과 코드 위치를 확인해 주세요.");
    const flow = renderFlow({ result, publications: currentPublications() }, true);
    if (!flow.nodes.length) throw new Error("현재 코드 지도에서 흐름의 시작점을 찾을 수 없습니다.");
    return { title: flow.title, nodes: flow.nodes.length, connections: flow.connections.length, boundaries: flow.boundaries };
  },
});
connectMcpView(graphFetch, events, {
  selection: mapSelection,
  restore: restoreMapSelection,
  showFlow(input, restoring) {
    const saved = input.publications as Record<string, string> | undefined;
    const current = currentPublications();
    if (!saved || Object.entries(saved).some(([repository, publication]) =>
      !current[repository] || (!restoring && current[repository] !== publication))) return;
    const result = parseFlowResult(input, crypto.randomUUID());
    if (!result) throw new Error("흐름의 시작점과 코드 위치를 확인해 주세요.");
    const delivery = { result, publications: saved };
    const resolved = resolveFlowGraph(view, delivery);
    if (!resolved.nodes.length || (restoring && resolved.boundaries.length)) {
      throw new Error("현재 코드 지도에서 흐름의 위치와 연결을 다시 확인해 주세요.");
    }
    const flow = renderFlow(delivery, false, resolved);
    showMcpMap();
    return { nodes: flow.nodes.length, connections: flow.connections.length };
  },
});
events.addEventListener("task-selected", () => closeNodeSource(false));
events.addEventListener("open", () => {
  graphConnected = true;
  void refresh();
});
events.addEventListener("error", () => {
  graphConnected = false;
  refreshNumber++;
  retry.hidden = true;
  get("flight").hidden = true;
  graphSection.setAttribute("aria-busy", "false");
  connectionNotice.hidden = false;
});
events.addEventListener("repository", () => void refresh());
connectGraph(events);
