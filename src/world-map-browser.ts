import type { CodeNode, CodeRelation, GroupView } from "./graph.js";
import { flowIncludesFile, type FlowConnection, type ResolvedFlowGraph } from "./flow-graph.js";
import { buildFileTree, fileTree } from "./file-tree-browser.js";
import { overlapping, spreadMapItems, type MapArea, type MapPlacement } from "./map-spacing.js";
import { RepositoryOverview as MapCloud, fileScale, labelScale } from "./map-overview.js";

const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const regionOf = (path: string) => path.includes("/") ? path.split("/")[0] : "";
const pointKey = (repository: string, node: string) => JSON.stringify([repository, node]);
const folderKey = (repository: string, path: string) => JSON.stringify([repository, "folder", path]);
const parentPath = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const folderColumnGap = 224;
const folderRailOffset = (scale: number) => Math.max(16, Math.min(32, folderColumnGap * scale / 4));

interface Selection {
  overview?: boolean;
  repository: string;
  node: CodeNode;
  restoreSource?: boolean;
}

interface FolderSelection {
  repository: string;
  path: string;
}

interface Point {
  x: number;
  y: number;
}

interface OverviewScene {
  cloud: MapCloud;
  region: MapArea;
  cluster: HTMLElement;
  labels: { button: HTMLButtonElement; point: Point; width: number }[];
}

interface SpatialMarker {
  element: HTMLElement;
  placement: MapPlacement;
}

interface Camera extends Point {
  scale: number;
  sourceOffset?: number;
}

type RepositoryOverview = "wide" | "narrow";

interface CameraSnapshot extends Camera {
  overview?: { layout: RepositoryOverview; width: number; height: number };
}

interface FocusReturn {
  selection?: Selection;
  camera?: CameraSnapshot;
  automatic: CameraSnapshot;
  repositories: string;
  left: number;
  top: number;
}

interface Visit {
  folder?: FolderSelection;
  selection?: Selection;
  camera?: CameraSnapshot;
  beforeFocus?: FocusReturn;
}

function sameLocation(a: Visit, b: Visit): boolean {
  return a.folder?.repository === b.folder?.repository && a.folder?.path === b.folder?.path &&
    a.selection?.repository === b.selection?.repository && a.selection?.node.id === b.selection?.node.id;
}

interface MapLink {
  from: HTMLElement;
  to: HTMLElement;
  emphasis: boolean;
  arrow: boolean;
  folder?: boolean;
  callback?: boolean;
  kind?: FlowConnection["kind"];
  label?: string;
  bend?: number;
}

function quadraticLink(from: Point, to: Point, bend: number, foldback: boolean, folderList = false) {
  const dx = to.x - from.x, dy = to.y - from.y;
  const length = Math.hypot(dx, dy) || 1;
  const control = {
    x: folderList && Math.abs(dx) < 1 ? from.x - Math.max(18, 34 + bend) :
      (from.x + to.x) / 2 + (foldback ? Math.max(88, -dy * .14) : -dy * .14) - dy / length * bend,
    y: (from.y + to.y) / 2 + dx * .14 + dx / length * bend,
  };
  const angle = Math.atan2(to.y - control.y, to.x - control.x);
  return { control, angle, end: { x: to.x - Math.cos(angle) * 6, y: to.y - Math.sin(angle) * 6 } };
}

const callSpacing = 12;
type CallTrace = { points: Point[]; left: number; right: number; top: number; bottom: number };

