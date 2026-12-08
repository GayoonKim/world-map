import type { CurrentFlowView, FlowDiagram } from "./graph.js";
import { showFloatingWindow } from "./source-window-browser.js";
import type { CompletedTask, PlanDetailPreview, PlanEffectReference, PlanPreview, TaskItem, TaskList, TaskPreview,
  TaskReview, TaskReviewAlternative, WorkspacePreparationView } from "./plan.js";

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

function paragraph(text: string): HTMLParagraphElement {
  const element = document.createElement("p");
  element.className = "task-summary";
  element.textContent = text;
  return element;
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

type TaskDiagram = PlanPreview | FlowDiagram | PlanDetailPreview;
type TaskLink = TaskDiagram["links"][number];
type TaskStep = TaskDiagram["steps"][number];
type ChangeMark = "add" | "modify" | "remove";
type DrawLink = { from: HTMLElement; to: HTMLElement; control: HTMLElement };
type DiagramControls = { has: (key: string) => boolean; bind: (button: HTMLButtonElement, key: string) => void };
type DiagramComparison = { reference: (step: TaskStep) => string | undefined; pick: (reference: string, step: string, toggle: boolean) => void };
type FlowSourceLocation = { node: string; path: string; line: number; label: string };
export type TaskSourceTarget = FlowSourceLocation & { repository: string; publication: string; focus: () => void };
const effectKey = ({ entity, id }: PlanEffectReference): string => `${entity}:${id}`;
const drawings = new WeakMap<HTMLElement, { observer: ResizeObserver; expanded: Set<string> }>();
const detailRelationLabel = { data: "자료 전달", repeat: "반복", wait: "완료 대기", failure: "실패" };
const formatNumber = new Intl.NumberFormat("ko-KR", { maximumSignificantDigits: 21 }).format;

function plannedStepNotes(step: TaskDiagram["steps"][number]): string[] {
  const notes: string[] = [];
  if ("limit" in step && step.limit) notes.push(`한도 ${formatNumber(step.limit.value)} ${step.limit.unit}`);
  if ("execution" in step && step.execution) {
    const { mode, maxConcurrent } = step.execution;
    notes.push(mode === "serial" ? "직렬 실행" : maxConcurrent === undefined ? "병렬 실행" :
      `병렬 실행 / 동시 최대 ${formatNumber(maxConcurrent)}개`);
  }
  if ("retryLimit" in step && step.retryLimit !== undefined) notes.push(`최대 ${formatNumber(step.retryLimit)}회 재시도`);
  if ("undecided" in step && step.undecided) notes.push(`미결정 / ${step.undecided}`);
  return notes;
}

function markChange(element: HTMLElement, change: ChangeMark): void {
  const label = document.createElement("small");
  label.className = "task-change-label";
  label.textContent = { add: "추가", modify: "수정", remove: "삭제 예정" }[change];
  element.dataset.change = change;
  element.append(label);
}

function orderByDepth(steps: TaskStep[], outgoing: Map<string, TaskLink[]>): string[][] {
  const status = new Map<string, "visiting" | "done">();
  const postorder: string[] = [];
  const forward = new Map<string, TaskLink[]>();
  for (const { id } of steps) {
    forward.set(id, (outgoing.get(id) ?? []).filter(link => !("kind" in link && link.kind === "data")));
  }
  const returning = new Set<TaskLink>();
  for (const { id } of steps) {
    if (status.has(id)) continue;
    status.set(id, "visiting");
    const path = [{ id, next: 0 }];
    while (path.length) {
      const frame = path[path.length - 1];
      const link = forward.get(frame.id)?.[frame.next++];
      if (!link) {
        status.set(frame.id, "done");
        postorder.push(frame.id);
        path.pop();
      } else if (status.get(link.to) === "visiting") {
        returning.add(link);
      } else if (!status.has(link.to)) {
        status.set(link.to, "visiting");
        path.push({ id: link.to, next: 0 });
      }
    }
  }
  const depth = new Map<string, number>();
  for (const id of postorder.reverse()) {
    const next = (depth.get(id) ?? 0) + 1;
    for (const link of forward.get(id) ?? []) {
      if (returning.has(link)) continue;
      depth.set(link.to, Math.max(next, depth.get(link.to) ?? 0));
    }
  }
  const rows: string[][] = [];
  for (const { id } of steps) (rows[depth.get(id) ?? 0] ??= []).push(id);
  return rows;
}

function placeNodes(rows: string[][], items: Map<string, HTMLElement>): void {
  let row = 0;
  function placeGroup(group: HTMLElement[]): void {
    if (!group.length) return;
    row++;
    for (const [index, item] of group.entries()) {
      item.style.setProperty("--task-row", String(row));
      item.style.setProperty("--task-column", String(4 - group.length + index * 2));
    }
  }
  for (const ids of rows) {
    let group: HTMLElement[] = [];
    for (const id of ids) {
      const item = items.get(id)!;
      if (item.querySelector(":scope > details[open]")) {
        placeGroup(group);
        group = [];
        placeGroup([item]);
      } else {
        group.push(item);
        if (group.length === 3) {
          placeGroup(group);
          group = [];
        }
      }
    }
    placeGroup(group);
  }
}

function paintLinks(canvas: HTMLCanvasElement, links: DrawLink[]): void {
  const bounds = canvas.getBoundingClientRect();
  if (!bounds.width || !bounds.height) return;
  const context = canvas.getContext("2d");
  if (!context) return;
  const scale = Math.min(devicePixelRatio, 2, 8_192 / Math.max(bounds.width, bounds.height));
  const width = Math.ceil(bounds.width * scale);
  const height = Math.ceil(bounds.height * scale);
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  context.setTransform(scale, 0, 0, scale, 0, 0);
  context.clearRect(0, 0, bounds.width, bounds.height);
  const pairs = new Map<string, number>();
  const routes = links.map(({ from, to, control }) => {
    const start = from.getBoundingClientRect();
    const end = to.getBoundingClientRect();
    const x1 = start.left + start.width / 2 - bounds.left, y1 = start.top + start.height / 2 - bounds.top;
    const x2 = end.left + end.width / 2 - bounds.left, y2 = end.top + end.height / 2 - bounds.top;
    const pair = JSON.stringify([x1, y1, x2, y2]);
    const index = pairs.get(pair) ?? 0;
    pairs.set(pair, index + 1);
    return { x1, y1, x2, y2, pair, index,
      loop: from === to, control, change: control.dataset.change };
  });
  const palette = getComputedStyle(canvas);
  routes.sort((a, b) => Number(Boolean(a.change)) - Number(Boolean(b.change)));
  const selectable: { path: Path2D; button: HTMLButtonElement }[] = [];
  for (const { x1, y1, x2, y2, pair, index, loop, change, control } of routes) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const narrow = Math.abs(dx) < 18;
    const side = dy < 0 ? 1 : -1;
    const clearance = side > 0 ? bounds.width - Math.max(x1, x2) - 8 : Math.min(x1, x2) - 8;
    const bend = Math.max(0, Math.min(56, 20 + Math.abs(dy) * .12, clearance));
    const count = pairs.get(pair)!;
    const offset = count === 1 ? 0 : (index - (count - 1) / 2) * Math.min(24, 72 / (count - 1));
    const distance = Math.hypot(dx, dy) || 1;
    const offsetX = -dy * offset / distance;
    const offsetY = loop ? offset : dx * offset / distance;
    const firstX = (loop ? x1 - 19 : narrow ? x1 + side * bend : x1 + dx * .52) + offsetX;
    const secondX = (loop ? x2 + 19 : narrow ? x2 + side * bend : x2 - dx * .18) + offsetX;
    const firstY = (loop ? y1 - 28 : y1 + dy * .16) + offsetY;
    const secondY = (loop ? y2 - 28 : y2 - dy * .32) + offsetY;
    const direction = Math.atan2(y2 - secondY, x2 - secondX);
    const endX = x2 - Math.cos(direction) * 7;
    const endY = y2 - Math.sin(direction) * 7;
    const color = change === "add" ? "--task-add" : change === "modify" ? "--task-modify" : "--task-line";
    context.strokeStyle = palette.getPropertyValue(color);
    context.lineWidth = change ? 2.6 : 1.35;
    const path = new Path2D();
    path.moveTo(x1, y1);
    path.bezierCurveTo(firstX, firstY, secondX, secondY, endX, endY);
    path.moveTo(endX - 7 * Math.cos(direction - .45), endY - 7 * Math.sin(direction - .45));
    path.lineTo(endX, endY);
    path.lineTo(endX - 7 * Math.cos(direction + .45), endY - 7 * Math.sin(direction + .45));
    context.stroke(path);
    if (control instanceof HTMLButtonElement) selectable.push({ path, button: control });
  }
  canvas.dataset.selectable = String(selectable.length > 0);
  selectable.reverse();
  canvas.onclick = selectable.length ? (event) => {
    const bounds = canvas.getBoundingClientRect();
    context.save();
    context.lineWidth = 8;
    const hit = selectable.find(({ path }) => context.isPointInStroke(path,
      (event.clientX - bounds.left) * scale, (event.clientY - bounds.top) * scale));
    context.restore();
    if (hit) {
      hit.button.focus({ preventScroll: true });
      hit.button.click();
    }
  } : null;
}

