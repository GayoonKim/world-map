import type { CodeNode, CodeRelation, Graph, GroupView, ProjectFlowView, PublishedSource, RepositorySearch, RepositoryState } from "./graph.js";
import { showChat } from "./chat-browser.js";
import { showSourceWindow } from "./source-window-browser.js";
import { showTaskPreviews, type TaskSourceTarget } from "./task-browser.js";
import { showWorldMap } from "./world-map-browser.js";

const get = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

function showPanels(): void {
  const workspace = get("workspace");
  const wide = matchMedia("(min-width: 901px)");
  const chatEnabled = workspace.dataset.chatEnabled === "true";
  const panels = [
    { name: "sidebar", enabled: true, width: 244, min: 190, direction: 1 },
    { name: "chat", enabled: chatEnabled, width: 460, min: 260, direction: -1 },
  ].map(panel => ({
    ...panel, visible: panel.enabled, panel: get(panel.name), divider: get(`${panel.name}-divider`),
    toggle: get<HTMLButtonElement>(`${panel.name}-toggle`), current: 0, max: 0, overlayWidth: 420, preview: undefined as number | undefined,
  }));
  let overlay: typeof panels[number] | undefined;
  const snapWidth = 24;
  const isExpanded = (panel: typeof panels[number]) => wide.matches ? panel.visible : overlay === panel;

  function draw(): void {
    const capacity = workspace.clientWidth - 320 - 7 * panels.filter(panel => panel.visible).length;
    let remaining = capacity;
    panels.forEach((panel, index) => {
      const laterMin = panels.slice(index + 1).reduce((sum, after) => sum + (after.visible ? after.min : 0), 0);
      const minimum = panel.preview === undefined ? panel.min : 0;
      panel.current = panel.visible ? Math.max(minimum, Math.min(panel.preview ?? panel.width, remaining - laterMin)) : 0;
      remaining -= panel.current;
    });
    for (const panel of panels) {
      const expanded = isExpanded(panel);
      if (wide.matches) {
        panel.max = Math.max(panel.min, remaining + panel.current);
      } else {
        panel.max = Math.min(420, workspace.clientWidth - 12);
        panel.current = expanded ? Math.min(panel.preview ?? panel.overlayWidth, panel.max) : 0;
      }
      panel.panel.hidden = !expanded;
      panel.panel.toggleAttribute("data-narrowing", expanded && panel.current < panel.min);
      panel.divider.hidden = !expanded;
      panel.toggle.setAttribute("aria-expanded", String(expanded));
      panel.divider.setAttribute("aria-valuemax", String(panel.max));
      panel.divider.setAttribute("aria-valuenow", String(panel.current));
      workspace.style.setProperty(`--${panel.name}-width`, `${panel.current}px`);
      workspace.style.setProperty(`--${panel.name}-divider`, expanded && wide.matches ? "7px" : "0px");
    }
  }

  for (const panel of panels) {
    panel.toggle.disabled = !panel.enabled;
    if (!panel.enabled) panel.toggle.title = "--codex-chat 옵션으로 대화를 켤 수 있습니다.";
    const setExpanded = (expanded: boolean) => {
      if (wide.matches) panel.visible = expanded;
      else overlay = expanded ? panel : undefined;
      draw();
      if (!expanded) panel.toggle.focus({ preventScroll: true });
    };
    panel.toggle.addEventListener("click", () => setExpanded(!isExpanded(panel)));
    const resize = (width: number, max: number) => {
      const chosen = Math.round(Math.min(max, Math.max(panel.min, width)));
      if (wide.matches) panel.width = chosen;
      else panel.overlayWidth = chosen;
      draw();
    };
    let drag: { id: number; x: number; width: number; max: number } | undefined;
    panel.divider.addEventListener("pointerdown", event => {
      if (event.button !== 0 || drag) return;
      drag = { id: event.pointerId, x: event.clientX, width: panel.current, max: panel.max };
      panel.divider.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    panel.divider.addEventListener("pointermove", event => {
      if (drag?.id !== event.pointerId) return;
      panel.preview = Math.max(0, Math.round(Math.min(drag.max, drag.width + (event.clientX - drag.x) * panel.direction)));
      draw();
    });
    panel.divider.addEventListener("pointerup", event => {
      if (drag?.id !== event.pointerId) return;
      const { x, width, max } = drag;
      const finalWidth = width + (event.clientX - x) * panel.direction;
      drag = undefined;
      panel.preview = undefined;
      if (finalWidth <= snapWidth) setExpanded(false);
      else if (event.clientX !== x) resize(finalWidth, max);
      else draw();
    });
    panel.divider.addEventListener("lostpointercapture", event => {
      if (drag?.id !== event.pointerId) return;
      drag = undefined;
      panel.preview = undefined;
      draw();
    });
    panel.divider.addEventListener("keydown", event => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home") return;
      event.preventDefault();
      const step = (event.key === "ArrowRight" ? 20 : -20) * panel.direction;
      if (event.key === "Home" || (step < 0 && panel.current <= panel.min)) setExpanded(false);
      else resize(panel.current + step, panel.max);
    });
  }
  new ResizeObserver(draw).observe(workspace);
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
const notice = get("notice");
const connectionNotice = get("map-connection");
const graphSection = get("graph");
const projectId = get("workspace").dataset.project!;
let graphConnected = false;
let refreshNumber = 0;
let view: GroupView = { repositories: [], connections: [] };
let renderedFiles = "";

const flowStatus = get("project-flow-status");
const flowSpinner = get("project-flow-spinner");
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
const closeSourceButton = get<HTMLButtonElement>("close-node-source");
const chatEnabled = get("workspace").dataset.chatEnabled === "true";
let flowNumber = 0;
let chatFlowNumber = 0;
let mapInteraction = 0;
let lastFlowRequest: string | undefined;
let activeFlow: ProjectFlowView | undefined;
let retryFlow = false;
let searchRepository: string | undefined;
let searchQuery = "";
let searchPublication: string | undefined;
let searchNumber = 0;
let sourceNumber = 0;
type SourceSelection = ({ kind: "map"; repository: string; node: string } | ({ kind: "task" } & TaskSourceTarget)) &
  { requestedPublication?: string };
let sourceSelection: SourceSelection | undefined;
const worldMap = showWorldMap((selection, manual) => {
  const { flowFocus, hasMapFocus } = get("world-map").dataset;
  get("map-overview").hidden = Boolean(selection);
  clearMap.hidden = !selection && hasMapFocus !== "true";
  clearMap.textContent = hasMapFocus === "true" ? "전체 지도 보기" : "선택 해제";
  if (manual && selection) {
    if (flowFocus === "true") {
      invalidateMapRequest();
      refreshVisibleFlow();
    } else cancelMapFlow();
    openNodeSource(selection.repository, selection.node);
  } else {
    if (activeFlow && flowFocus !== "true") cancelMapFlow();
    if (sourceSelection?.kind === "map" && (!selection || sourceSelection.repository !== selection.repository ||
        sourceSelection.node !== selection.node.id)) closeNodeSource(false);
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
  clearNodeSourceText();
  if (restoreFocus) {
    if (previous.kind === "map") worldMap.focusNode(previous.repository, previous.node);
    else previous.focus();
  }
}

function openNodeSource(repository: string, node: CodeNode): void {
  showNodeSource({ kind: "map", repository, node: node.id }, node.label, node.path, node.line, get("map-viewport"));
}

function openTaskSource(target: TaskSourceTarget): void {
  showNodeSource({ kind: "task", ...target }, target.label, target.path, target.line, get("task-current-panel"));
}

function showNodeSource(target: SourceSelection, label: string, path: string, line: number, viewport: HTMLElement): void {
  sourceNumber++;
  sourceSelection = target;
  sourceWindow.attach(viewport);
  nodeSource.hidden = false;
  sourceWindow.fit();
  const title = get("node-source-name");
  title.title = title.textContent = label;
  const location = get("node-source-location");
  location.title = location.textContent = `${repositoryNames().get(target.repository) ?? target.repository} / ${path}:${line}`;
  sourceMessage.textContent = "";
  clearNodeSourceText();
  void refreshNodeSource();
  queueMicrotask(() => {
    if (sourceSelection === target) closeSourceButton.focus({ preventScroll: true });
  });
}

async function refreshNodeSource(): Promise<void> {
  const target = sourceSelection;
  if (!target) return;
  const entry = target.kind === "map" ? view.repositories.find(({ repository }) => repository.id === target.repository) : undefined;
  const publication = target.kind === "task" ? target.publication : entry?.publication;
  const path = target.kind === "task" ? target.path : entry?.graph?.nodes.find(node => node.id === target.node)?.path;
  if (!path || !publication) { closeNodeSource(false); return; }
  if (target.requestedPublication === publication) return;
  target.requestedPublication = publication;
  const number = ++sourceNumber;
  sourceSpinner.hidden = false;
  sourceMessage.textContent = "";
  try {
    const params = new URLSearchParams({ repository: target.repository, node: target.node, publication });
    const source = await request<PublishedSource>(`/api/node-source?${params}`);
    if (number !== sourceNumber) return;
    if (source.publication !== publication || source.node !== target.node || source.path !== path) {
      throw new Error("그래프와 코드의 기준이 다릅니다. 노드를 다시 선택해 주세요.");
    }
    const lines = source.text.match(/\n/g)?.length ?? 0;
    const count = lines + Number(!source.text.endsWith("\n"));
    const last = source.line + Math.max(0, count - 1);
    const position = target.kind === "task" ? String(target.line) : last === source.line ? String(source.line) : `${source.line}~${last}`;
    const location = get("node-source-location");
    location.title = location.textContent = `${repositoryNames().get(target.repository) ?? target.repository} / ${source.path}:${position}`;
    get("node-source-lines").textContent = Array.from({ length: count }, (_, index) => source.line + index).join("\n");
    const code = get("node-source-code");
    code.textContent = source.text;
    sourceBody.hidden = !source.text;
    sourceBody.scrollTo({ top: 0, left: 0, behavior: "instant" });
    if (target.kind === "task") {
      const index = target.line - source.line;
      if (index < 0 || index >= count) throw new Error("단계가 가리키는 코드 줄을 확인할 수 없습니다. 노드를 다시 선택해 주세요.");
      const rows = source.text.split("\n");
      const mark = document.createElement("mark");
      mark.className = "node-source-highlight";
      mark.textContent = rows[index];
      const before = index ? `${rows.slice(0, index).join("\n")}\n` : "";
      const after = index + 1 < rows.length ? `\n${rows.slice(index + 1).join("\n")}` : "";
      code.replaceChildren(before, mark, after);
      const offset = mark.getBoundingClientRect().top - sourceBody.getBoundingClientRect().top;
      if (offset > sourceBody.clientHeight - mark.offsetHeight) sourceBody.scrollTop = offset - sourceBody.clientHeight / 2;
    }
    if (!source.text) sourceMessage.textContent = "빈 파일입니다.";
  } catch (error) {
    if (number !== sourceNumber) return;
    clearNodeSourceText();
    sourceMessage.textContent = (error as Error).message || "코드를 열 수 없습니다. 지도에서 노드를 다시 선택해 주세요.";
  } finally {
    if (number === sourceNumber) sourceSpinner.hidden = true;
  }
}

closeSourceButton.addEventListener("click", () => closeNodeSource(true));
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && sourceSelection &&
      !get(sourceSelection.kind === "map" ? "base-map" : "task-current-panel").hidden) {
    event.preventDefault();
    closeNodeSource(true);
  }
});

function invalidateMapRequest(): void {
  retryFlow = false;
  flowNumber++;
  mapInteraction++;
  flowStatus.textContent = "";
  flowSpinner.hidden = true;
}

function cancelMapFlow(): void {
  activeFlow = undefined;
  invalidateMapRequest();
}

function abandonPendingSearchFlow(): void {
  if (flowSpinner.hidden) return;
  invalidateMapRequest();
  refreshVisibleFlow();
}

function revealMapNode(repository: string, node: string): void {
  cancelMapFlow();
  if (get("base-map").hidden) get<HTMLButtonElement>("show-base-map").click();
  worldMap.reveal(repository, node);
}

async function openSearchFlow(repository: string, node: string, publication: string, reveal: boolean): Promise<void> {
  if (reveal) invalidateMapRequest();
  const number = ++flowNumber;
  const params = new URLSearchParams({ repository, node, publication });
  flowSpinner.hidden = !reveal;
  try {
    const result = await request<ProjectFlowView>(`/api/project-flow?${params}`);
    if (number !== flowNumber) return;
    if (result.error || result.pending || !worldMap.showFlow(result, reveal)) {
      throw new Error(result.error ?? "최신 검색 결과에서 함수 흐름을 다시 확인해 주세요.");
    }
    activeFlow = result;
    flowStatus.textContent = "";
  } catch (error) {
    if (number !== flowNumber) return;
    if (reveal && !worldMap.reveal(repository, node)) worldMap.clear();
    const message = (error as Error).message || "함수 흐름을 확인할 수 없습니다. 검색 결과를 다시 선택해 주세요.";
    flowStatus.textContent = reveal ? message : `이전 공개본의 핵심 흐름을 표시합니다. ${message}`;
  } finally {
    if (number === flowNumber) flowSpinner.hidden = true;
  }
}

function setSearchRepository(repository?: string): void {
  if (searchRepository === repository) return;
  abandonPendingSearchFlow();
  searchRepository = repository;
  searchQuery = "";
  searchPublication = undefined;
  searchNumber++;
  searchSpinner.hidden = searchMessage.hidden = searchResults.hidden = true;
  searchResults.replaceChildren();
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
        if (node.kind === "function" && node.path.endsWith(".swift")) {
          void openSearchFlow(repository, node.id, result.publication, true);
        } else {
          revealMapNode(repository, node.id);
          if (node.kind === "function") openNodeSource(repository, node);
        }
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

searchForm.addEventListener("submit", event => {
  event.preventDefault();
  const query = searchInput.value.trim();
  if (!searchRepository || !query) return;
  abandonPendingSearchFlow();
  if (query !== searchQuery) searchResults.hidden = true;
  void searchMap(searchRepository, query);
});

function showGroup(names: Map<string, string>): void {
  const firebase = view.firebaseCandidates ?? [];
  get("firebase-group").hidden = !firebase.length;
  get("firebase-connections").replaceChildren(...firebase.map(({ from, to, request, target, ambiguous }) => {
    const item = document.createElement("li");
    const caller = document.createElement("strong");
    caller.textContent = `${names.get(from)} / ${request.file}:${request.line}`;
    const name = document.createElement("span");
    name.textContent = `→ ${request.name} →`;
    const callee = document.createElement("strong");
    callee.textContent = `${names.get(to)} / ${target.file}:${target.line}`;
    item.append(caller, name, callee);
    if (ambiguous) {
      const note = document.createElement("small");
      note.textContent = "복수 후보";
      item.append(note);
    }
    return item;
  }));

  const multiple = view.repositories.length > 1;
  get("http-group").hidden = !multiple;
  if (!multiple) return;

  get("http-connections").replaceChildren(...view.connections.map(({ from, to, method, path, ambiguous }) => {
    const item = document.createElement("li");
    const source = document.createElement("strong");
    source.textContent = names.get(from)!;
    const target = document.createElement("strong");
    target.textContent = names.get(to)!;
    const connection = document.createElement("span");
    connection.textContent = `→ ${method} ${path} →`;
    item.append(source, connection, target);
    if (ambiguous) {
      const note = document.createElement("small");
      note.textContent = "복수 후보";
      item.append(note);
    }
    return item;
  }));
  const missing = view.repositories.some(({ graph }) => !graph);
  const stale = view.repositories.some(({ repository }) => repository.watch || repository.status !== "ready");
  const message = get("http-message");
  message.textContent = missing ? "일부 저장소의 연결은 아직 확인할 수 없습니다." :
    stale ? "일부 저장소의 최신 상태를 확인할 수 없습니다." :
    view.connections.length ? "코드에서 찾은 대응 후보" : "확인된 HTTP 연결이 없습니다.";
}

function showAnalysis(repository: RepositoryState | null, hasGraph: boolean): void {
  const status = repository?.status;
  const watch = repository?.watch;
  const failure = repository?.error ?? "분석에 실패했습니다. 경로를 확인해 주세요.";
  const stale = hasGraph ? "그래프가 최신 상태인지 확인할 수 없습니다. " : "";
  let message = "";
  if (!repository) message = "CLI에서 저장소를 추가하면 코드 관계가 표시됩니다.";
  else if (watch?.status === "interrupted") {
    message = `파일 감시가 중단됐습니다. ${stale}${repository.error ?? watch.reason}`;
  } else if (watch?.status === "recovering") {
    message = `파일 감시를 복구했습니다. ${stale}${status === "failed" ? failure : "현재 소스를 다시 분석하고 있습니다."}`;
  } else if (status === "failed") {
    message = hasGraph ? `저장한 변경이 그래프에 반영되지 않았습니다. ${failure}` : failure;
  } else if (repository.remoteError) message = repository.remoteError;
  else if (status === "analyzing" && !hasGraph) message = "분석 중";
  get("notice-text").textContent = message;
  get("flight").hidden = hasGraph || status !== "analyzing";
  retry.hidden = status !== "failed";
  graphSection.setAttribute("aria-busy", String(hasGraph && status === "analyzing"));
  notice.classList.toggle("map-notice--compact", hasGraph);
  notice.hidden = message === "";
}

function functionCard(node: CodeNode, owner: CodeNode | undefined, crossFile: boolean): HTMLElement {
  const card = document.createElement("div");
  card.className = "node";
  card.dataset.crossFile = String(crossFile);
  const name = document.createElement("strong");
  name.textContent = owner ? `${owner.label}.${node.label}` : node.label;
  const location = document.createElement("span");
  location.textContent = `${node.path}:${node.line}`;
  card.append(name, location);
  return card;
}

type Folder = { folders: Map<string, Folder>; files: Array<{ name: string; path: string }> };

function fileTree(paths: string[], addFolder: (name: string, path: string) => HTMLDetailsElement,
  openFile: (path: string) => void): DocumentFragment {
  paths.sort((a, b) => a.localeCompare(b));
  const root: Folder = { folders: new Map(), files: [] };
  for (const path of paths) {
    const segments = path.split("/");
    const name = segments.pop()!;
    let current = root;
    for (const segment of segments) {
      let next = current.folders.get(segment);
      if (!next) {
        next = { folders: new Map(), files: [] };
        current.folders.set(segment, next);
      }
      current = next;
    }
    current.files.push({ name, path });
  }

  function render(folder: Folder, parent: string): DocumentFragment {
    const entries = document.createDocumentFragment();
    for (const [name, child] of folder.folders) {
      const path = parent ? `${parent}/${name}` : name;
      const entry = document.createElement("li");
      const details = addFolder(name, path);
      const children = document.createElement("ul");
      children.append(render(child, path));
      details.append(children);
      entry.append(details);
      entries.append(entry);
    }
    for (const { name, path } of folder.files) {
      const entry = document.createElement("li");
      const label = document.createElement("button");
      label.type = "button";
      label.className = "sidebar-tree-item";
      label.textContent = name;
      label.title = path;
      label.addEventListener("click", () => openFile(path));
      entry.append(label);
      entries.append(entry);
    }
    return entries;
  }

  return render(root, "");
}

function drawExplorers(names: Map<string, string>): void {
  const list = get("directory-list");
  const repos = view.repositories.map(({ repository, graph }) => ({ repository,
    paths: graph?.nodes.filter(node => node.kind === "file").map(node => node.path) ?? [] }));
  const fingerprint = JSON.stringify(repos.map(({ repository, paths }) => [repository.id, names.get(repository.id), paths]));
  if (fingerprint === renderedFiles) return;
  const previous = new Map(Array.from(list.querySelectorAll<HTMLDetailsElement>("details"), folder => [folder.dataset.path, folder.open]));
  const focused = list.contains(document.activeElement)
    ? document.activeElement?.closest<HTMLDetailsElement>("details")?.dataset.path : undefined;
  renderedFiles = fingerprint;
  list.replaceChildren(...repos.map(({ repository, paths }) => {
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
    if (paths.length) {
      const files = document.createElement("ul");
      files.append(fileTree(paths, addFolder, path => {
        const graph = view.repositories.find(item => item.repository.id === repository.id)?.graph;
        const file = graph?.nodes.find(node => node.kind === "file" && node.path === path);
        if (file) revealMapNode(repository.id, file.id);
      }));
      folder.append(files);
    }
    item.append(folder);
    return item;
  }));
  if (focused) Array.from(list.querySelectorAll<HTMLDetailsElement>("details"))
    .find(folder => folder.dataset.path === focused)?.querySelector("summary")?.focus({ preventScroll: true });
}

function drawCalls(graph: Graph): DocumentFragment {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const owners = new Map(graph.relations.filter((relation) => relation.kind === "contains").map((relation) => [relation.to, relation.from]));

  const crossFile = (relation: CodeRelation) => nodes.get(relation.from)?.path !== nodes.get(relation.to)?.path;
  const calls = graph.relations.filter((relation) => relation.kind === "calls")
    .sort((a, b) => Number(crossFile(b)) - Number(crossFile(a)));
  const content = document.createDocumentFragment();
  if (!calls.length) {
    const message = document.createElement("p");
    message.textContent = "현재 분석에서 확인된 직접 호출이 없습니다.";
    content.append(message);
  }
  for (const relation of calls) {
    const from = nodes.get(relation.from);
    const to = nodes.get(relation.to);
    if (!from || !to) continue;
    const row = document.createElement("div");
    row.className = "call";
    row.title = `호출 위치 ${relation.path}:${relation.line}`;
    const arrow = document.createElement("span");
    arrow.className = "arrow";
    arrow.textContent = "→";
    arrow.setAttribute("aria-label", "호출");
    const source = functionCard(from, nodes.get(owners.get(from.id) ?? ""), crossFile(relation));
    const target = functionCard(to, nodes.get(owners.get(to.id) ?? ""), crossFile(relation));
    row.append(source, arrow, target);
    content.append(row);
  }
  return content;
}

function drawGraph(names: Map<string, string>): void {
  const graphs = view.repositories.flatMap(({ graph }) => graph ? [graph] : []);
  graphSection.hidden = !view.repositories.length || (!graphs.length && view.repositories.length === 1);
  const list = get("calls");
  if (view.repositories.length < 2) {
    list.replaceChildren(...graphs.map(graph => drawCalls(graph)));
    return;
  }
  list.replaceChildren(...view.repositories.map(({ repository, graph }) => {
    const section = document.createElement("section");
    section.className = "repository-graph";
    const title = document.createElement("h3");
    title.textContent = names.get(repository.id)!;
    section.append(title);
    if (graph) section.append(drawCalls(graph));
    else {
      const message = document.createElement("p");
      message.textContent = repository.error ?? "분석 결과가 아직 없습니다.";
      section.append(message);
    }
    return section;
  }));
}

async function refreshProjectFlow(openNew: boolean): Promise<void> {
  if (!graphConnected || !chatEnabled) return;
  openNew ||= retryFlow;
  const number = ++chatFlowNumber;
  const interaction = mapInteraction;
  try {
    const response = await graphFetch("/api/project-flow");
    if (number !== chatFlowNumber) return;
    if (response.status === 409) { if (interaction === mapInteraction) retryFlow ||= openNew; return; }
    if (!response.ok) throw new Error();
    const result = await response.json() as ProjectFlowView;
    if (number !== chatFlowNumber) return;
    if (interaction !== mapInteraction) {
      if (result.request) lastFlowRequest = result.request;
      return;
    }
    if (!result.request) { retryFlow = false; return; }
    const known = lastFlowRequest === result.request;
    if ((!openNew || known) && activeFlow?.request !== result.request) {
      lastFlowRequest = result.request;
      retryFlow = false;
      return;
    }
    if (result.pending) { retryFlow = true; return; }
    flowNumber++;
    flowSpinner.hidden = true;
    if (result.error) {
      lastFlowRequest = result.request;
      retryFlow = false;
      const same = activeFlow?.request === result.request;
      if (activeFlow && !same) { activeFlow = undefined; worldMap.clear(); }
      flowStatus.textContent = same ? `이전 공개본의 핵심 흐름을 표시합니다. ${result.error}` : result.error;
      return;
    }
    if (!worldMap.showFlow(result, !known)) {
      retryFlow ||= openNew;
      void refresh();
      return;
    }
    lastFlowRequest = result.request;
    activeFlow = result;
    retryFlow = false;
    flowStatus.textContent = "";
  } catch {
    if (number === chatFlowNumber && interaction === mapInteraction && (openNew || activeFlow?.request)) {
      flowStatus.textContent = "그래프 요청 결과를 확인할 수 없습니다. 다시 요청해 주세요.";
    }
  }
}

function currentRepository(): GroupView["repositories"][number] | undefined {
  return view.repositories.find(({ repository }) => repository.status === "failed" || repository.watch || repository.remoteError) ??
    view.repositories.find(({ graph }) => graph) ?? view.repositories[0];
}

function refreshVisibleFlow(): void {
  const revision = repositoryPublication(activeFlow?.repository);
  const flowChanged = activeFlow && revision !== activeFlow.publication;
  if (flowChanged) flowStatus.textContent = "이전 공개본의 핵심 흐름을 표시합니다.";
  if (retryFlow || (flowChanged && activeFlow?.request && flowSpinner.hidden)) void refreshProjectFlow(retryFlow);
  else if (flowChanged && flowSpinner.hidden && revision && activeFlow?.repository && activeFlow.node) {
    void openSearchFlow(activeFlow.repository, activeFlow.node, revision, false);
  }
}

function showView(): void {
  const selected = currentRepository();
  const names = repositoryNames();
  worldMap.update(view, names);
  showGroup(names);
  drawGraph(names);
  drawExplorers(names);
  if (searchRepository && !names.has(searchRepository)) setSearchRepository();
  updateSearchScope(names);
  if (searchRepository && searchQuery && searchPublication !== repositoryPublication(searchRepository)) {
    void searchMap(searchRepository, searchQuery);
  }
  refreshVisibleFlow();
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
  cancelMapFlow();
  worldMap.clear();
});

retry.addEventListener("click", async () => {
  if (!graphConnected) return;
  retry.disabled = true;
  try {
    const id = currentRepository()?.repository.id;
    if (id) await request(`/api/retry?repository=${encodeURIComponent(id)}`, {});
    await refresh();
  } catch (error) {
    get("notice-text").textContent = (error as Error).message;
  } finally {
    retry.disabled = false;
  }
});

function connectGraph(events: EventTarget, flowView: string): void {
  let source: EventSource | undefined;
  let timer: number | undefined;
  let previousRun: string | undefined;

  function connect(): void {
    const stream = new EventSource(`/api/events?flowView=${flowView}`);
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
    for (const name of ["repository", "tasks", "task-preparation", "current-flow", "project-flow", "chat", "remote-completion"]) {
      stream.addEventListener(name, (event: MessageEvent<string>) => {
        if (source === stream && verified) events.dispatchEvent(new MessageEvent(name, { data: event.data }));
      });
    }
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
const flowView = crypto.randomUUID();
showPanels();
showSidebarTabs();
const updateTaskRepositories = showTaskPreviews(events, showChat(events, graphFetch), graphFetch, flowView, {
  open: openTaskSource, close: () => { if (sourceSelection?.kind === "task") closeNodeSource(false); },
});
events.addEventListener("open", event => {
  graphConnected = true;
  const { reconnected } = (event as CustomEvent<{ reconnected: boolean }>).detail;
  void refresh().then(() => refreshProjectFlow(reconnected));
});
events.addEventListener("project-flow", () => { retryFlow = true; void refreshProjectFlow(true); });
events.addEventListener("error", () => {
  graphConnected = false;
  refreshNumber++;
  chatFlowNumber++;
  retry.hidden = true;
  get("flight").hidden = true;
  graphSection.setAttribute("aria-busy", "false");
  connectionNotice.hidden = false;
});
events.addEventListener("repository", () => void refresh());
connectGraph(events, flowView);