function traceCall(from: Point, to: Point, bend: number, foldback: boolean, folderList: boolean): CallTrace {
  const { control, end } = quadraticLink(from, to, bend, foldback, folderList);
  const points = Array.from({ length: 17 }, (_, index) => {
    const t = index / 16, s = 1 - t;
    return { x: s * s * from.x + 2 * s * t * control.x + t * t * end.x,
      y: s * s * from.y + 2 * s * t * control.y + t * t * end.y };
  });
  const xs = points.map(p => p.x), ys = points.map(p => p.y);
  return { points, left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
}

function coversCallCenter(trace: CallTrace, other: CallTrace): number {
  if (trace.right + callSpacing < other.left || other.right + callSpacing < trace.left ||
      trace.bottom + callSpacing < other.top || other.bottom + callSpacing < trace.top) return 0;
  let score = 0;
  // Shared endpoints naturally converge, so keep the middle of each line clickable.
  for (const index of [6, 8, 10]) {
    const point = trace.points[index];
    for (let i = 1; i < other.points.length; i++) {
      const a = other.points[i - 1], b = other.points[i];
      const x = point.x - a.x, y = point.y - a.y, dx = b.x - a.x, dy = b.y - a.y;
      const t = Math.max(0, Math.min(1, (x * dx + y * dy) / (dx * dx + dy * dy || 1)));
      if ((x - t * dx) ** 2 + (y - t * dy) ** 2 < callSpacing ** 2) {
        score += index === 8 ? 2 : 1;
        break;
      }
    }
  }
  return score;
}

function separatedCallBends(links: MapLink[], point: (element: HTMLElement) => Point,
  summarized: boolean, folderList: boolean): Map<MapLink, number> {
  const routed = new Map<MapLink, number>();
  const placed: CallTrace[] = [];
  const calls = links.filter(link => link.arrow && link.from !== link.to)
    .sort((a, b) => Number(b.emphasis) - Number(a.emphasis));
  if (!calls.length) return routed;
  const markerBounds = folderList ? [...new Set(links.flatMap(link => [link.from, link.to]))].flatMap(dot => {
    const button = dot.closest("button");
    if (!button || button.hasAttribute("data-map-hidden")) return [];
    const center = point(dot), bounds = dot.getBoundingClientRect();
    const x = bounds.left + bounds.width / 2 - center.x, y = bounds.top + bounds.height / 2 - center.y;
    return [button, ...button.querySelectorAll(".map-label")].map(element => {
      const rect = element.getBoundingClientRect();
      return { left: rect.left - x, right: rect.right - x, top: rect.top - y, bottom: rect.bottom - y };
    });
  }) : [];
  for (const link of calls) {
    const from = point(link.from), to = point(link.to);
    if (Math.hypot(to.x - from.x, to.y - from.y) < 1) continue;
    const foldback = Boolean(summarized && link.label && Math.abs(to.x - from.x) < 1 && to.y < from.y);
    const bend = link.bend ?? 0;
    const score = (trace: CallTrace) => placed.reduce((sum, other) =>
      sum + coversCallCenter(trace, other) + coversCallCenter(other, trace), 0) +
      [6, 8, 10].reduce((sum, index) => {
        const { x, y } = trace.points[index];
        return markerBounds.some(rect => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) ?
          sum + (index === 8 ? 12 : 3) : sum;
      }, 0);
    let best = { bend, trace: traceCall(from, to, bend, foldback, folderList), score: 0 };
    best.score = score(best.trace);
    for (const offset of [-28, 28, -48, 48, -72, 72, -96, 96]) {
      if (!best.score) break;
      const candidate = traceCall(from, to, bend + offset, foldback, folderList);
      const candidateScore = score(candidate);
      if (candidateScore < best.score) best = { bend: bend + offset, trace: candidate, score: candidateScore };
    }
    placed.push(best.trace);
    routed.set(link, best.bend);
  }
  return routed;
}

interface RepositoryLayout {
  center: Point;
  color: number;
  files: Map<string, number>;
  nextFile: number;
  symbols: Map<string, Map<string, number>>;
}

function spaceStars() {
  let seed = 7927;
  const sample = () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  return Array.from({ length: 136 }, () => ({ x: sample(), y: sample(), light: sample() }));
}

function ringPoint(index: number, firstCount: number, radius: number, gap: number, start: number): Point {
  let ring = 1;
  while (index >= ring * firstCount) {
    index -= ring * firstCount;
    ring++;
  }
  const angle = start + Math.PI * 2 * index / (ring * firstCount);
  const distance = radius + (ring - 1) * gap;
  return { x: Math.cos(angle) * distance, y: Math.sin(angle) * distance };
}

function position(element: HTMLElement, point: Point, leftLabel = false): void {
  element.classList.add("map-position");
  element.style.left = `${point.x}px`;
  element.style.top = `${point.y}px`;
  element.dataset.labelSide = leftLabel ? "left" : "right";
}

function mapLabel(text: string): HTMLSpanElement {
  const label = document.createElement("span");
  label.className = "map-label";
  label.textContent = text;
  return label;
}

export function showWorldMap(onSelect: (selection?: Selection, trigger?: HTMLButtonElement, reason?: "history" | "refresh") => void,
  onResize: () => void) {
  const map = get("world-map");
  const stage = get("map-stage");
  const layer = get("map-nodes");
  const canvas = get<HTMLCanvasElement>("map-edges");
  const zoomIn = get<HTMLButtonElement>("zoom-map-in");
  const zoomOut = get<HTMLButtonElement>("zoom-map-out");
  const back = get<HTMLButtonElement>("map-back");
  const forward = get<HTMLButtonElement>("map-forward");
  const relationList = get("map-relations");
  const folderPath = get("map-folder-path");
  const flowCaption = get("map-flow-caption");
  const flowTitle = get("map-flow-title");
  const flowBoundary = get("map-flow-boundary");
  const scroll = get("base-map").parentElement!;
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const stars = spaceStars();
  const skyCanvas = document.createElement("canvas");
  skyCanvas.width = 0;
  let view: GroupView = { repositories: [], connections: [] };
  let names = new Map<string, string>();
  let flow: ResolvedFlowGraph | undefined;
  let selection: Selection | undefined;
  let folder: FolderSelection | undefined;
  let beforeFlow: { folder?: FolderSelection; selection?: Selection; camera?: CameraSnapshot } | undefined;
  let flowTrees = new Map<string, ReturnType<typeof buildFileTree>>();
  let beforeFocus: FocusReturn | undefined;
  const visits: Visit[] = [{}];
  let visitIndex = 0;
  let points = new Map<string, HTMLButtonElement>();
  let links: MapLink[] = [];
  let routeScale: number | undefined;
  let routedBends = new Map<MapLink, number>();
  let pulseStart: number | undefined;
  const overviewFiles = new Map<string, string[]>();
  const layouts = new Map<string, RepositoryLayout>();
  let nextRepository = 0;
  let overviewPoints: Point[] = [];
  let folderPoints: Point[] = [];
  let visiblePoints: Point[] = [];
  let focusPoints: Point[] = [];
  let focusedMarkers: HTMLElement[] = [];
  let automaticPoints: Point[] = [];
  let overviewRepositories = "";
  let overviewColumns = 0;
  let folderColumns = 1;
  let repositoryOverview: RepositoryOverview | undefined;
  let repositoryOverviewSize = { width: 0, height: 0 };
  let spatialMarkers: SpatialMarker[] = [];
  let denseFolder = false;
  let spatialLayout: { key: string; positions: Map<string, MapPlacement> } | undefined;
  let frame = 0;
  let camera: Camera | undefined;
  let movement: { from: Camera; to?: Camera; start: number; zoom: boolean; drawnAt?: number } | undefined;
  let drag: { pointer: number; x: number; y: number; camera: Camera; hit?: ReturnType<typeof pickOverview>; moved: boolean } | undefined;
  const clouds = new Map<string, MapCloud>();
  let folderCloud: MapCloud | undefined;
  let compactLabels: boolean | undefined;
  let overview: OverviewScene[] = [];
  let manualLinks: { from: Point; to: Point; emphasis: boolean }[] = [];
  let pointer: PointerEvent | undefined;
  const labelWidths = new Map<string, number>();
  let hiddenAt: number | undefined;
  let hiddenTime = 0;

  function entry(repository: string | undefined) {
    return view.repositories.find(item => item.repository.id === repository);
  }

  function repositoryLayoutKey(): string {
    return JSON.stringify(view.repositories.map(({ repository, graph }) => [repository.id, Boolean(graph)]));
  }

  function layoutFor(repository: string): RepositoryLayout {
    let layout = layouts.get(repository);
    if (!layout) {
      const index = nextRepository++;
      const center = index === 0 ? { x: 0, y: 0 } : ringPoint(index - 1, 6, 420, 420, -Math.PI / 7);
      layout = { center, color: index % 6, files: new Map(), nextFile: 0, symbols: new Map() };
      layouts.set(repository, layout);
    }
    return layout;
  }

  function filePoint(layout: RepositoryLayout, path: string): Point {
    let index = layout.files.get(path);
    if (index === undefined) {
      index = layout.nextFile++;
      layout.files.set(path, index);
    }
    const offset = ringPoint(index, 6, 108, 105, -Math.PI * .76);
    return { x: layout.center.x + offset.x, y: layout.center.y + offset.y };
  }

  function symbolPoint(layout: RepositoryLayout, node: CodeNode, file: Point): Point {
    const slots = layout.symbols.get(node.path) ?? new Map();
    layout.symbols.set(node.path, slots);
    let index = slots.get(node.id);
    if (index === undefined) {
      index = slots.size;
      slots.set(node.id, index);
    }
    const direction = Math.atan2(file.y - layout.center.y, file.x - layout.center.x);
    const offset = ringPoint(index, 7, 62, 74, direction);
    return { x: file.x + offset.x, y: file.y + offset.y };
  }

  function fit(points: Point[], maximum = 1.12): Camera {
    if (!points.length) return { x: 0, y: 0, scale: 1 };
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    for (const point of points) {
      left = Math.min(left, point.x);
      right = Math.max(right, point.x);
      top = Math.min(top, point.y);
      bottom = Math.max(bottom, point.y);
    }
    // 전체 맞춤에서 가장자리의 노드와 이름 주위에 여백을 둔다.
    const scale = Math.min(maximum, Math.max(40, stage.clientWidth - 242) / Math.max(1, right - left),
      Math.max(40, stage.clientHeight - 184) / Math.max(1, bottom - top));
    return { x: -(left + right) * scale / 2, y: -(top + bottom) * scale / 2, scale };
  }

  function automaticCamera(): Camera {
    if (repositoryOverview) return { x: -stage.clientWidth / 2, y: -stage.clientHeight / 2, scale: 1 };
    return fit(flow ? visiblePoints : visibleFolder() ? folderPoints : automaticPoints);
  }

  function currentCamera(): Camera {
    return camera ?? automaticCamera();
  }

  function overviewLayout(width: number): RepositoryOverview {
    return width >= 760 ? "wide" : "narrow";
  }

  function cameraSnapshot(current: Camera): CameraSnapshot {
    return repositoryOverview ? { ...current, overview: { layout: repositoryOverview, ...repositoryOverviewSize } } : current;
  }

  function restoreCamera(snapshot: CameraSnapshot | undefined): Camera | undefined {
    const overview = snapshot?.overview;
    if (!overview || !snapshot) return snapshot;
    if (overview.layout !== overviewLayout(stage.clientWidth)) return;
    return {
      x: snapshot.x + (overview.width - stage.clientWidth) / 2,
      y: snapshot.y + (overview.height - stage.clientHeight) / 2,
      scale: snapshot.scale,
      sourceOffset: snapshot.sourceOffset,
    };
  }

  function visibleFolder(): FolderSelection | undefined {
    if ((flow && flow.layout !== "hierarchy") || !folder) return;
    if (!selection) return folder;
    if (selection.repository !== folder.repository) return;
    if (parentPath(selection.node.path) === folder.path) return folder;
    if (selection.overview && (!folder.path || selection.node.path.startsWith(folder.path + "/"))) return folder;
  }

  function markerPoint(element: HTMLElement): Point {
    if (spatialMarkers.length) element = element.closest<HTMLElement>(".map-position") ?? element;
    if (!repositoryOverview || spatialMarkers.length) return { x: Number.parseFloat(element.style.left), y: Number.parseFloat(element.style.top) };
    const layerBounds = layer.getBoundingClientRect();
    const marker = element.getBoundingClientRect();
    const scale = layerBounds.width / layer.offsetWidth || 1;
    return {
      x: (marker.left + marker.width / 2 - layerBounds.left) / scale,
      y: (marker.top + marker.height / 2 - layerBounds.top) / scale,
    };
  }

  function minimumScale(): number {
    return Math.min(.25, fit(visiblePoints).scale);
  }

  function positionSpatialMarkers(cloud?: MapCloud, occupied: MapArea[] = []): void {
    if (!spatialMarkers.length) return;
    const { x, y, scale } = currentCamera();
    const { width, height } = repositoryOverviewSize;
    const dx = width / 2 + x, dy = height / 2 + y;
    const narrow = repositoryOverview === "narrow";
    if (!folderPath.hidden) {
      const stageBounds = stage.getBoundingClientRect();
      const pathBounds = folderPath.getBoundingClientRect();
      occupied.push({ x: pathBounds.left - stageBounds.left - 3, y: pathBounds.top - stageBounds.top - 3,
        width: pathBounds.width + 6, height: pathBounds.height + 6 });
    }
    const limit = denseFolder ? (scale > 1.24 ? narrow ? 7 : 12 : narrow ? 4 : 7) : Infinity;
    let shownFiles = 0;
    for (const { element, placement } of spatialMarkers) {
      const { area } = placement;
      const group = cloud?.groups.get(element.dataset.path ?? "");
      const px = group ? group.screen.x : placement.x * scale + dx;
      const py = group ? group.screen.y : placement.y * scale + dy;
      if (group) {
        element.style.setProperty("--map-drift-x", `${px - placement.x * scale - dx}px`);
        element.style.setProperty("--map-drift-y", `${py - placement.y * scale - dy}px`);
      }
      const onscreen = { ...area,
        x: px + area.x - placement.x,
        y: py + area.y - placement.y,
      };
      const selected = element.getAttribute("aria-pressed") === "true";
      const file = element.dataset.kind === "file";
      const heading = element.tagName === "H2";
      const fits = onscreen.x >= 2 && onscreen.x + onscreen.width <= width - 2 &&
        onscreen.y >= 76 && onscreen.y + onscreen.height <= height - (narrow && denseFolder ? 104 : 56);
      const show = selected || ((heading || fits) && (!file || shownFiles < limit) &&
        !occupied.some(other => overlapping(onscreen, other)));
      element.toggleAttribute("data-map-hidden", heading && !show);
      element.toggleAttribute("data-label-hidden", !heading && !show);
      if (show) {
        occupied.push(onscreen);
        if (file) shownFiles++;
      }
    }
  }

  function positionCamera(): void {
    const { x, y, scale } = currentCamera();
    layer.style.transform = `translate(${stage.clientWidth / 2 + x}px, ${stage.clientHeight / 2 + y}px) scale(${scale})`;
    layer.style.setProperty("--map-marker-scale", String(1 / scale));
    layer.style.setProperty("--map-column-label-width", `${Math.max(24, folderColumnGap * scale - folderRailOffset(scale) - 24)}px`);
    zoomIn.disabled = scale >= maximumScale();
    zoomOut.disabled = scale <= minimumScale();
    if (!layer.hasAttribute("data-folder-graph")) positionSpatialMarkers();
  }

  function applyCamera(): void {
    positionCamera();
    paint();
  }

  function animateCamera(from: Camera, to?: Camera, zoom = false): void {
    const target = to ?? automaticCamera();
    if (reducedMotion.matches || (from.x === target.x && from.y === target.y && from.scale === target.scale)) {
      movement = undefined;
      camera = to;
    } else {
      // 트랙패드가 매 프레임 입력을 보내도 직전 화면 이후의 시간을 반영한다.
      const start = zoom && movement?.zoom ? movement.drawnAt ?? movement.start : performance.now();
      movement = { from, to, start, zoom };
      camera = from;
    }
    applyCamera();
  }

  function moveToFocus(from: Camera): void {
    const target = fit(focusPoints, 2);
    animateCamera(from, repositoryOverview && target.scale < 1 ?
      { x: target.x / target.scale, y: target.y / target.scale, scale: 1 } : target);
    if (!get("base-map").hidden) stage.scrollIntoView({ block: "nearest", behavior: "instant" });
  }

  function maximumScale(): number {
    return overview.length ? 24 : 3;
  }

  function zoom(factor: number, anchor?: Point): void {
    const from = currentCamera();
    // 연속 입력은 화면에 보이는 중간 배율이 아니라 직전 입력의 목표 배율에 더한다.
    const current = movement?.zoom && movement.to ? movement.to : from;
    const scale = Math.max(minimumScale(), Math.min(maximumScale(), current.scale * factor));
    if (scale === current.scale) return;
    const ratio = scale / from.scale;
    const origin = anchor ?? (repositoryOverview && !spatialMarkers.length && !overview.length ?
      { x: -stage.clientWidth / 2, y: -stage.clientHeight / 2 } : { x: 0, y: 0 });
    animateCamera(from, {
      x: origin.x + (from.x - origin.x) * ratio,
      y: origin.y + (from.y - origin.y) * ratio,
      scale,
      sourceOffset: (from.sourceOffset ?? 0) * ratio,
    }, true);
  }

  function paint(): void {
    if (!frame) frame = requestAnimationFrame(draw);
  }

  function pickOverview(event: PointerEvent) {
    const bounds = stage.getBoundingClientRect();
    const point = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
    let result: { repository: string; node: CodeNode; publication?: string } | undefined;
    let best = 6;
    for (const { cloud } of overview) {
      const hit = cloud.pick(point, best);
      if (!hit) continue;
      best = hit.distance;
      result = { repository: cloud.repository, node: hit.node, publication: entry(cloud.repository)?.publication };
    }
    return result;
  }

  function overviewButton(scene: OverviewScene, node: CodeNode): HTMLButtonElement {
    const key = pointKey(scene.cloud.repository, node.id);
    const old = points.get(key);
    if (old) return old;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "map-point map-position";
    button.dataset.point = key;
    button.dataset.node = node.id;
    button.setAttribute("data-overview-label", "");
    button.dataset.kind = node.kind;
    button.dataset.path = node.path;
    button.title = `${node.label} / ${node.path}:${node.line}`;
    button.setAttribute("aria-pressed", String(selection?.repository === scene.cloud.repository && selection.node.id === node.id));
    button.setAttribute("aria-haspopup", "dialog");
    button.setAttribute("aria-label", node.label);
    button.append(mapLabel(node.label));
    button.addEventListener("click", () => select(scene.cloud.repository, node.id, node, false, true));
    points.set(key, button);
    scene.cluster.append(button);
    return button;
  }

  function drawManualLinks(ctx: CanvasRenderingContext2D): void {
    if (!manualLinks.length) return;
    ctx.save();
    ctx.strokeStyle = "#90e9d5";
    ctx.shadowColor = "#61e9cf";
    ctx.shadowBlur = 8;
    ctx.lineCap = "round";
    for (const { from, to, emphasis: selectedEndpoint } of manualLinks) {
      const { control, angle, end } = quadraticLink(from, to, 0, false);
      const emphasis = selection && selectedEndpoint;
      ctx.globalAlpha = emphasis ? 1 : selection ? .26 : .8;
      ctx.lineWidth = emphasis ? 2.3 : 1.6;
      ctx.beginPath();
      ctx.moveTo(from.x, from.y);
      ctx.quadraticCurveTo(control.x, control.y, end.x, end.y);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(end.x - 8 * Math.cos(angle - .48), end.y - 8 * Math.sin(angle - .48));
      ctx.lineTo(end.x, end.y);
      ctx.lineTo(end.x - 8 * Math.cos(angle + .48), end.y - 8 * Math.sin(angle + .48));
      ctx.stroke();
      for (const point of [from, to]) {
        ctx.beginPath();
        ctx.arc(point.x, point.y, 5.5, 0, 2 * Math.PI);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  function drawOverview(ctx: CanvasRenderingContext2D, now: number): void {
    const camera = currentCamera();
    const origin = { x: stage.clientWidth / 2, y: stage.clientHeight / 2 };
    const occupied: MapArea[] = [];
    const used = new Set<string>();
    function place(button: HTMLButtonElement, point: Point, width: number, priority = false): boolean {
      const folder = button.dataset.kind === "folder";
      const direct = button.hasAttribute("data-direct-item");
      const above = folder && direct;
      const area = { x: point.x + (folder ? -width / 2 : 9) - 4, y: point.y - (above ? 29 : 12), width: width + 8, height: 24 };
      const hide = occupied.some(other => overlapping(area, other)) || (!priority &&
        (area.x < 0 || area.x + area.width > origin.x * 2 || area.y < 78 || area.y + area.height > origin.y * 2 - 56));
      const onScreen = point.x >= 0 && point.x <= origin.x * 2 && point.y >= 0 && point.y <= origin.y * 2;
      const keepPoint = direct && onScreen;
      button.toggleAttribute("data-label-hidden", keepPoint && hide && !priority);
      button.toggleAttribute("data-map-hidden", !keepPoint && hide);
      if (hide && !keepPoint) return false;
      if (!hide) occupied.push(area);
      button.style.left = `${(point.x - origin.x - camera.x) / camera.scale}px`;
      button.style.top = `${(point.y - origin.y - camera.y) / camera.scale}px`;
      return true;
    }

    const live = layer.hasAttribute("data-live-overview");
    for (const { cloud, region } of overview) {
      cloud.project(region, camera, origin, now - hiddenTime, reducedMotion.matches);
      if (cloud.folder !== undefined && !live) positionSpatialMarkers(cloud, occupied);
      const selected = selection?.repository === cloud.repository ? selection.node.id : undefined;
      cloud.draw(ctx, camera.scale, selected);
    }
    drawManualLinks(ctx);
    if (!live && camera.scale < fileScale && !layer.querySelector("[data-overview-label]")) return;

    const hovered = pointer && !drag ? pickOverview(pointer) : undefined;
    ctx.font = "600 11px " + getComputedStyle(layer).getPropertyValue("--map-mono");
    function showNode(scene: OverviewScene, node: CodeNode, priority: boolean): void {
      const key = pointKey(scene.cloud.repository, node.id);
      if (used.has(key) || (!live && points.has(key) && !points.get(key)?.hasAttribute("data-overview-label"))) return;
      const marker = scene.cloud.markers.get(node.id);
      if (!marker || camera.scale < marker.minScale) return;
      const { screen } = marker;
      if (screen.x < 0 || screen.x > origin.x * 2 || screen.y < 0 || screen.y > origin.y * 2) return;
      let measured = labelWidths.get(node.label);
      if (measured === undefined) {
        measured = ctx.measureText(node.label).width + 12;
        labelWidths.set(node.label, measured);
      }
      const width = Math.min(priority ? 310 : 210, measured);
      const area = { x: screen.x + 5, y: screen.y - 12, width: width + 8, height: 24 };
      if (occupied.some(other => overlapping(area, other)) ||
        (!priority && (area.x + area.width > origin.x * 2 || area.y < 78 || area.y + area.height > origin.y * 2 - 56))) return;
      const button = overviewButton(scene, node);
      button.toggleAttribute("data-map-priority", priority);
      if (place(button, screen, width, priority)) used.add(key);
    }

    for (const scene of overview) {
      const { cloud } = scene;
      if (selection?.repository === cloud.repository) showNode(scene, selection.node, true);
      const focused = document.activeElement instanceof HTMLButtonElement && scene.cluster.contains(document.activeElement)
        ? document.activeElement : undefined;
      if (focused && focused.dataset.kind !== "folder") {
        const node = cloud.markers.get(focused.dataset.node!)?.node;
        if (node) showNode(scene, node, true);
      }
      if (hovered?.repository === cloud.repository && (cloud.folder !== undefined || camera.scale >= labelScale(hovered.node))) {
        showNode(scene, hovered.node, true);
      }
    }
    for (const { labels } of overview) {
      for (const { button, point, width } of labels) {
        if (used.has(button.dataset.point!)) continue;
        const priority = button.hasAttribute("data-direct-item") && button.matches(":hover, :focus-visible");
        place(button, point, width, priority);
        used.add(button.dataset.point!);
      }
    }
    if (camera.scale >= fileScale) {
      for (const scene of overview) {
        for (const { node } of scene.cloud.markers.values()) {
          if (camera.scale >= labelScale(node)) showNode(scene, node, false);
        }
      }
    }
    for (const [key, button] of points) {
      if (!button.hasAttribute("data-overview-label") || used.has(key)) continue;
      if (button.getAttribute("aria-pressed") === "true") {
        button.setAttribute("data-map-hidden", "");
        continue;
      }
      button.remove();
      points.delete(key);
    }
  }

  function drawStructureLinks(ctx: CanvasRenderingContext2D, bounds: DOMRect, point: (element: HTMLElement) => Point): void {
    const visible = (element: Element) => !element.closest("[data-map-hidden]");
    const structureLinks = links.filter(link => !link.arrow && visible(link.from) && visible(link.to));
    if (!structureLinks.length) return;
    const children = new Map<HTMLElement, MapLink[]>();
    const routes = new Path2D(), highlighted = new Path2D();
    ctx.save();
    ctx.lineWidth = 1.15;
    for (const link of structureLinks) {
      if (spatialMarkers.length || (!link.folder && !repositoryOverview)) {
        const from = point(link.from), to = point(link.to);
        const { control, end } = quadraticLink(from, to, 0, false);
        ctx.strokeStyle = link.emphasis ? "#b6d5ff" : "#64848d";
        ctx.globalAlpha = link.emphasis ? 1 : selection && !flow ? .23 : spatialMarkers.length ? .52 : 1;
        ctx.beginPath();
        ctx.moveTo(from.x, from.y);
        ctx.quadraticCurveTo(control.x, control.y, end.x, end.y);
        ctx.stroke();
        continue;
      }
      const siblings = children.get(link.from) ?? [];
      siblings.push(link);
      children.set(link.from, siblings);
    }

    const railOffset = folderRailOffset(currentCamera().scale);
    for (const [parent, siblings] of children) {
      const from = point(parent);
      const destinations = siblings.map(link => ({ ...point(link.to), emphasis: link.emphasis }));
      const columns = new Map<number, typeof destinations>();
      for (const destination of destinations) {
        const column = columns.get(destination.x) ?? [];
        column.push(destination);
        columns.set(destination.x, column);
      }
      const branched = repositoryOverview || folderColumns === 1 || columns.size < destinations.length;
      const firstRow = Math.min(...destinations.map(destination => destination.y));
      const junction = firstRow - Math.min(branched ? 22 : 54, (firstRow - from.y) / 2);
      routes.moveTo(from.x, from.y);
      routes.lineTo(from.x, junction);
      if (branched) {
        const rails = [...columns.keys()].map(x => x - railOffset);
        routes.moveTo(Math.min(from.x, ...rails), junction);
        routes.lineTo(Math.max(from.x, ...rails), junction);
        for (const [x, column] of columns) {
          const rail = x - railOffset;
          routes.moveTo(rail, junction);
          routes.lineTo(rail, Math.max(...column.map(destination => destination.y)));
          for (const destination of column) {
            const path = destination.emphasis ? highlighted : routes;
            path.moveTo(rail, destination.y);
            path.lineTo(destination.x, destination.y);
          }
        }
      } else {
        for (const destination of destinations) {
          const path = destination.emphasis ? highlighted : routes;
          path.moveTo(from.x, junction);
          path.quadraticCurveTo(destination.x, junction, destination.x, (junction + destination.y) / 2);
          path.lineTo(destination.x, destination.y);
        }
      }
    }
    ctx.strokeStyle = "#64848d";
    ctx.globalAlpha = selection && !flow ? .25 : 1;
    ctx.stroke(routes);
    ctx.strokeStyle = "#b6d5ff";
    ctx.globalAlpha = 1;
    ctx.stroke(highlighted);

    // 연결선은 표식과 이름 주위에 여백을 남긴다.
    ctx.globalCompositeOperation = "destination-out";
    ctx.fillStyle = "#000";
    for (const element of layer.querySelectorAll(".map-dot, .map-label")) {
      if (!visible(element)) continue;
      const rect = element.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      ctx.fillRect(rect.left - bounds.left - 2, rect.top - bounds.top - 2, rect.width + 4, rect.height + 4);
    }
    ctx.restore();
  }

  function draw(now: number): void {
    frame = 0;
    if (document.hidden) return;
    if (movement) {
      const { from, to, start, zoom } = movement;
      movement.drawnAt = now;
      const target = to ?? automaticCamera();
      const duration = zoom ? 180 : 320;
      const progress = reducedMotion.matches ? 1 : Math.min(1, Math.max(0, (now - start) / duration));
      const eased = zoom ? progress * (2 - progress) : progress ** 2 * (3 - 2 * progress);
      camera = progress === 1 ? to : { x: from.x + (target.x - from.x) * eased,
        y: from.y + (target.y - from.y) * eased, scale: from.scale + (target.scale - from.scale) * eased,
        sourceOffset: (from.sourceOffset ?? 0) + ((target.sourceOffset ?? 0) - (from.sourceOffset ?? 0)) * eased };
      if (progress === 1) movement = undefined;
      positionCamera();
    }
    const bounds = canvas.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const scale = Math.min(devicePixelRatio, 2, 8192 / Math.max(bounds.width, bounds.height));
    const width = Math.round(bounds.width * scale), height = Math.round(bounds.height * scale);
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, bounds.width, bounds.height);
    const centers = new Map<HTMLElement, Point>();
    const point = (element: HTMLElement): Point => {
      let center = centers.get(element);
      if (!center) {
        const rect = element.getBoundingClientRect();
        center = { x: rect.left + rect.width / 2 - bounds.left, y: rect.top + rect.height / 2 - bounds.top };
        centers.set(element, center);
      }
      return center;
    };
    if (!folderCloud && !layer.hasAttribute("data-live-overview")) drawStructureLinks(ctx, bounds, point);
    if (overview.length) drawOverview(ctx, now);
    // 화면 크기가 같으면 별의 위치와 밝기를 같은 픽셀로 유지한다.
    if (skyCanvas.width !== width || skyCanvas.height !== height) {
      skyCanvas.width = width;
      skyCanvas.height = height;
      const sky = skyCanvas.getContext("2d")!;
      sky.setTransform(scale, 0, 0, scale, 0, 0);
      const count = Math.min(stars.length, Math.round(25 + bounds.width * bounds.height / 8_000));
      sky.fillStyle = "#c8d7ff";
      for (let index = 0; index < count; index++) {
        const star = stars[index];
        const x = star.x * bounds.width, y = star.y * bounds.height;
        const size = .5 + star.light * 1.1;
        sky.globalAlpha = .13 + .48 * star.light ** 2;
        sky.fillRect(x, y, size, size);
        if (star.light > .97) {
          sky.globalAlpha = .16;
          sky.fillRect(x - 2, y + .35, size + 4, .55);
          sky.fillRect(x + .35, y - 2, .55, size + 4);
        }
      }
      sky.globalAlpha = 1;
    }
    ctx.save();
    ctx.resetTransform();
    ctx.drawImage(skyCanvas, 0, 0);
    ctx.restore();
    const progress = pulseStart === undefined || reducedMotion.matches ? 1 : Math.max(0, (now - pulseStart) / 740);
    let pulsing = false;
    const labels: { text: string; x: number; y: number }[] = [];
    const zoomScale = currentCamera().scale;
    const summarized = Boolean(flow?.presentation?.summarized);
    const folderList = layer.hasAttribute("data-spatial-folder");
    if (routeScale === undefined || (!movement && routeScale !== zoomScale)) {
      routeScale = zoomScale;
      routedBends = separatedCallBends(links, point, summarized, folderList);
    }
    for (const link of links) {
      if (!link.arrow) continue;
      const { from, to, emphasis, arrow, callback, kind, label } = link;
      if (from.closest("[data-map-hidden]") || to.closest("[data-map-hidden]")) continue;
      const fromPoint = point(from), toPoint = point(to);
      const { x, y } = fromPoint, { x: u, y: v } = toPoint;
      const dx = u - x, dy = v - y;
      const bend = routedBends.get(link) ?? link.bend ?? 0;
      const loop = from === to;
      const length = Math.hypot(dx, dy);
      if (!loop && length < 1) continue;
      const bendsBack = Boolean(summarized && label && Math.abs(dx) < 1 && dy < 0);
      const curve = quadraticLink(fromPoint, toPoint, bend, bendsBack, folderList);
      const { x: cx, y: cy } = curve.control;
      const besideList = loop && folderList;
      const loopDirection = from.closest<HTMLElement>(".map-position")?.dataset.labelSide === "left" ? 1 : -1;
      const loopIndex = bend / 30;
      const loopWidth = 34 + Math.floor(loopIndex / 3) * 24;
      const loopOffset = (loopIndex % 3 - 1) * 38;
      const loopStart = besideList ? { x: x + loopDirection * loopWidth, y: y + loopOffset - 18 } :
        { x: x - 40 - bend * 1.5, y: y - 36 - bend };
      const loopEnd = besideList ? { x: x + loopDirection * loopWidth, y: y + loopOffset + 18 } :
        { x: x + 38 + bend * 1.5, y: loopStart.y };
      const endX = loop ? x + (besideList ? loopDirection * 6 : 4) : curve.end.x;
      const endY = loop ? y + (besideList ? 4 : -4) : curve.end.y;
      const angle = loop ? Math.atan2(endY - loopEnd.y, endX - loopEnd.x) : curve.angle;
      ctx.strokeStyle = kind === "response" ? "#89d8c8" :
        emphasis ? "#b6d5ff" : arrow ? "#7898c7" : "#4e6388";
      ctx.lineWidth = emphasis ? 1.65 : 1.15;
      ctx.globalAlpha = selection && !flow && !emphasis ? .22 : 1;
      ctx.beginPath();
      ctx.moveTo(x, y);
      if (loop) ctx.bezierCurveTo(loopStart.x, loopStart.y, loopEnd.x, loopEnd.y, endX, endY);
      else ctx.quadraticCurveTo(cx, cy, endX, endY);
      if (callback || kind === "response") ctx.setLineDash([5, 4]);
      ctx.stroke();
      ctx.setLineDash([]);
      if (arrow) {
        ctx.beginPath();
        ctx.moveTo(endX - 7 * Math.cos(angle - .45), endY - 7 * Math.sin(angle - .45));
        ctx.lineTo(endX, endY);
        ctx.lineTo(endX - 7 * Math.cos(angle + .45), endY - 7 * Math.sin(angle + .45));
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
      if (label) {
        const length = Math.hypot(dx, dy) || 1;
        labels.push({ text: label, x: loop ? x : (x + 2 * cx + u) / 4 - dy / length * 12,
          y: loop ? y - 34 : (y + 2 * cy + v) / 4 + dx / length * 12 });
      }
      if (progress < 1 && emphasis && arrow) {
        const start = 1 - progress;
        const weights = loop ? [start ** 3, 3 * start ** 2 * progress, 3 * start * progress ** 2, progress ** 3] :
          [start ** 2, 2 * start * progress, 0, progress ** 2];
        const [fromWeight, firstControl, secondControl, toWeight] = weights;
        const px = fromWeight * x + firstControl * (loop ? loopStart.x : cx) + secondControl * loopEnd.x + toWeight * endX;
        const py = fromWeight * y + firstControl * (loop ? loopStart.y : cy) + secondControl * loopEnd.y + toWeight * endY;
        ctx.beginPath();
        ctx.arc(px, py, 2.7, 0, Math.PI * 2);
        ctx.fillStyle = "#f0f7ff";
        ctx.globalAlpha = Math.sin(progress * Math.PI) * .82;
        ctx.fill();
        ctx.globalAlpha = 1;
        pulsing = true;
      }
    }
    if (labels.length) {
      ctx.font = "11px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.lineJoin = "round";
      ctx.strokeStyle = "#0b0f1b";
      ctx.fillStyle = "#dce7fb";
      ctx.lineWidth = 4;
      for (const { text, x, y } of labels) {
        ctx.strokeText(text, x, y, 136);
        ctx.fillText(text, x, y, 136);
      }
    }
    if (!pulsing) pulseStart = undefined;
    if (pulsing || movement || (overview.length && !reducedMotion.matches)) paint();
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) hiddenAt = performance.now();
    else {
      if (hiddenAt !== undefined) hiddenTime += performance.now() - hiddenAt;
      hiddenAt = undefined;
      paint();
    }
  });
  reducedMotion.addEventListener("change", paint);
  function availableFolderColumns(): number {
    return Math.max(1, Math.min(3, Math.floor((stage.clientWidth - 120) / 216)));
  }

  const sceneSize = new ResizeObserver(() => {
    if (folderColumns !== availableFolderColumns() ||
        (repositoryOverview && (repositoryOverviewSize.width !== stage.clientWidth ||
          repositoryOverviewSize.height !== stage.clientHeight))) render();
    else applyCamera();
    onResize();
  });
  sceneSize.observe(stage);
  zoomIn.addEventListener("click", () => zoom(1.3));
  zoomOut.addEventListener("click", () => zoom(1 / 1.3));
  get("reset-map-view").addEventListener("click", () => {
    movement = undefined;
    camera = repositoryOverview ? undefined : fit(visiblePoints);
    applyCamera();
  });
  stage.addEventListener("wheel", (event) => {
    if (event.ctrlKey || event.metaKey || !event.deltaY) return;
    event.preventDefault();
    const units = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 :
      event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? stage.clientHeight : 1;
    if (repositoryOverview && !spatialMarkers.length && !overview.length &&
        (view.repositories.length > 1 || layer.offsetHeight * currentCamera().scale > stage.clientHeight)) {
      movement = undefined;
      const current = currentCamera();
      const top = -stage.clientHeight / 2;
      const bottom = Math.min(top, top + stage.clientHeight - layer.offsetHeight * current.scale);
      camera = { ...current, y: Math.max(bottom, Math.min(top, current.y - event.deltaY * units)) };
      applyCamera();
      return;
    }
    const rect = stage.getBoundingClientRect();
    const anchor = { x: event.clientX - rect.left - stage.clientWidth / 2, y: event.clientY - rect.top - stage.clientHeight / 2 };
    zoom(Math.exp(Math.max(-1, Math.min(1, -event.deltaY * units * .0015))), anchor);
  }, { passive: false });
  stage.addEventListener("keydown", (event) => {
    if (event.target !== stage || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === "+" || event.key === "=") zoom(1.3);
    else if (event.key === "-") zoom(1 / 1.3);
    else {
      const offsets: Record<string, Point> = {
        ArrowUp: { x: 0, y: 50 }, ArrowDown: { x: 0, y: -50 },
        ArrowLeft: { x: 50, y: 0 }, ArrowRight: { x: -50, y: 0 },
      };
      const offset = offsets[event.key];
      if (!offset) return;
      movement = undefined;
      const current = currentCamera();
      camera = { ...current, x: current.x + offset.x, y: current.y + offset.y };
      applyCamera();
    }
    event.preventDefault();
  });
  stage.addEventListener("pointerdown", (event) => {
    if (drag || event.button !== 0) return;
    const target = event.target instanceof Element ? event.target : undefined;
    const hit = overview.length ? pickOverview(event) : undefined;
    // 움직이는 점 위에 다른 이름표가 겹쳐도 누른 순간의 점을 먼저 선택한다.
    if (target?.closest("button") && (!hit || target.closest(".map-dot") ||
        (target.closest(".map-label") && !target.closest("[data-overview-label]")))) return;
    if (target?.closest("button") && hit) event.preventDefault();
    movement = undefined;
    drag = { pointer: event.pointerId, x: event.clientX, y: event.clientY, camera: currentCamera(),
      hit, moved: false };
    stage.setPointerCapture(event.pointerId);
    if (!drag.hit) stage.dataset.dragging = "true";
  });
  stage.addEventListener("pointerleave", () => { pointer = undefined; });
  stage.addEventListener("pointermove", (event) => {
    pointer = event;
    if (!drag && overview.length && reducedMotion.matches) paint();
    if (!drag || drag.pointer !== event.pointerId) return;
    if (drag.hit && !drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 5) return;
    drag.moved = true;
    stage.dataset.dragging = "true";
    camera = { ...drag.camera, x: drag.camera.x + event.clientX - drag.x, y: drag.camera.y + event.clientY - drag.y };
    applyCamera();
  });
  stage.addEventListener("pointerup", event => {
    if (!drag?.hit || drag.pointer !== event.pointerId || drag.moved ||
        Math.hypot(event.clientX - drag.x, event.clientY - drag.y) >= 5) return;
    const { repository, node, publication } = drag.hit;
    const current = entry(repository);
    const marker = overview.find(item => item.cloud.repository === repository)?.cloud.markers.get(node.id);
    if (!current?.graph || current.publication !== publication || !marker) return;
    select(repository, node.id, marker.node, false, layer.hasAttribute("data-live-overview") || layer.hasAttribute("data-folder-graph"));
  });
  stage.addEventListener("pointercancel", event => {
    if (drag?.pointer === event.pointerId) drag.moved = true;
  });
  stage.addEventListener("lostpointercapture", (event) => {
    if (drag?.pointer !== event.pointerId) return;
    drag = undefined;
    delete stage.dataset.dragging;
  });
  stage.addEventListener("focusin", (event) => {
    if (movement || !(event.target instanceof Element) ||
        !event.target.matches("button:focus-visible") || event.target.hasAttribute("data-overview-label")) return;
    const bounds = stage.getBoundingClientRect();
    const button = event.target.getBoundingClientRect();
    const top = bounds.top + (repositoryOverview ? Number.parseFloat(getComputedStyle(layer).paddingTop) : 0);
    const bottom = bounds.bottom - (repositoryOverview ? Number.parseFloat(getComputedStyle(layer).paddingBottom) : 0);
    const offsetX = button.left < bounds.left ? bounds.left - button.left + 12 :
      button.right > bounds.right ? bounds.right - button.right - 12 : 0;
    const offsetY = button.top < top ? top - button.top + 12 :
      button.bottom > bottom ? bottom - button.bottom - 12 : 0;
    if (!offsetX && !offsetY) return;
    const current = currentCamera();
    camera = { ...current, x: current.x + offsetX, y: current.y + offsetY };
    applyCamera();
  });

  function validFolder(folder: FolderSelection | undefined): FolderSelection | undefined {
    if (!folder) return;
    const item = entry(folder.repository);
    if (!item?.graph) return;
    const folders = flow?.layout === "hierarchy" ? flowTrees.get(folder.repository) : fileTree(item.graph, item.trackedPaths);
    if (!folders) return;
    let path = folder.path;
    while (path && !folders.has(path)) path = parentPath(path);
    return path === folder.path ? folder : { repository: folder.repository, path };
  }

  function locationFor(visit: Visit): Visit {
    const saved = visit.selection;
    const repository = entry(saved?.repository);
    const nodes = repository?.graph?.nodes;
    const node = nodes?.find(node => node.id === saved?.node.id) ?? (saved?.node.kind === "file" && repository?.graph &&
      fileTree(repository.graph, repository.trackedPaths).get(parentPath(saved.node.path))?.files.find(file => file.path === saved.node.path));
    const parent = saved && !node ? validFolder({ repository: saved.repository, path: parentPath(saved.node.path) }) : undefined;
    const folder = parent ?? validFolder(visit.folder);
    const selection = saved && node ? (node === saved.node ? saved : { ...saved, node }) : undefined;
    return { folder, selection };
  }

  function saveVisit(): void {
    if (!flow) {
      const current = movement && !movement.zoom ? movement.to : camera;
      // 원문을 닫은 뒤에도 다음 점에서 뒤로 가면 직전에 본 점으로 돌아간다.
      const previous = visits[visitIndex]?.selection;
      if (!selection && previous?.overview && !previous.restoreSource) return;
      visits[visitIndex] = { folder, selection, beforeFocus, camera: current && cameraSnapshot(current) };
    }
  }

  function adjacentVisit(direction: -1 | 1): number | undefined {
    if (flow) return;
    for (let index = visitIndex + direction; index >= 0 && index < visits.length; index += direction) {
      if (!sameLocation(locationFor(visits[index]), { folder, selection })) return index;
    }
  }

  function updateHistoryControls(): void {
    back.disabled = adjacentVisit(-1) === undefined;
    forward.disabled = adjacentVisit(1) === undefined;
    if ((document.activeElement === back && back.disabled) || (document.activeElement === forward && forward.disabled)) {
      stage.focus({ preventScroll: true });
    }
  }

  function recordVisit(): void {
    if (!flow && !sameLocation(visits[visitIndex], { folder, selection })) {
      visits.splice(++visitIndex);
      saveVisit();
    }
    updateHistoryControls();
  }

  function keepSelectionInFrame(destination?: Camera): Camera | undefined {
    if (!selection || selection.overview) return destination;
    const marker = points.get(pointKey(selection.repository, selection.node.id));
    if (!marker) return destination;
    const target = destination ?? automaticCamera();
    const point = markerPoint(marker);
    if (Math.abs(point.x * target.scale + target.x) <= stage.clientWidth / 2 - 18 &&
        Math.abs(point.y * target.scale + target.y) <= stage.clientHeight / 2 - 18) return destination;
    return fit([point], target.scale);
  }

  function goToVisit(direction: -1 | 1): void {
    const index = adjacentVisit(direction);
    if (index === undefined) return;
    const from = currentCamera();
    saveVisit();
    visitIndex = index;
    const visit = visits[index];
    const location = locationFor(visit);
    folder = location.folder;
    selection = location.selection;
    const unchanged = sameLocation(visit, location);
    beforeFocus = unchanged ? visit.beforeFocus : undefined;
    movement = pulseStart = undefined;
    camera = from;
    render();
    animateCamera(from, keepSelectionInFrame(unchanged ? restoreCamera(visit.camera) : undefined));
    onSelect(selection, undefined, "history");
    updateHistoryControls();
  }

  back.addEventListener("click", () => goToVisit(-1));
  forward.addEventListener("click", () => goToVisit(1));

  function openFolder(next?: FolderSelection, focusKey?: string, marker?: Point): void {
    const from = currentCamera();
    saveVisit();
    folder = next;
    selection = undefined;
    if (!flow) beforeFocus = undefined;
    movement = pulseStart = undefined;
    camera = from;
    if (!next) overviewColumns = 0;
    render();
    const anchor = next && marker ? spatialMarkers.find(({ element }) => element.tagName === "H2")?.placement : undefined;
    const start = anchor && marker ? { x: from.x + (marker.x - anchor.x) * from.scale,
      y: from.y + (marker.y - anchor.y) * from.scale, scale: from.scale } : from;
    animateCamera(start);
    recordVisit();
    onSelect();
    const target = focusKey ? points.get(focusKey) : undefined;
    (target ?? stage).focus({ preventScroll: true });
  }

  function renderFolderPath(selectedFolder: FolderSelection | undefined): void {
    folderPath.hidden = !selectedFolder;
    if (!selectedFolder) {
      folderPath.replaceChildren();
      delete folderPath.dataset.location;
      return;
    }
    const { repository, path } = selectedFolder;
    const item = entry(repository)!;
    const parts = path ? path.split("/") : [];
    const crumbs = [flow?.layout === "hierarchy" ? "흐름 지도" : "전체 지도", names.get(repository) ?? item.repository.path, ...parts];
    const location = JSON.stringify([repository, ...crumbs]);
    if (folderPath.dataset.location === location) return;
    folderPath.dataset.location = location;
    folderPath.replaceChildren();
    for (const [index, label] of crumbs.entries()) {
      const current = index === crumbs.length - 1;
      const key = parts.slice(0, Math.max(0, index - 1)).join("/");
      const crumb = document.createElement(current ? "span" : "button");
      crumb.textContent = label;
      if (crumb instanceof HTMLButtonElement) {
        crumb.type = "button";
        const child = parts.slice(0, index).join("/");
        crumb.addEventListener("click", () => openFolder(index ? { repository, path: key } : undefined,
          folderKey(repository, index ? child : parts[0] ?? "")));
      } else crumb.setAttribute("aria-current", "location");
      folderPath.append(crumb);
    }
  }

  function spaceRepositoryMarkers(regions: HTMLElement[], openFolder: FolderSelection | undefined): SpatialMarker[] {
    const { width, height } = repositoryOverviewSize;
    const narrow = repositoryOverview === "narrow";
    const columns = narrow || regions.length === 1 ? 1 : 2;
    const side = narrow ? 13 : 19;
    const top = flow?.layout === "hierarchy" ? (openFolder && !narrow ? 176 : 146) : (openFolder && !narrow ? 119 : 79);
    const bottom = openFolder && narrow ? 108 : 57;
    const rows = Math.ceil(regions.length / columns);
    const key = JSON.stringify([width, height, openFolder?.repository, openFolder?.path, regions.map(region => region.dataset.repository)]);
    const previous = spatialLayout?.key === key ? spatialLayout.positions : new Map<string, MapPlacement>();
    const positions = new Map<string, MapPlacement>();
    const cellWidth = Math.max(100, width / columns);
    const cellHeight = Math.max(150, (height - top - bottom) / (rows > 2 ? 2 : rows));
    let overflowTop = top + rows * cellHeight;
    const slots = regions.map((cluster, index) => {
      const region = { x: index % columns * cellWidth + side, y: top + Math.floor(index / columns) * cellHeight,
        width: Math.max(80, cellWidth - 2 * side), height: cellHeight - 5 };
      const title = cluster.querySelector<HTMLElement>("h2")!;
      const buttons = Array.from(cluster.querySelectorAll<HTMLButtonElement>(".map-point"));
      cluster.style.setProperty("--map-label-limit", `${region.width - 35}px`);
      const files = flow?.layout === "hierarchy"
        ? new Map(buttons.flatMap((button, i) => button.dataset.kind === "file" ? [[button.dataset.path, i] as const] : []))
        : undefined;
      const measure = (element: HTMLElement) => {
        const label = element.querySelector<HTMLElement>(".map-label")!;
        const kind = element.dataset.kind;
        const parent = kind === "function" || kind === "type" ? files?.get(element.dataset.path) : undefined;
        return { width: label.offsetWidth, height: label.offsetHeight, folder: kind === "folder", parent };
      };
      const layout = spreadMapItems(region, measure(title), buttons.map(measure), overflowTop,
        buttons.map(button => previous.get(button.dataset.point!)));
      overflowTop = layout.reduce((bottom, { area }) => Math.max(bottom, area.y + area.height), overflowTop);
      return [title, ...buttons].map((element, slot) => {
        const placement = layout[slot]!;
        position(element, placement, placement.left);
        if (element.dataset.point) positions.set(element.dataset.point, placement);
        return { element, placement };
      });
    }).flat();
    spatialLayout = { key, positions };
    const priority = ({ element }: SpatialMarker) => element.getAttribute("aria-pressed") === "true" ? 0 :
      element.tagName === "H2" ? 1 : element.dataset.kind !== "file" ? 2 : 3;
    return slots.sort((a, b) => priority(a) - priority(b));
  }

  function isFullMap(): boolean {
    return !flow && !visibleFolder() && !beforeFocus && (!selection || Boolean(selection.overview));
  }

  function render(restoredCamera = false): void {
    map.hidden = !view.repositories.some(item => item.graph);
    folderColumns = availableFolderColumns();
    const active = document.activeElement;
    const activeKey = active instanceof HTMLElement && layer.contains(active) ? active.dataset.point : undefined;
    const calls = new Set<string>();
    const parallel = new Map<string, MapLink[]>();
    map.dataset.hasMapFocus = String(Boolean(beforeFocus && !flow));
    map.toggleAttribute("data-flow", Boolean(flow));
    flowCaption.hidden = !flow;
    flowTitle.textContent = flow?.title ?? "";
    flowBoundary.hidden = !flow?.boundaries.length;
    points = new Map();
    spatialMarkers = [];
    denseFolder = false;
    const anchors = new Map<string, HTMLElement>();
    links = [];
    routeScale = undefined;
    overviewPoints = [];
    folderPoints = [];
    visiblePoints = [];
    focusPoints = [];
    const accessible: string[] = [];
    const relationFocus: boolean[] = [];
    const selected = selection;
    const activeFolder = visibleFolder();
    const flowNodes = new Map<string, CodeNode[]>();
    const presentation = flow?.presentation ?? flow;
    const hierarchy = flow?.layout === "hierarchy";
    const start = hierarchy ? flow?.nodes[0] : undefined;
    map.toggleAttribute("data-flow-hierarchy", hierarchy);
    const scopePoints = new Map<string, HTMLButtonElement>();
    const stepLabels = new Map<string, string>();
    const focusedSteps = new Set<string>();
    const focusedLinks = presentation?.connections.filter(link => link.focus) ?? [];
    for (const { from, to } of focusedLinks) {
      focusedSteps.add(pointKey(from.repository, from.node));
      focusedSteps.add(pointKey(to.repository, to.node));
    }
    function addCallLink(repository: string, relation: CodeRelation, link: MapLink): boolean {
      const key = JSON.stringify([repository, relation.from, relation.to, relation.kind, relation.path, relation.line]);
      if (calls.has(key)) return false;
      calls.add(key);
      const pair = JSON.stringify([repository, relation.from, relation.to]);
      const group = parallel.get(pair) ?? [];
      group.push(link);
      parallel.set(pair, group);
      links.push(link);
      return true;
    }

    for (const { repository, node, label } of presentation?.nodes ?? []) {
      const nodes = flowNodes.get(repository) ?? [];
      nodes.push(node);
      flowNodes.set(repository, nodes);
      if (label) stepLabels.set(pointKey(repository, node.id), label);
    }
    renderFolderPath(activeFolder);
    const visibleRepositories = view.repositories.filter(({ repository: { id } }) =>
      (!flow || flowNodes.has(id)) && (!activeFolder || id === activeFolder.repository || id === selected?.repository));
    const fullMap = isFullMap();
    if (fullMap) {
      let count = 0;
      for (const item of visibleRepositories) {
        if (!item.graph) continue;
        const previous = clouds.get(item.repository.id);
        const cloud = previous?.matches(item) ? previous : new MapCloud(item, previous);
        clouds.set(item.repository.id, cloud);
        count += cloud.markers.size;
      }
      // 파일 하나를 추가해도 기존 점과 이름표의 배치 방식은 유지한다.
      if (!count) compactLabels = undefined;
      else compactLabels ??= count > 96;
    }
    const scoped = !flow && !beforeFocus && (!selected || selected.overview) ? activeFolder : undefined;
    const scopedEntry = scoped && entry(scoped.repository);
    const hasSubfolders = scoped && scopedEntry?.graph &&
      fileTree(scopedEntry.graph, scopedEntry.trackedPaths).get(scoped.path)?.folders.size;
    const live = Boolean(((fullMap || scoped) && compactLabels) || hasSubfolders);
    if (scopedEntry && scoped) {
      const previous = live === layer.hasAttribute("data-live-overview") &&
        folderCloud?.repository === scoped.repository && folderCloud.folder === scoped.path
        ? folderCloud : undefined;
      folderCloud = previous?.matches(scopedEntry) ? previous : new MapCloud(scopedEntry, previous, scoped.path);
    } else folderCloud = undefined;
    overview = [];
    layer.toggleAttribute("data-live-overview", live);
    layer.toggleAttribute("data-folder-graph", Boolean(scoped));
    const previousOverview = repositoryOverview;
    const previousSize = repositoryOverviewSize;
    repositoryOverviewSize = { width: stage.clientWidth, height: stage.clientHeight };
    const selectedParent = selected && parentPath(selected.node.path);
    const selectedInRoot = !selectedParent || entry(selected?.repository)?.repository.mapExpandedPaths?.some(path =>
      path === selectedParent || path.startsWith(selectedParent + "/"));
    const showRoot = live || !activeFolder && (hierarchy || (!flow && (!selected || Boolean(selectedInRoot))));
    const showSpatial = showRoot || Boolean(activeFolder);
    const showMultiple = (!flow || hierarchy) && !activeFolder && visibleRepositories.length > 1;
    repositoryOverview = showSpatial || showMultiple ?
      overviewLayout(repositoryOverviewSize.width) : undefined;
    layer.toggleAttribute("data-spatial-map", showSpatial);
    layer.toggleAttribute("data-spatial-folder", Boolean(activeFolder));
    layer.toggleAttribute("data-multiple-repositories", showMultiple);
    if (repositoryOverview) layer.dataset.repositoryOverview = repositoryOverview;
    else delete layer.dataset.repositoryOverview;
    if (!restoredCamera && previousOverview !== repositoryOverview && (previousOverview || repositoryOverview)) {
      camera = movement = undefined;
    } else if (!restoredCamera && previousOverview && repositoryOverview && camera) {
      const dx = (previousSize.width - repositoryOverviewSize.width) / 2;
      const dy = (previousSize.height - repositoryOverviewSize.height) / 2;
      if (dx || dy) {
        camera = { ...camera, x: camera.x + dx, y: camera.y + dy };
        movement = undefined;
      }
    }
    focusedMarkers = [];
    const regions = visibleRepositories.map((viewEntry, index) => {
      const { repository, graph } = viewEntry;
      const name = names.get(repository.id) ?? repository.path;
      const cluster = document.createElement("section");
      cluster.className = "map-cluster";
      cluster.dataset.repository = repository.id;
      cluster.setAttribute("aria-label", name);
      const layout = layoutFor(repository.id);
      const center = flow && !hierarchy ? { x: index * 300, y: 0 } : layout.center;
      cluster.dataset.color = String(layout.color);
      const title = document.createElement("h2");
      const anchor = document.createElement("span");
      anchor.className = "map-dot map-anchor";
      anchor.setAttribute("aria-hidden", "true");
      const folderTitle = activeFolder?.repository === repository.id && activeFolder.path ?
        activeFolder.path.split("/").at(-1)! : name;
      title.append(anchor, mapLabel(folderTitle));
      title.toggleAttribute("data-folder-anchor", folderTitle !== name);
      anchors.set(repository.id, anchor);
      cluster.append(title);
      position(title, center);
      if (!flow && !activeFolder) overviewPoints.push(center);
      if (activeFolder?.repository === repository.id) folderPoints.push(center);
      visiblePoints.push(center);
      if (!graph) return cluster;
      const cloud = folderCloud ?? clouds.get(repository.id);
      if (live && cloud) {
        cloud.useRegion();
        const { width, height } = repositoryOverviewSize;
        const columns = repositoryOverview === "wide" && visibleRepositories.length > 1 ? 2 : 1;
        const rows = Math.ceil(visibleRepositories.length / columns);
        const cellWidth = width / columns, cellHeight = Math.max(120, (height - 150) / rows);
        const x = index % columns * cellWidth, y = 90 + Math.floor(index / columns) * cellHeight;
        position(title, { x: x + cellWidth / 2, y: y + 18 });
        const labels: { button: HTMLButtonElement; point: Point; width: number }[] = [];
        const inset = Math.min(45, cellWidth * .1);
        const region = { x: x + inset, y: y + 52, width: cellWidth - inset * 2, height: cellHeight - 72 };
        const scene = { cloud, region, labels, cluster };
        overview.push(scene);
        const expanded = new Set(repository.mapExpandedPaths ?? []);
        const groups = [...cloud.groups].filter(([path]) => path);
        const directFiles = new Map<string, CodeNode>();
        if (scoped) {
          for (const marker of cloud.markers.values()) {
            if (!marker.minScale) directFiles.set(marker.node.path, marker.node);
          }
        }
        for (const [path, group] of groups) {
          const file = directFiles.get(path);
          if (file) {
            const button = overviewButton(scene, file);
            button.setAttribute("data-direct-item", "");
            labels.push({ button, point: group.screen, width: 0 });
            continue;
          }
          if (!scoped && groups.length > 16 && group.radius < 31 && !expanded.has(path)) continue;
          const button = document.createElement("button");
          button.type = "button";
          button.className = "map-point map-position";
          button.dataset.point = folderKey(repository.id, path);
          button.dataset.kind = "folder";
          button.dataset.path = path;
          button.title = path;
          button.setAttribute("aria-expanded", String(expanded.has(path)));
          if (scoped) {
            button.setAttribute("data-direct-item", "");
            const dot = document.createElement("span");
            dot.className = "map-dot";
            dot.setAttribute("aria-hidden", "true");
            button.append(dot);
          }
          button.append(mapLabel(path.split("/").at(-1)!));
          button.addEventListener("click", () => openFolder({ repository: repository.id, path }));
          points.set(button.dataset.point, button);
          labels.push({ button, point: group.screen, width: 0 });
          cluster.append(button);
        }
        if (selected?.repository === repository.id && cloud.markers.has(selected.node.id)) {
          overviewButton(scene, selected.node);
        }
        return cluster;
      }
      const shownFlowNodes = flowNodes.get(repository.id);
      const nodes = new Map((shownFlowNodes ?? graph.nodes).map(node => [node.id, node]));
      const focus = selected?.repository === repository.id ? selected.node : undefined;
      const focusedPaths = new Set(focus ? [focus.path] : []);
      const mapCalls = focus && !flow && !scoped ? graph.relations.filter(relation => (relation.kind === "calls" || relation.kind === "callback") &&
        (relation.from === focus.id || relation.to === focus.id)) : [];
      const visible = new Map<string, Map<string, CodeNode>>();
      const structure = new Map<string, { point: Point; nextColumn: boolean }>();
      let hasChildren = false;
      const folderDots = new Map<string, HTMLElement>([["", anchor]]);
      function add(node: CodeNode, representative = false): void {
        const region = regionOf(node.path);
        const markers = visible.get(region) ?? new Map();
        if (!representative || markers.size < 4) markers.set(node.id, node);
        visible.set(region, markers);
      }
      const flowPositions = new Map(!hierarchy ? shownFlowNodes?.map((node, row) => [node.id, { x: center.x, y: (row + 1) * 102 }]) : []);
      if (shownFlowNodes && !hierarchy) {
        for (const node of shownFlowNodes) add(node);
      } else {
        const tree = flowTrees.get(repository.id) ?? fileTree(graph, viewEntry.trackedPaths);
        const expanded = new Set([""]);
        for (const path of hierarchy ? [] : repository.mapExpandedPaths ?? []) {
          if (!tree.has(path)) continue;
          for (let ancestor = path; ancestor && !expanded.has(ancestor); ancestor = parentPath(ancestor)) expanded.add(ancestor);
        }
        const paths = activeFolder ? activeFolder.repository === repository.id ? [activeFolder.path] : [] : [...expanded].sort();
        if (activeFolder?.repository === repository.id) {
          const contents = tree.get(activeFolder.path)!;
          denseFolder = contents.files.length > 24;
          hasChildren = contents.folders.size > 0;
        }
        let startY = center.y + 62;
        if (!showSpatial && !activeFolder && expanded.size === 1) {
          for (const id of overviewFiles.get(repository.id) ?? []) {
            const node = nodes.get(id);
            if (node?.kind === "file") add(node, true);
          }
          for (const node of graph.nodes) if (node.kind === "file") add(node, true);
          const files = [...visible.values()].flatMap(markers => [...markers.values()]);
          overviewFiles.set(repository.id, files.map(file => file.id));
          for (const file of files) {
            const point = filePoint(layout, file.path);
            overviewPoints.push(point);
            startY = Math.max(startY, point.y + 54);
          }
        }
        const columnLimit = Math.min(folderColumns, visibleRepositories.length === 1 ? 3 : 2);
        const entries = paths.flatMap(path => {
          const children = tree.get(path)!;
          const siblings = [
            ...[...children.folders.values()].map(child => ({ child, file: undefined })),
            ...children.files.filter(file => showSpatial || expanded.size > 1 || !visible.get(regionOf(file.path))?.has(file.id))
              .map(file => ({ child: undefined, file })),
          ];
          const columns = Math.max(1, Math.min(columnLimit, siblings.length));
          const top = startY;
          const rowGap = columnLimit === 1 ? 76 : 48;
          startY += Math.ceil(siblings.length / columns) * rowGap;
          return siblings.map((entry, index) => {
            const column = index % columns, row = Math.floor(index / columns);
            const point = {
              x: center.x + (column - (columns - 1) / 2) * folderColumnGap - (columns === 1 ? 28 : 48),
              y: top + row * rowGap,
            };
            return { ...entry, point, row, nextColumn: column < columns - 1 && index + 1 < siblings.length };
          });
        });
        if (activeFolder?.repository === repository.id) folderDots.set(activeFolder.path, anchor);
        for (const { child, file, point, row, nextColumn } of entries) {
          if (activeFolder) {
            // Large folders remain pannable without compressing all the labels onto the screen.
            if (row < 7) folderPoints.push(point);
          } else overviewPoints.push(point);
          if (file) {
            structure.set(file.path, { point, nextColumn });
            add(file);
            continue;
          }
          if (!child) continue;
          const button = document.createElement("button");
          button.type = "button";
          button.className = "map-point";
          button.dataset.point = folderKey(repository.id, child.path);
          button.dataset.kind = "folder";
          button.dataset.path = child.path;
          button.toggleAttribute("data-next-column", nextColumn);
          button.title = child.path;
          if (hierarchy) scopePoints.set(folderKey(repository.id, child.path), button);
          if (start?.repository === repository.id && start.node.path.startsWith(child.path + "/")) button.dataset.flowFocus = "true";
          button.setAttribute("aria-expanded", String(!activeFolder && expanded.has(child.path)));
          const dot = document.createElement("span");
          dot.className = "map-dot";
          dot.setAttribute("aria-hidden", "true");
          button.append(dot, mapLabel(child.name));
          position(button, point);
          button.addEventListener("click", () => openFolder({ repository: repository.id, path: child.path }, undefined,
            repositoryOverview ? markerPoint(dot) : point));
          points.set(button.dataset.point, button);
          folderDots.set(child.path, dot);
          const from = folderDots.get(parentPath(child.path)) ?? anchor;
          links.push({ from, to: dot, emphasis: false, arrow: false, folder: true });
          visiblePoints.push(point);
          if (showSpatial) button.dataset.folderColor = String((folderDots.size - 2) % 5);
          cluster.append(button);
        }
        if (focus && hierarchy) {
          for (const node of shownFlowNodes ?? []) if (node.path === focus.path && node.kind !== "file") add(node);
        } else if (focus && !scoped) {
          for (const node of graph.nodes) if (node.kind === "file" && focusedPaths.has(node.path)) add(node);
          add(focus);
          if (focus.kind !== "function") {
            const childIds = focus.kind === "type"
              ? new Set(graph.relations.filter(relation => relation.kind === "contains" && relation.from === focus.id).map(relation => relation.to))
              : undefined;
            for (const node of graph.nodes.filter(node => node.kind === "function" &&
              (childIds ? childIds.has(node.id) : node.path === focus.path))) add(node);
          }
        }
        for (const { from, to } of mapCalls) {
          const source = nodes.get(from), target = nodes.get(to);
          if (source && target) { add(source); add(target); }
        }
      }
      const visibleNodes = [...visible.values()].flatMap(markers => [...markers.values()]);
      const shown = new Set(visibleNodes.map(node => node.id));
      const highlighted = new Set(focus ? [focus.id] : []);
      const callLinks = flow ? [] : graph.relations.filter(relation => (relation.kind === "calls" || relation.kind === "callback") &&
        shown.has(relation.from) && shown.has(relation.to));
      for (const { from, to } of mapCalls) { highlighted.add(from); highlighted.add(to); }
      const selectedFiles = new Map(visibleNodes.filter(node => node.kind === "file").map(node => [node.path, node.id]));
      const parentByChild = new Map<string, string>();
      for (const { kind, from, to } of flow ? [] : graph.relations) {
        if (kind === "contains" && shown.has(from) && shown.has(to)) parentByChild.set(to, from);
      }
      for (const node of visibleNodes) {
        const parent = parentByChild.get(node.id) ?? selectedFiles.get(node.path);
        if (focus && (parent === focus.id || (node.id === focus.id && parent))) {
          highlighted.add(node.id);
          if (parent) highlighted.add(parent);
        }
      }
      for (const [path, markers] of visible) {
        const region = document.createElement("div");
        region.className = "map-region";
        region.dataset.region = path;
        region.dataset.selected = String(Boolean(focus && regionOf(focus.path) === path));
        const markersList = document.createElement("div");
        markersList.className = "map-points";
        const items = [...markers.values()];
        if (showSpatial && activeFolder) {
          const fileOrder = new Map(items.filter(node => node.kind === "file").map((node, index) => [node.path, index]));
          items.sort((a, b) => (fileOrder.get(a.path) ?? fileOrder.size) - (fileOrder.get(b.path) ?? fileOrder.size) ||
            Number(b.kind === "file") - Number(a.kind === "file"));
        }
        for (const node of items) {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "map-point";
          button.dataset.point = pointKey(repository.id, node.id);
          button.dataset.kind = node.kind;
          button.dataset.path = node.path;
          button.setAttribute("aria-pressed", String(node.id === focus?.id));
          const expandsFile = hierarchy && node.kind === "file" && shownFlowNodes?.some(item => item.path === node.path && item.kind !== "file");
          if (expandsFile) button.setAttribute("aria-expanded", String(node.path === focus?.path));
          else button.setAttribute("aria-haspopup", "dialog");
          if (hierarchy && node.kind === "file") scopePoints.set(pointKey(repository.id, node.path), button);
          if (showSpatial) button.setAttribute("aria-label", node.label);
          button.title = `${node.label} / ${node.path}:${node.line}`;
          const dot = document.createElement("span");
          dot.className = "map-dot";
          dot.setAttribute("aria-hidden", "true");
          const label = mapLabel(stepLabels.get(button.dataset.point) ?? node.label);
          button.append(dot, label);
          const fileEntry = structure.get(node.path);
          button.toggleAttribute("data-next-column", node.kind === "file" && Boolean(fileEntry?.nextColumn));
          let point = flowPositions.get(node.id);
          if (!point) {
            const file = fileEntry?.point ?? filePoint(layout, node.path);
            point = node.kind === "file" ? file : symbolPoint(layout, node, file);
          }
          position(button, point, flow && !hierarchy ? index === 0 && visibleRepositories.length > 1 :
            !structure.has(node.path) && point.x < center.x);
          visiblePoints.push(point);
          if (focus && highlighted.has(node.id)) {
            focusPoints.push(point);
            focusedMarkers.push(button);
          }
          button.dataset.dimmed = String(flow ? focusedSteps.size > 0 && !focusedSteps.has(button.dataset.point) :
            Boolean(selected && !highlighted.has(node.id)));
          if (focusedSteps.has(button.dataset.point) || (start?.repository === repository.id &&
            (node.id === start.node.id || (node.kind === "file" && node.path === start.node.path)))) button.dataset.flowFocus = "true";
          button.addEventListener("click", event => {
            if ((!repositoryOverview || spatialMarkers.length) && event.detail && event.target === label) {
              let nearest = button;
              let distance = Infinity;
              for (const candidate of points.values()) {
                if (candidate === button || candidate.dataset.kind === "folder" || candidate.hasAttribute("data-map-hidden")) continue;
                const bounds = candidate.getBoundingClientRect();
                if (event.clientX < bounds.left || event.clientX > bounds.right ||
                    event.clientY < bounds.top || event.clientY > bounds.bottom) continue;
                const offset = Math.hypot(event.clientX - (bounds.left + bounds.width / 2),
                  event.clientY - (bounds.top + bounds.height / 2));
                if (offset < distance) {
                  nearest = candidate;
                  distance = offset;
                }
              }
              if (nearest !== button) {
                nearest.click();
                return;
              }
            }
            const inOverview = Boolean(scoped && (hasChildren || compactLabels || currentCamera().scale >= fileScale));
            select(repository.id, node.id, node, Boolean(expandsFile), inOverview);
          });
          markersList.append(button);
          points.set(button.dataset.point, button);
        }
        region.append(markersList);
        cluster.append(region);
      }
      if (flow && !hierarchy) return cluster;
      const dotFor = (node: string) => points.get(pointKey(repository.id, node))?.querySelector<HTMLElement>(".map-dot");
      for (const node of visibleNodes) {
        const to = dotFor(node.id);
        const parent = parentByChild.get(node.id) ?? selectedFiles.get(node.path);
        let folderDot: HTMLElement | undefined;
        if (node.kind === "file" && (showSpatial || structure.has(node.path))) {
          let parent = parentPath(node.path);
          while (showSpatial && parent && !folderDots.has(parent)) parent = parentPath(parent);
          folderDot = folderDots.get(parent);
        }
        const from = node.kind === "file" ? folderDot || anchor : parent && dotFor(parent);
        if (from && to) links.push({ from, to, emphasis: node.id === focus?.id ||
          (node.kind !== "file" && parent === focus?.id), arrow: false, folder: Boolean(folderDot) });
      }
      for (const relation of callLinks) {
        const from = dotFor(relation.from);
        const to = dotFor(relation.to);
        if (!from || !to) continue;
        const callback = relation.kind === "callback";
        const caller = nodes.get(relation.from), callee = nodes.get(relation.to);
        if (caller && callee && addCallLink(repository.id, relation,
          { from, to, emphasis: relation.from === focus?.id || relation.to === focus?.id, arrow: true, callback })) {
          accessible.push(`${callback ? "콜백 " : ""}${caller.label} → ${callee.label} (${relation.path}:${relation.line})`);
        }
      }
      return cluster;
    });
    const projectedLinks = new Set<string>();
    function locateEndpoint({ repository, node }: FlowConnection["from"]): HTMLButtonElement | undefined {
      const marker = points.get(pointKey(repository, node));
      if (marker || !hierarchy) return marker;
      const file = flowNodes.get(repository)?.find(item => item.id === node)?.path;
      if (!file) return;
      const fileMarker = scopePoints.get(pointKey(repository, file));
      if (fileMarker) return fileMarker;
      for (let path = parentPath(file); path; path = parentPath(path)) {
        const folderMarker = scopePoints.get(folderKey(repository, path));
        if (folderMarker) return folderMarker;
      }
    }
    for (const { from, to, kind, labels, http, focus } of presentation?.connections ?? []) {
      const origin = locateEndpoint(from);
      const target = locateEndpoint(to);
      if (!origin || !target) continue;
      const exact = origin.dataset.point === pointKey(from.repository, from.node) && target.dataset.point === pointKey(to.repository, to.node);
      if (!exact) {
        const pair = JSON.stringify([origin.dataset.point, target.dataset.point, kind]);
        if (origin === target || projectedLinks.has(pair)) continue;
        projectedLinks.add(pair);
      }
      const originDot = origin.querySelector<HTMLElement>(".map-dot");
      const targetDot = target.querySelector<HTMLElement>(".map-dot");
      if (!originDot || !targetDot) continue;
      const requestLabel = !hierarchy && kind === "request" && http ? `${http.method} ${http.path}` : undefined;
      const label = hierarchy ? undefined : requestLabel ?? labels?.join(", ") ?? (kind === "response" ? "응답" : undefined);
      const detail = requestLabel && labels?.length ? [...new Set([requestLabel, ...labels])].join(", ") : label;
      const description = (point: HTMLButtonElement, repository: string) =>
        [names.get(repository), point.textContent].filter(Boolean).join(" / ");
      accessible.push(`${description(origin, from.repository)} → ${description(target, to.repository)}${detail ? ` (${detail})` : ""}`);
      relationFocus.push(Boolean(focus));
      const link = { from: originDot, to: targetDot, emphasis: !focusedLinks.length || Boolean(focus), arrow: true, kind, label };
      const repository = exact && from.repository === to.repository ? entry(from.repository) : undefined;
      const relationKind = kind === "call" ? "calls" : kind === "callback" ? "callback" : undefined;
      const graph = repository?.graph;
      const matches = relationKind ? graph?.relations.filter(relation => relation.kind === relationKind &&
        relation.from === from.node && relation.to === to.node) : undefined;
      if (repository && matches?.length) {
        matches.forEach((relation, index) => addCallLink(repository.repository.id, relation,
          { ...link, label: index === 0 ? label : undefined }));
      } else links.push(link);
    }
    manualLinks = [];
    const shownRoutes = new Set<string>();
    for (const link of fullMap ? view.manualConnections ?? [] : []) {
      const from = clouds.get(link.from.repository)?.markers.get(link.from.node);
      const to = clouds.get(link.to.repository)?.markers.get(link.to.node);
      if (!from || !to) continue;
      if (link.http) {
        const { method, path } = link.http;
        shownRoutes.add(JSON.stringify([link.from.repository, link.to.repository, method, path]));
      }
      // 이름표를 생략해도 점의 화면 좌표는 매 프레임 갱신된다.
      const emphasis = [link.from, link.to].some(side =>
        selected?.repository === side.repository && selected.node.id === side.node);
      manualLinks.push({ from: from.screen, to: to.screen, emphasis });
      accessible.push(`${names.get(link.from.repository)} ${from.node.label} → ${names.get(link.to.repository)} ${to.node.label}`);
    }
    for (const connection of flow ? [] : view.connections) {
      const { from: source, to: target, method, path } = connection;
      if (connection.ambiguous || shownRoutes.has(JSON.stringify([source, target, method, path]))) continue;
      const from = anchors.get(connection.from), to = anchors.get(connection.to);
      if (!from || !to) continue;
      accessible.push(`${names.get(connection.from)} → ${connection.method} ${connection.path} → ${names.get(connection.to)}`);
      links.push({ from, to, emphasis: false, arrow: true });
    }
    relationList.replaceChildren(...accessible.map((label, index) => {
      const row = document.createElement("li");
      row.textContent = label;
      if (relationFocus[index]) row.dataset.flowFocus = "true";
      return row;
    }));
    for (const group of parallel.values()) {
      group.forEach((link, index) => {
        link.bend = link.from === link.to ? index * 30 : (index - (group.length - 1) / 2) * 32;
      });
    }
    layer.replaceChildren(...regions);
    if (showSpatial && !live && regions.length) spatialMarkers = spaceRepositoryMarkers(regions, activeFolder);
    if (folderCloud && !live) {
      const cloud = folderCloud;
      const positions = new Map<string, Point>();
      for (const { element, placement } of spatialMarkers) {
        if (element.dataset.path) positions.set(element.dataset.path, placement);
      }
      cloud.anchorTo(positions);
      const scene = { cloud, cluster: regions[0], region: { x: 0, y: 0, ...repositoryOverviewSize }, labels: [] };
      overview.push(scene);
      if (selected && cloud.markers.has(selected.node.id)) overviewButton(scene, selected.node);
    }
    if (fullMap && !live) {
      for (const { repository, graph } of visibleRepositories) {
        const cloud = clouds.get(repository.id);
        if (!cloud || !graph) continue;
        const positions = new Map<string, Point>();
        for (const { element, placement } of spatialMarkers) {
          if (element.closest<HTMLElement>(".map-cluster")?.dataset.repository !== repository.id) continue;
          positions.set(element.dataset.path ?? "", placement);
        }
        cloud.anchorTo(positions);
        const cluster = regions.find(region => region.dataset.repository === repository.id)!;
        overview.push({ cloud, cluster, region: { x: 0, y: 0, ...repositoryOverviewSize }, labels: [] });
      }
    }
    for (const { labels } of overview) {
      for (const label of labels) label.width = label.button.querySelector<HTMLElement>(".map-label")!.offsetWidth;
    }
    if (repositoryOverview) {
      visiblePoints = Array.from(layer.querySelectorAll<HTMLElement>(".map-position:not([data-overview-label])"), markerPoint);
      focusPoints = focusedMarkers.map(markerPoint);
    }
    {
      const latestRepositories = repositoryLayoutKey();
      if (!flow && !activeFolder && (!repositoryOverview || folderColumns !== overviewColumns || latestRepositories !== overviewRepositories)) {
        overviewRepositories = latestRepositories;
        overviewColumns = folderColumns;
        automaticPoints = overviewPoints;
      }
    }
    applyCamera();
    if (activeKey) (points.get(activeKey) ?? stage).focus({ preventScroll: true });
  }

  function rememberFocus(): void {
    if (!beforeFocus) {
      const current = movement ? movement.to : camera;
      beforeFocus = { selection, camera: current && cameraSnapshot(current), automatic: cameraSnapshot(automaticCamera()),
        repositories: overviewRepositories, left: scroll.scrollLeft, top: scroll.scrollTop };
    }
  }

  function select(repository: string, id: string, node = entry(repository)?.graph?.nodes.find(item => item.id === id),
    expandsFile = false, overview = false): void {
    if (!node) return;
    saveVisit();
    const openedDetail = spatialMarkers.length > 0 && !overview;
    const scale = currentCamera().scale;
    const interruptFocus = Boolean(movement?.to);
    if (interruptFocus) movement = undefined;
    pulseStart = node.kind === "function" && !reducedMotion.matches ? performance.now() : undefined;
    selection = expandsFile && selection?.repository === repository && selection.node.path === node.path ? undefined :
      { repository, node, overview, restoreSource: !expandsFile };
    render();
    if (!expandsFile && currentCamera().scale !== scale) {
      camera = { ...currentCamera(), scale };
      applyCamera();
    }
    if (openedDetail || interruptFocus) animateCamera(currentCamera(), keepSelectionInFrame(camera));
    recordVisit();
    onSelect(selection, expandsFile ? undefined : points.get(pointKey(repository, id)));
  }

  return {
    isFullMap,
    openFolder,
    keepFileVisible(repository: string, id: string, pane: DOMRect): void {
      if (selection?.repository !== repository || selection.node.id !== id) return;
      const marker = points.get(pointKey(repository, id));
      if (!marker) return;
      const dot = marker.querySelector(".map-dot")!.getBoundingClientRect();
      const label = marker.querySelector(".map-label")!.getBoundingClientRect();
      if (!overlapping(pane, dot) && !overlapping(pane, label)) return;
      // 선택 테두리까지 원문 창 오른쪽에 보이도록 가려진 거리만큼만 옮긴다.
      const dx = pane.right - Math.min(dot.left, label.left) + 5;
      if (Math.max(dot.right, label.right) + dx > stage.getBoundingClientRect().right) return;
      const current = currentCamera();
      movement = undefined;
      camera = { ...current, x: current.x + dx, sourceOffset: (current.sourceOffset ?? 0) + dx };
      applyCamera();
    },
    sourceClosed(repository: string, id: string): void {
      if (selection?.repository !== repository || selection.node.id !== id) return;
      selection.restoreSource = false;
      if (!selection.overview || (!layer.hasAttribute("data-live-overview") && !layer.hasAttribute("data-folder-graph"))) return;
      saveVisit();
      selection = undefined;
      pulseStart = undefined;
      points.get(pointKey(repository, id))?.setAttribute("aria-pressed", "false");
      if (folderCloud) {
        for (const { element } of spatialMarkers) element.removeAttribute("data-dimmed");
        for (const link of links) link.emphasis = false;
      }
      paint();
      onSelect();
      updateHistoryControls();
    },
    focusNode(repository: string, id: string): void {
      const point = points.get(pointKey(repository, id));
      const bounds = stage.getBoundingClientRect();
      const target = point?.getBoundingClientRect();
      const visible = point && target && target.left >= bounds.left && target.right <= bounds.right &&
        target.top >= bounds.top && target.bottom <= bounds.bottom;
      (visible ? point : stage).focus({ preventScroll: true });
    },
    reveal(repository: string, id: string, origin: "explorer" | "focus" = "focus"): boolean {
      const node = entry(repository)?.graph?.nodes.find(item => item.id === id);
      if (!node) return false;
      if (origin === "explorer" && flow && flow.layout !== "hierarchy" &&
          !(flow.presentation ?? flow).nodes.some(item => item.repository === repository && item.node.id === id)) {
        // 함수만 표시하는 흐름에서 파일 원문을 열어도 현재 함수 선택을 유지한다.
        return true;
      }
      const from = currentCamera();
      saveVisit();
      // 화면 크기가 바뀌어도 이전 원문 창 때문에 이동한 거리만 되돌린다.
      if (origin === "explorer" && camera?.sourceOffset) {
        camera = { x: camera.x - camera.sourceOffset, y: camera.y, scale: camera.scale };
      }
      if (origin === "explorer" && !flow) {
        beforeFocus = undefined;
        movement = undefined;
        const path = parentPath(node.path);
        if (folder?.repository !== repository || folder.path !== path) camera = undefined;
        folder = { repository, path };
      } else if (!flow) {
        rememberFocus();
        movement = undefined;
        camera = from;
      }
      pulseStart = undefined;
      if (flow?.layout === "hierarchy") folder = { repository, path: parentPath(node.path) };
      selection = { repository, node };
      render();
      onSelect(selection);
      if (!flow && origin === "focus") moveToFocus(from);
      recordVisit();
      return true;
    },
    clear({ resetCamera = false } = {}): void {
      if (!selection && !beforeFocus) return;
      saveVisit();
      pulseStart = undefined;
      movement = undefined;
      const prior = beforeFocus;
      beforeFocus = undefined;
      ({ folder, selection } = locationFor({ folder, selection: prior?.selection }));
      if (prior) camera = restoreCamera(prior.camera ?? (prior.repositories === repositoryLayoutKey() ? undefined : prior.automatic));
      else if (resetCamera) camera = undefined;
      render();
      if (prior) {
        const { x, y, scale } = currentCamera();
        if (!visiblePoints.some(point => Math.abs(point.x * scale + x) < stage.clientWidth / 2 &&
            Math.abs(point.y * scale + y) < stage.clientHeight / 2)) {
          camera = fit(visiblePoints);
          applyCamera();
        }
      }
      onSelect(selection);
      if (prior) scroll.scrollTo({ left: prior.left, top: prior.top, behavior: "instant" });
      recordVisit();
    },
    update(next: GroupView, nextNames: Map<string, string>, nextFlow?: ResolvedFlowGraph): void {
      const flowChanged = (flow?.overviewRequestId ?? flow?.requestId) !== (nextFlow?.overviewRequestId ?? nextFlow?.requestId);
      const changed = nextFlow !== flow || next.connections !== view.connections ||
        next.manualConnections !== view.manualConnections || next.repositories.length !== view.repositories.length ||
        next.repositories.some((item, i) => view.repositories[i]?.graph !== item.graph ||
          view.repositories[i]?.trackedPaths !== item.trackedPaths ||
          view.repositories[i]?.repository.id !== item.repository.id || names.get(item.repository.id) !== nextNames.get(item.repository.id));
      view = next;
      names = nextNames;
      const previousSelection = selection;
      if (flowChanged) {
        if (nextFlow && !flow) {
          const current = movement ? movement.to : camera;
          beforeFlow = { folder, selection, camera: current && cameraSnapshot(current) };
        }
        folder = nextFlow ? undefined : beforeFlow?.folder;
        selection = nextFlow ? undefined : beforeFlow?.selection;
        camera = nextFlow ? undefined : restoreCamera(beforeFlow?.camera);
        if (!nextFlow) beforeFlow = undefined;
        pulseStart = undefined;
        movement = undefined;
      }
      flow = nextFlow;
      if (changed) {
        labelWidths.clear();
        flowTrees = new Map();
        if (flow?.layout === "hierarchy") {
          const paths = new Map<string, Set<string>>();
          for (const { repository, node } of flow.nodes) {
            const files = paths.get(repository) ?? new Set<string>();
            files.add(node.path);
            paths.set(repository, files);
          }
          for (const [repository, files] of paths) {
            const graph = entry(repository)?.graph;
            if (graph) flowTrees.set(repository, buildFileTree(graph.nodes.filter(node => node.kind === "file" && files.has(node.path))));
          }
        }
      }
      for (const id of overviewFiles.keys()) if (!entry(id)) overviewFiles.delete(id);
      for (const id of layouts.keys()) if (!entry(id)) layouts.delete(id);
      for (const id of clouds.keys()) if (!entry(id)?.graph) clouds.delete(id);
      if (view.repositories.some(item => item.graph && !clouds.has(item.repository.id))) compactLabels = undefined;
      let recovered = false;
      if (flow) {
        folder = validFolder(folder);
        const node = entry(selection?.repository)?.graph?.nodes.find(item => item.id === selection?.node.id);
        const shown = (flow.presentation ?? flow).nodes.some(item =>
          item.repository === selection?.repository && item.node.id === node?.id);
        const scopedFile = selection && node?.kind === "file" && flowIncludesFile(flow, selection.repository, node.path);
        if (selection && node && (shown || scopedFile)) selection.node = node;
        else selection = undefined;
      } else {
        const location = locationFor({ folder, selection });
        recovered = !sameLocation({ folder, selection }, location);
        ({ folder, selection } = location);
        if (recovered) {
          beforeFocus = undefined;
          camera = movement = undefined;
        }
      }
      if (changed) render(flowChanged && !nextFlow && camera !== undefined);
      if (recovered && selection) {
        camera = keepSelectionInFrame();
        applyCamera();
      }
      updateHistoryControls();
      if (flowChanged || selection !== previousSelection) onSelect(selection, undefined, "refresh");
    },
  };
}