function drawDiagram(list: HTMLElement, diagram: TaskDiagram, scope: string, controls?: DiagramControls,
  comparison?: DiagramComparison, openSource?: (target: FlowSourceLocation, trigger: HTMLButtonElement) => void): void {
  const isPlan = "changes" in diagram;
  const detailsById = new Map(("detailFlows" in diagram ? diagram.detailFlows ?? [] : []).map(detail => [detail.id, detail]));
  const sameScope = list.dataset.scope === scope;
  const previous = drawings.get(list);
  const expanded = new Set<string>(isPlan && sameScope ? previous?.expanded : undefined);
  if (sameScope) for (const detail of list.querySelectorAll<HTMLDetailsElement>("details[data-step]")) {
    const key = detail.dataset.step!;
    if (detail.open) expanded.add(key);
    else expanded.delete(key);
  }
  const focused = sameScope && list.contains(document.activeElement)
    ? document.activeElement?.closest<HTMLDetailsElement>("details")?.dataset.step : undefined;
  const focusedStep = sameScope && list.contains(document.activeElement)
    ? document.activeElement?.closest<HTMLElement>("[data-flow-reference]")?.dataset.flowStep : undefined;
  const focusedSource = sameScope && list.contains(document.activeElement)
    ? document.activeElement?.closest<HTMLElement>("[data-code-step]")?.dataset.codeStep : undefined;
  previous?.observer.disconnect();
  const graphs = new Map<Element, { canvas: HTMLCanvasElement; links: DrawLink[] }>();
  list.dataset.scope = scope;
  const paint = () => { for (const { canvas, links } of graphs.values()) paintLinks(canvas, links); };
  const observer = new ResizeObserver(entries => {
    for (const { target } of entries) {
      const graph = graphs.get(target);
      if (graph) paintLinks(graph.canvas, graph.links);
    }
  });
  drawings.set(list, { observer, expanded });
  render(list, diagram, []);
  paint();
  if (focusedSource !== undefined) Array.from(list.querySelectorAll<HTMLElement>("[data-code-step]"))
    .find(node => node.dataset.codeStep === focusedSource)?.focus({ preventScroll: true });
  else if (focused) Array.from(list.querySelectorAll<HTMLDetailsElement>("details"))
    .find(detail => detail.dataset.step === focused)?.querySelector("summary")?.focus({ preventScroll: true });
  else if (focusedStep !== undefined) Array.from(list.querySelectorAll<HTMLElement>("[data-flow-reference]"))
    .find(node => node.dataset.flowStep === focusedStep)?.focus({ preventScroll: true });

  function render(container: HTMLElement, view: TaskDiagram, parents: string[]): void {
    const changeControls = parents.length ? undefined : controls;
    const stepById = new Map(view.steps.map((step) => [step.id, step]));
    const nodes = new Map<string, HTMLElement>();
    const items = new Map<string, HTMLElement>();
    const edges = new Map<TaskLink, HTMLElement>();
    const outgoing = new Map<string, TaskLink[]>();
    for (const link of view.links) {
      const next = outgoing.get(link.from) ?? [];
      next.push(link);
      outgoing.set(link.from, next);
    }
    const rows = orderByDepth(view.steps, outgoing);
    container.replaceChildren(...rows.flat().map(id => {
      const step = stepById.get(id)!;
      const item = document.createElement("li");
      items.set(step.id, item);
      const stepKey = effectKey({ entity: "step", id: step.id });
      const reference = parents.length ? undefined : comparison?.reference(step);
      const change = "change" in step ? step.change : undefined;
      const hasChange = change && changeControls?.has(stepKey);
      const source = openSource && "sourceNode" in view && view.sourceNode && view.path && "line" in step && step.line
        ? { node: view.sourceNode, path: view.path, line: step.line, label: step.label } : undefined;
      const origin = document.createElement(hasChange || reference !== undefined || source ? "button" : "div");
      origin.className = "task-step";
      const dot = document.createElement("span");
      dot.className = "map-dot";
      dot.setAttribute("aria-hidden", "true");
      dot.dataset.entry = String(step === view.steps[0]);
      nodes.set(step.id, dot);
      const label = document.createElement("strong");
      label.textContent = step.label;
      origin.append(dot, label);
      if (change) markChange(origin, change);
      if (origin instanceof HTMLButtonElement) {
        origin.type = "button";
        if (hasChange) changeControls?.bind(origin, stepKey);
        if (reference !== undefined) {
          origin.dataset.flowReference = reference;
          origin.dataset.flowStep = step.id;
          origin.addEventListener("click", () => comparison?.pick(reference, step.id, !source));
        }
        if (source) {
          origin.dataset.codeStep = JSON.stringify([...parents, step.id]);
          origin.setAttribute("aria-haspopup", "dialog");
          origin.addEventListener("click", () => openSource?.(source, origin));
        }
      }
      if (step.unresolved) {
        const notice = document.createElement("small");
        notice.textContent = step.unresolved;
        origin.append(notice);
      }
      const note = "note" in step ? step.note : undefined;
      for (const text of [...plannedStepNotes(step), ...(note ? [note] : [])]) {
        const note = document.createElement("small");
        note.textContent = text;
        origin.append(note);
      }
      item.append(origin);
      const next = outgoing.get(step.id);
      if (next?.length) {
        const branches = document.createElement("ul");
        branches.className = "task-branches";
        for (const link of next) {
          const branch = document.createElement("li");
          const linkKey = effectKey({ entity: "link", id: link.id });
          const edge = document.createElement(changeControls?.has(linkKey) ? "button" : "div");
          edge.className = "task-branch";
          const arrow = document.createElement("span");
          const relation = "kind" in link && link.kind ? detailRelationLabel[link.kind] : undefined;
          const description = [relation, link.condition].filter(Boolean).join(" / ");
          arrow.textContent = description ? `${description} →` : "→";
          const destination = document.createElement("strong");
          destination.textContent = stepById.get(link.to)?.label ?? link.to;
          edge.append(arrow, destination);
          if ("change" in link && link.change) markChange(edge, link.change);
          if (edge instanceof HTMLButtonElement) changeControls?.bind(edge, linkKey);
          edges.set(link, edge);
          branch.append(edge);
          branches.append(branch);
        }
        item.append(branches);
      }
      const implementation = "implementation" in step ? step.implementation : undefined;
      const planned = "detailFlow" in step && step.detailFlow ? detailsById.get(step.detailFlow) : undefined;
      const target = "targetLocation" in step ? step.targetLocation : undefined;
      if (implementation || planned || target) {
        const detail = document.createElement("details");
        detail.className = "task-detail";
        const ancestry = isPlan ? [...parents, step.id] : [...parents, step.id, step.label];
        const key = JSON.stringify(ancestry);
        detail.dataset.step = key;
        detail.open = expanded.has(key);
        detail.addEventListener("toggle", () => {
          if (drawings.get(list)?.observer === observer) {
            placeNodes(rows, items);
            paint();
          }
        });
        const disclosure = document.createElement("summary");
        disclosure.textContent = planned ? `${step.label} 상세` : implementation ? "함수 상세" : "계획 대상 상세";
        detail.append(disclosure);
        const evidence: (string | undefined)[] = [];
        if (implementation?.path) evidence.push(implementation.path);
        if (target) evidence.push(`작업 공간 ${target.workspace}`, target.file, "targetName" in step ? step.targetName : undefined);
        for (const text of evidence) {
          if (!text) continue;
          const line = document.createElement("small");
          line.textContent = text;
          detail.append(line);
        }
        if (implementation) appendFlow(implementation, ancestry);
        if (planned) {
          let mounted = false;
          const show = () => {
            if (!detail.open || mounted || drawings.get(list)?.observer !== observer) return;
            mounted = true;
            appendFlow(planned, [...ancestry, planned.id]);
          };
          if (detail.open) show();
          detail.addEventListener("toggle", show);
        }
        item.append(detail);

        function appendFlow(nested: TaskDiagram, path: string[]) {
          if (nested.summary) detail.append(paragraph(nested.summary));
          const wrapper = document.createElement("div");
          wrapper.className = "task-graph";
          const canvas = document.createElement("canvas");
          canvas.className = "task-graph-lines";
          canvas.setAttribute("aria-hidden", "true");
          const flow = document.createElement("ol");
          flow.className = "task-diagram";
          if (planned) flow.setAttribute("aria-label", disclosure.textContent!);
          wrapper.append(canvas, flow);
          render(flow, nested, path);
          detail.append(wrapper);
        }
      }
      return item;
    }));
    placeNodes(rows, items);
    const wrapper = container.parentElement!;
    const canvas = wrapper.querySelector<HTMLCanvasElement>(":scope > canvas")!;
    const links = Array.from(edges, ([{ from, to }, control]) => ({ from: nodes.get(from)!, to: nodes.get(to)!, control }));
    graphs.set(wrapper, { canvas, links });
    observer.observe(wrapper);
  }
}

function applyPublishedFlow(preview: PlanPreview, diagram: FlowDiagram, target: string): { preview: PlanPreview; missing: boolean } {
  const sourceSteps = new Map(diagram.steps.map(step => [step.id, step]));
  const sourceLinks = new Map(diagram.links.map(link => [link.id, link]));
  const stepReferences = new Map(preview.steps.map(({ id, sourceStep }) => [id, sourceStep]));
  let missing = false;
  const steps = preview.steps.map(step => {
    if (!step.sourceStep) return step;
    const source = step.sourceStep.target === target ? sourceSteps.get(step.sourceStep.id) : undefined;
    if (!source) { missing = true; return step; }
    return { ...step, label: step.labelOverride ? step.label : source.label };
  });
  const links = preview.links.map(link => {
    if (!link.sourceLink) return link;
    const source = link.sourceLink.target === target ? sourceLinks.get(link.sourceLink.id) : undefined;
    const from = stepReferences.get(link.from);
    const to = stepReferences.get(link.to);
    if (!source || from?.target !== target || to?.target !== target || source.from !== from.id || source.to !== to.id) {
      missing = true;
      return link;
    }
    return { ...link, condition: link.conditionOverride ? link.condition : source.condition };
  });
  return { preview: missing ? preview : { ...preview, steps, links }, missing };
}

function draw(key: string, selections: Map<string, string>, preview?: PlanPreview, comparison?: DiagramComparison): void {
  const content = get("task-preview-content");
  content.hidden = !preview;
  if (!preview) return;
  const list = get("task-flow");
  const previous = document.activeElement instanceof HTMLButtonElement && content.contains(document.activeElement)
    ? document.activeElement.dataset.selection : undefined;
  const controlGroups = new Map<string, Set<string>>();
  const buttons = new Map<HTMLButtonElement, string>();
  for (const { id, effects } of preview.changes) {
    for (const effect of effects) {
      const key = effectKey(effect);
      const group = controlGroups.get(key) ?? new Set<string>();
      group.add(id);
      controlGroups.set(key, group);
    }
  }
  function highlight(): void {
    const selected = selections.get(key);
    const related = selected ? controlGroups.get(selected) : undefined;
    for (const [button, key] of buttons) {
      button.setAttribute("aria-pressed", String(key === selected));
      button.dataset.highlighted = String(Boolean(related && [...controlGroups.get(key)!].some(id => related.has(id))));
    }
  }
  function bind(button: HTMLButtonElement, item: string): void {
    button.type = "button";
    button.dataset.selection = item;
    buttons.set(button, item);
    button.addEventListener("click", () => {
      if (selections.get(key) === item) selections.delete(key);
      else selections.set(key, item);
      highlight();
    });
  }
  drawDiagram(list, preview, key, { has: item => controlGroups.has(item), bind }, comparison);
  const removed = get("task-preview-removed");
  removed.hidden = !preview.removed.length;
  removed.replaceChildren(...preview.removed.map(effect => {
    const item = document.createElement("li");
    const control = document.createElement("button");
    control.textContent = effect.label;
    markChange(control, "remove");
    bind(control, effectKey(effect));
    item.append(control);
    return item;
  }));
  if (previous) Array.from(buttons).find(([, item]) => item === previous)?.[0].focus({ preventScroll: true });
  if (![...buttons.values()].includes(selections.get(key) ?? "")) selections.delete(key);
  content.onkeydown = (event) => {
    if (event.key === "Escape" && selections.delete(key)) highlight();
  };
  highlight();
}

export function showTaskPreviews(
  events: EventTarget, selectChat: (task?: TaskItem, reviewedPlan?: string) => void, graphFetch: (path: string, init?: RequestInit) => Promise<Response>,
  flowView: string, codeWindow: { open: (target: TaskSourceTarget) => void; close: () => void },
): (names: Map<string, string>) => void {
  const navigation = get("task-list");
  const phases = get("task-phases");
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
  const plannedPanel = get("task-planned-panel");
  const alternativesPanel = get("task-review-alternatives");
  const alternativeTables = get("task-review-alternative-tables");
  const currentPanel = get("task-current-panel");
  const flowViews = get("task-flow-views");
  const showPlanned = get<HTMLButtonElement>("show-planned-flow");
  const showCurrent = get<HTMLButtonElement>("show-current-flow");
  const chatEnabled = get("workspace").dataset.chatEnabled === "true";
  const approvalPanel = get("task-preparation");
  const approvalTargets = get("task-preparation-targets");
  const approve = get<HTMLButtonElement>("approve-implementation");
  const preparationMessage = get("task-preparation-status");
  const preparationSpinner = get("task-preparation-spinner");
  let catalog: TaskList = { tasks: [], revision: 0 };
  let repositoryNames = new Map<string, string>();
  let selected: (TaskItem & { phase?: string }) | undefined;
  let listRequest = 0;
  let previewRequest = 0;
  let flowRequest = 0;
  let selectionRevision = 0;
  let selectionPending = false;
  let flowConnected = false;
  let reviewedPlan: string | undefined;
  let preparationRequest = 0;
  let preparation: WorkspacePreparationView | undefined;
  let preparationError: string | undefined;
  const sendingApprovals = new Set<string>();
  let current: CurrentFlowView = { location: null };
  let restoringCurrent: CurrentFlowView | undefined;
  const showingCurrentFor = new Set<string>();
  const pendingModes = new Map<string, boolean>();
  const lastPhaseFor = new Map<string, string>();
  const cache = new Map<string, Pick<TaskPreview, "preview" | "review">>();
  const planSelections = new Map<string, string>();
  let drawn: { key: string; preview?: PlanPreview; diagram?: FlowDiagram; missing?: boolean;
    comparison?: { scope: string; references: Set<string> } } | undefined;
  let comparedNode: { scope: string; reference: string; plannedStep?: string } | undefined;
  let revealComparison: "planned" | "current" | undefined;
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

  function highlightComparedNode(): void {
    const active = comparedNode?.scope === drawn?.comparison?.scope ? comparedNode : undefined;
    for (const panel of [plannedPanel, currentPanel]) {
      const nodes = Array.from(panel.querySelectorAll<HTMLElement>("[data-flow-reference]"));
      const match = new Set(nodes.filter(node => active && active.reference === node.dataset.flowReference &&
        (panel === currentPanel || active.plannedStep === undefined || active.plannedStep === node.dataset.flowStep)));
      for (const node of nodes) {
        node.dataset.compared = String(match.has(node));
        if (match.size === 1 && match.has(node)) node.setAttribute("aria-current", "true");
        else node.removeAttribute("aria-current");
      }
    }
  }

  function comparisonFor(scope: string, reference: DiagramComparison["reference"], planned = false): DiagramComparison {
    return { reference, pick(id, step, toggle) {
      const same = comparedNode?.scope === scope && comparedNode.reference === id && (!planned || comparedNode.plannedStep === step);
      if (same && !toggle) return;
      comparedNode = same ? undefined : { scope, reference: id, plannedStep: planned ? step : undefined };
      highlightComparedNode();
    } };
  }

  function revealComparedNode(view: "planned" | "current", panel: HTMLElement): void {
    if (revealComparison !== view) return;
    revealComparison = undefined;
    const node = panel.querySelector<HTMLElement>("[data-compared='true'][aria-current='true']");
    if (!node) return;
    const area = map.getBoundingClientRect();
    const top = Math.max(area.top, flowViews.getBoundingClientRect().bottom) + 12;
    const bottom = area.bottom - 12;
    const rect = node.getBoundingClientRect();
    const branches = node.parentElement?.querySelector(":scope > .task-branches")?.getBoundingClientRect();
    const end = branches && branches.bottom - rect.top <= bottom - top ? branches.bottom : rect.bottom;
    if (rect.top < top) map.scrollTop -= top - rect.top;
    else if (end > bottom) map.scrollTop += end - bottom;
  }

  function showPlannedGraph(): void {
    if (!selected) return;
    const key = JSON.stringify([selected.key, selected.id, selected.phase]);
    const preview = cache.get(key)?.preview ?? undefined;
    const start = preview?.currentFlowStart;
    const location = current.location;
    const diagram = start?.previewSource && location && location.task === selected.id && start.basis === current.basis &&
      location.workspace === start.workspace && location.file === start.file && location.declaration === start.declaration
      ? current.diagram : undefined;
    if (key !== drawn?.key || preview !== drawn.preview || diagram !== drawn.diagram) {
      const joined = preview && diagram && start?.previewSource && applyPublishedFlow(preview, diagram, start.previewSource);
      const comparison = joined && !joined.missing ? {
        scope: JSON.stringify([key, start?.basis, location]),
        references: new Set(joined.preview.steps.flatMap(step => step.sourceStep ? [step.sourceStep.id] : [])),
      } : undefined;
      const selector = comparison && comparisonFor(comparison.scope,
        step => "sourceStep" in step ? step.sourceStep?.id : undefined, true);
      draw(key, planSelections, joined ? joined.preview : preview, selector);
      drawn = { key, preview, diagram, missing: joined ? joined.missing : undefined, comparison };
      highlightComparedNode();
    }
    get("task-plan-basis").textContent = drawn.missing
      ? "계획에서 지정한 일부 코드 흐름을 연결할 수 없습니다. 작업 대화에서 해당 계획을 확인해 주세요."
      : current.unavailable || start?.previewSource && !current.compare ? current.error ?? "" : "";
    get("task-plan-basis-spinner").hidden = !(start?.previewSource && current.pending && !current.compare && !diagram);
  }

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
    approve.disabled = Boolean(!flowConnected || preparing || !reviewedPlan || preparation?.planVersion !== reviewedPlan);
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
    const entry = cache.get(JSON.stringify([task.key, task.id, task.phase]));
    const review = task.hasReview ? entry?.review : undefined;
    get("task-review").hidden = !review;
    if (!task.hasReview) {
      showPlannedGraph();
      return;
    }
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

  function currentView(): void {
    const task = selected;
    const canCompare = task?.canCompareCurrent === true;
    const hasWorkspace = Boolean(task?.repositoryIds?.length);
    const sameTask = hasWorkspace && current.location && task?.id === current.location.task;
    const diagram = sameTask ? current.diagram : undefined;
    const waiting = canCompare && current.compare && current.pending && !diagram;
    const active = canCompare && current.compare && !waiting && !current.unavailable;
    const focus = document.activeElement;
    flowViews.hidden = !canCompare;
    currentPanel.hidden = !active;
    plannedPanel.hidden = Boolean(active);
    get("task-current-wait").hidden = !waiting;
    showPlanned.setAttribute("aria-pressed", String(!active));
    showCurrent.setAttribute("aria-pressed", String(active));
    get("flow-location-error").textContent = canCompare && !current.location ? current.error ?? "" : "";
    showPlan();
    if (!canCompare && (flowViews.contains(focus) || currentPanel.contains(focus))) {
      plannedPanel.focus({ preventScroll: true });
    }
    if (!active) {
      codeWindow.close();
      if (!waiting && (current.unavailable || !current.pending)) {
        if (revealComparison === "current" && current.unavailable) revealComparison = undefined;
        revealComparedNode("planned", plannedPanel);
      }
      return;
    }
    const message = get("task-current-message");
    message.hidden = Boolean(sameTask);
    message.textContent = hasWorkspace
      ? "작업 대화에서 그래프 표시를 요청해 주세요."
      : "작업 대화에서 계획에 비교할 저장소와 기준 코드를 연결해 달라고 요청해 주세요.";
    get("task-current-spinner").hidden = !(sameTask && current.pending);
    get("task-current-error").textContent = sameTask && current.error
      ? `${diagram ? "마지막 유효 흐름을 표시합니다. " : ""}${current.error}` : "";
    const summary = get("task-current-summary");
    summary.textContent = diagram?.summary ?? "";
    summary.hidden = !diagram?.summary;
    const list = get("task-current-flow");
    list.parentElement!.hidden = !diagram;
    if (diagram) {
      const match = drawn?.comparison;
      const comparison = match && comparisonFor(match.scope, step => match.references.has(step.id) ? step.id : undefined);
      const publication = current.source;
      const openSource = publication && ((location: FlowSourceLocation, trigger: HTMLButtonElement) => {
        const key = trigger.dataset.codeStep;
        codeWindow.open({ ...location, ...publication, focus() {
          const button = Array.from(list.querySelectorAll<HTMLButtonElement>("[data-code-step]"))
            .find(node => node.dataset.codeStep === key);
          (button ?? showCurrent).focus({ preventScroll: true });
        } });
      });
      drawDiagram(list, diagram, JSON.stringify([selected?.key, current.location]), undefined, comparison, openSource);
      highlightComparedNode();
      revealComparedNode("current", currentPanel);
    }
    else {
      codeWindow.close();
      drawings.get(list)?.observer.disconnect();
      drawings.delete(list);
      list.replaceChildren();
    }
  }

  function acceptCurrent(result: CurrentFlowView): void {
    if (result.location && result.location.task !== selected?.id) return;
    if (restoringCurrent?.basis && result.basis === restoringCurrent.basis && result.pending && !result.diagram &&
        JSON.stringify(result.location) === JSON.stringify(restoringCurrent.location)) result.diagram = restoringCurrent.diagram;
    if (selected && result.compare) showingCurrentFor.add(taskViewKey(selected));
    if (current.source?.repository !== result.source?.repository || current.source?.publication !== result.source?.publication ||
        JSON.stringify(current.location) !== JSON.stringify(result.location)) codeWindow.close();
    current = result;
    if (!result.pending) restoringCurrent = undefined;
    currentView();
  }

  function flowFailed(): void {
    current = { ...current, pending: false, error: "현재 흐름 응답을 확인할 수 없습니다. World Map 주소를 확인해 주세요." };
    currentView();
  }

  async function refreshCurrent(): Promise<void> {
    if (!flowConnected || selectionPending || !selected) return;
    const number = ++flowRequest;
    try {
      const result = await getJson<CurrentFlowView>(`/api/current-flow?view=${flowView}`);
      if (number !== flowRequest) return;
      acceptCurrent(result);
    } catch {
      if (number === flowRequest) flowFailed();
    }
  }

  async function selectCurrent(compare?: boolean): Promise<void> {
    if (!flowConnected) return;
    const revision = ++selectionRevision;
    const key = selected && taskViewKey(selected);
    const mode = key ? pendingModes.get(key) ?? compare : compare;
    flowRequest++;
    selectionPending = true;
    try {
      const response = await graphFetch("/api/current-flow", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ view: flowView, revision, task: selected?.id ?? null, phase: selected?.phase, compare: mode }),
      });
      if (!response.ok) throw new Error();
      const result = await response.json() as CurrentFlowView;
      if (revision === selectionRevision) {
        if (key && pendingModes.get(key) === mode) pendingModes.delete(key);
        acceptCurrent(result);
      }
    } catch {
      if (revision === selectionRevision) flowFailed();
    } finally {
      if (revision === selectionRevision) {
        selectionPending = false;
        void refreshCurrent();
      }
    }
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
            open(task, lastPhaseFor.get(taskViewKey(task)));
            events.dispatchEvent(new CustomEvent<TaskItem>("task-selected", { detail: task }));
          });
        row.className = "sidebar-tree-item";
        row.title = task.title;
        item.append(row);
        list.append(item);
      }
      folder.append(heading, list);
      entry.append(folder);
      return entry;
    }));
  }

  function close(): void {
    codeWindow.close();
    selected = undefined;
    revealComparison = undefined;
    preparationRequest++;
    reviewedPlan = undefined;
    preparation = undefined;
    preparationError = undefined;
    current = { location: null };
    restoringCurrent = undefined;
    void selectCurrent();
    selectChat();
    previewRequest++;
    taskMap.hidden = back.hidden = true;
    base.hidden = false;
    map.setAttribute("aria-labelledby", "map-heading");
    listView();
    showCompletion();
  }

  function open(task: TaskItem, requested?: string): void {
    const phase = task.phases.find(({ id }) => id === requested) ?? task.phases[0];
    const changedTask = !selected || taskViewKey(task) !== taskViewKey(selected);
    const changedPhase = !changedTask && selected?.phase !== phase?.id;
    selected = { ...task, phase: phase?.id };
    reviewedPlan = undefined;
    if (changedTask) {
      preparationRequest++;
      preparation = undefined;
      preparationError = undefined;
    }
    showPreparation();
    void refreshPreparation();
    if (phase) lastPhaseFor.set(taskViewKey(task), phase.id);
    if (changedTask || changedPhase) {
      revealComparison = undefined;
      current = { location: null };
      restoringCurrent = undefined;
      if (changedPhase) pendingModes.delete(taskViewKey(task));
      void selectCurrent(changedPhase ? false : showingCurrentFor.has(taskViewKey(task)) ? true : undefined);
    }
    selectChat(task);
    const number = ++previewRequest;
    completionWindow.cancelDrag();
    base.hidden = true;
    taskMap.hidden = back.hidden = false;
    map.setAttribute("aria-labelledby", "task-title");
    get("task-title").textContent = task.title;
    taskMap.toggleAttribute("data-review", task.hasReview === true);
    get("task-title").classList.toggle("visually-hidden", !task.hasReview);
    plannedPanel.setAttribute("aria-label", task.hasReview ? "작업 계획" : "예정 흐름");
    phases.hidden = task.hasReview || task.phases.length < 2;
    replaceNavigation(phases, task.phases.map(({ id, title }) => button(title, id, phase?.id === id, () => {
      showingCurrentFor.delete(taskViewKey(task));
      open(task, id);
    })));
    listView();
    currentView();
    const key = JSON.stringify([task.key, task.id, phase?.id]);
    const showError = (message: string) => {
      notice.textContent = `${cache.has(key) ? "마지막 유효 미리보기를 표시합니다. " : ""}${message}`;
    };
    if (task.error) showError(task.error);
    else notice.textContent = "";
    spinner.hidden = !phase || Boolean(task.error);
    if (!phase || task.error) return;
    const params = new URLSearchParams({ task: task.key, phase: phase.id, revision: String(catalog.revision) });
    void getJson<TaskPreview>(`/api/task?${params}`).then((result) => {
      if (number !== previewRequest) return;
      spinner.hidden = true;
      if (result.stale) { void refresh(); return; }
      if (result.preview || result.review) {
        cache.set(key, result);
        showPlan();
        reviewedPlan = result.planVersion;
        if (task.hasReview) selectChat(task, reviewedPlan);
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
      const tasksByKey = new Map(data.tasks.map(task => [taskViewKey(task), task]));
      for (const key of showingCurrentFor) if (!tasksByKey.get(key)?.canCompareCurrent) showingCurrentFor.delete(key);
      for (const key of pendingModes.keys()) if (!tasksByKey.get(key)?.canCompareCurrent) pendingModes.delete(key);
      const valid = new Set(data.tasks.flatMap((task) => task.phases.map(({ id }) => JSON.stringify([task.key, task.id, id]))));
      for (const [key, phase] of lastPhaseFor) {
        if (!tasksByKey.get(key)?.phases.some(({ id }) => id === phase)) lastPhaseFor.delete(key);
      }
      for (const key of cache.keys()) if (!valid.has(key)) {
        cache.delete(key);
        planSelections.delete(key);
      }
      if (selected) {
        const task = data.tasks.find((task) => task.key === selected?.key);
        if (task) open(task, task.id === selected.id ? selected.phase : undefined);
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
  showPlanned.addEventListener("click", () => {
    revealComparison = comparedNode && comparedNode.scope === drawn?.comparison?.scope ? "planned" : undefined;
    if (selected) {
      const key = taskViewKey(selected);
      showingCurrentFor.delete(key);
      pendingModes.set(key, false);
    }
    current = { ...current, compare: false };
    currentView();
    void selectCurrent(false);
  });
  showCurrent.addEventListener("click", () => {
    revealComparison = comparedNode && comparedNode.scope === drawn?.comparison?.scope ? "current" : undefined;
    if (selected?.canCompareCurrent) {
      const key = taskViewKey(selected);
      showingCurrentFor.add(key);
      pendingModes.set(key, true);
    }
    void selectCurrent(true);
  });
  events.addEventListener("open", (event) => {
    flowConnected = true;
    if ((event as CustomEvent<{ restarted: boolean }>).detail.restarted && current.diagram) restoringCurrent = current;
    void refresh();
    if (selected) void selectCurrent(showingCurrentFor.has(taskViewKey(selected)) ? true : undefined);
  });
  events.addEventListener("error", () => {
    flowConnected = false;
    selectionRevision++;
    selectionPending = false;
    listRequest++;
    previewRequest++;
    flowRequest++;
    preparationRequest++;
    showPreparation();
    spinner.hidden = get("task-current-spinner").hidden = get("task-current-wait").hidden = true;
  });
  events.addEventListener("tasks", () => void refresh());
  events.addEventListener("task-preparation", (event) => {
    if (JSON.parse((event as MessageEvent<string>).data).task === selected?.id) void refreshPreparation();
  });
  events.addEventListener("current-flow", () => void refreshCurrent());
  return (names) => {
    if (names.size === repositoryNames.size && Array.from(names).every(([id, name]) => repositoryNames.get(id) === name)) return;
    repositoryNames = names;
    listView();
  };
}
