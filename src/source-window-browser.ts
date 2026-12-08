type Bounds = { left: number; top: number; right: number; bottom: number };
type Frame = { x: number; y: number; width: number; height: number };
type Size = Pick<Frame, "width" | "height">;
type Operation = "move" | "resize";

const margin = 8;
const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

export function showFloatingWindow(pane: HTMLElement, options: {
  resize: HTMLElement;
  close: HTMLElement;
  bounds: () => Bounds | undefined;
} & ({
  dock: "left";
  initialWidth: number;
  minimumWidth: number;
} | {
  dock?: undefined;
  header: HTMLElement;
  move: HTMLElement;
  initialSize: Size;
  minimumSize: Size;
  initialPosition?: (area: Bounds, size: Size) => Pick<Frame, "x" | "y">;
})) {
  const { resize, close } = options;
  const preferred: Size & Partial<Pick<Frame, "x" | "y">> = options.dock
    ? { width: options.initialWidth, height: 0 } : { ...options.initialSize };
  let drag: { id: number; originX: number; originY: number; frame: Frame; handle: HTMLElement } | undefined;

  function bounds(): Bounds | undefined {
    const area = options.bounds();
    return area && { left: area.left + margin, top: area.top + margin, right: area.right - margin, bottom: area.bottom - margin };
  }

  function frame(area: Bounds): Frame {
    const width = Math.max(0, Math.min(preferred.width, area.right - area.left));
    if (options.dock) return { x: area.left, y: area.top, width, height: Math.max(0, area.bottom - area.top) };
    const height = Math.min(preferred.height, area.bottom - area.top);
    const initial = options.initialPosition?.(area, { width, height }) ?? { x: area.right - width, y: area.top };
    return {
      x: clamp(preferred.x ?? initial.x, area.left, area.right - width),
      y: clamp(preferred.y ?? initial.y, area.top, area.bottom - height), width, height,
    };
  }

  function fit(): void {
    if (pane.hidden) return;
    const area = bounds();
    if (!area) return;
    const { x, y, width, height } = frame(area);
    Object.assign(pane.style, { left: `${x}px`, top: `${y}px`, width: `${width}px`, height: `${height}px` });
  }

  function adjust(operation: Operation, area: Bounds, from: Frame, dx: number, dy: number): void {
    if (options.dock) {
      const maxWidth = Math.max(0, area.right - area.left);
      preferred.width = clamp(from.width + dx, Math.min(options.minimumWidth, maxWidth), maxWidth);
    } else if (operation === "move") {
      const { width, height } = frame(area);
      preferred.x = clamp(from.x + dx, area.left, area.right - width);
      preferred.y = clamp(from.y + dy, area.top, area.bottom - height);
    } else {
      const minWidth = Math.min(options.minimumSize.width, area.right - area.left);
      const minHeight = Math.min(options.minimumSize.height, area.bottom - area.top);
      const x = clamp(from.x, area.left, area.right - minWidth);
      const y = clamp(from.y, area.top, area.bottom - minHeight);
      Object.assign(preferred, {
        x, y, width: clamp(from.width + dx, minWidth, area.right - x),
        height: clamp(from.height + dy, minHeight, area.bottom - y),
      });
    }
    fit();
  }

  function cancelDrag(): void {
    const previous = drag;
    drag = undefined;
    delete pane.dataset.moving;
    if (previous?.handle.hasPointerCapture(previous.id)) previous.handle.releasePointerCapture(previous.id);
  }

  const handles: [Operation, HTMLElement, HTMLElement][] = [["resize", resize, resize]];
  if (!options.dock) handles.push(["move", options.header, options.move]);
  for (const [operation, handle, keyButton] of handles) {
    handle.addEventListener("pointerdown", event => {
      if (event.button !== 0 || drag || close.contains(event.target as Node)) return;
      const area = bounds();
      if (!area) return;
      drag = { id: event.pointerId, originX: event.clientX, originY: event.clientY, frame: frame(area), handle };
      handle.setPointerCapture(event.pointerId);
      if (operation === "move") pane.dataset.moving = "";
      event.preventDefault();
    });
    handle.addEventListener("pointermove", event => {
      if (drag?.id !== event.pointerId) return;
      const area = bounds();
      if (area) adjust(operation, area, drag.frame, event.clientX - drag.originX, event.clientY - drag.originY);
    });
    handle.addEventListener("lostpointercapture", event => {
      if (drag?.id === event.pointerId) cancelDrag();
    });
    keyButton.addEventListener("keydown", event => {
      const step = 20;
      const horizontal = Number(event.key === "ArrowRight") - Number(event.key === "ArrowLeft");
      const vertical = options.dock ? 0 : Number(event.key === "ArrowDown") - Number(event.key === "ArrowUp");
      if (!horizontal && !vertical) return;
      const area = bounds();
      if (!area) return;
      event.preventDefault();
      adjust(operation, area, frame(area), horizontal * step, vertical * step);
    });
  }

  return { fit, cancelDrag };
}

export function showSourceWindow(pane: HTMLElement) {
  const mapViewport = pane.parentElement!;
  let viewport = mapViewport;
  const scrollArea = pane.closest(".map")!;
  const sidebar = document.getElementById("sidebar")!;
  const chat = document.getElementById("chat")!;
  const sidebarDivider = document.getElementById("sidebar-divider")!;
  const chatDivider = document.getElementById("chat-divider")!;
  const taskViews = document.getElementById("task-flow-views")!;
  const taskViewport = document.getElementById("task-current-panel")!;
  const mapSearch = document.querySelector(".map-search-fields")!;
  const mapControls = document.getElementById("map-view-controls")!;
  const { fit, cancelDrag } = showFloatingWindow(pane, {
    resize: document.getElementById("resize-node-source")!,
    close: document.getElementById("close-node-source")!,
    dock: "left",
    initialWidth: 480,
    minimumWidth: 320,
    bounds() {
      if (!viewport.clientWidth) return;
      const scene = viewport.getBoundingClientRect();
      const view = scrollArea.getBoundingClientRect();
      const left = sidebarDivider.hidden ? 0 : Math.max(0, sidebarDivider.getBoundingClientRect().right - scene.left);
      const right = chatDivider.hidden ? scene.width : Math.min(scene.width, chatDivider.getBoundingClientRect().left - scene.left);
      const toolbar = viewport === mapViewport ? mapSearch : !taskViews.hidden ? taskViews : undefined;
      const visibleTop = Math.max(view.top, toolbar?.getBoundingClientRect().bottom ?? 0);
      const top = Math.max(0, visibleTop - scene.top);
      const visibleBottom = viewport === mapViewport
        ? Math.min(view.bottom, mapControls.getBoundingClientRect().top) : view.bottom;
      const bottom = Math.min(scene.height, visibleBottom - scene.top);
      // 좁은 화면에서 패널이 지도 대부분을 덮으면 패널을 닫을 때 원래 위치를 다시 쓴다.
      const hasWidth = right - left >= 112;
      // 지도를 스크롤해 그래프를 벗어나는 동안에는 창도 지도와 함께 스크롤한다.
      const hasHeight = viewport === mapViewport || bottom - top >= 96;
      return {
        left: hasWidth ? left : 0, right: hasWidth ? right : scene.width,
        top: hasHeight ? top : 0, bottom: hasHeight ? bottom : scene.height,
      };
    },
  });
  const observer = new ResizeObserver(fit);
  observer.observe(viewport);
  observer.observe(scrollArea);
  observer.observe(sidebar);
  observer.observe(chat);
  observer.observe(document.getElementById("base-map")!);
  scrollArea.addEventListener("scroll", fit, { passive: true });
  function attach(container: HTMLElement): void {
    if (container === viewport) return;
    cancelDrag();
    observer.unobserve(viewport);
    viewport = container;
    viewport.append(pane);
    observer.observe(viewport);
  }

  return { fit, cancelDrag, attach };
}

type SyntaxToken = string | SyntaxToken[] | { type: string; content: SyntaxToken; alias?: string | string[] };
type SourcePrism = { languages: Record<string, object | undefined>; tokenize: (text: string, grammar: object) => SyntaxToken[] };
const sourceLanguages = new Map([["swift", "swift"], ["ts", "typescript"], ["tsx", "tsx"], ["js", "javascript"]]);

function tokenizeSource(path: string, text: string): SyntaxToken {
  const extension = path.slice(path.lastIndexOf(".") + 1);
  const language = sourceLanguages.get(extension);
  const prism = (window as Window & { Prism?: SourcePrism }).Prism;
  const grammar = language && prism?.languages[language];
  if (!prism || !grammar) return text;
  try {
    return prism.tokenize(text, grammar);
  } catch {
    return text;
  }
}

export function renderSourceCode(code: HTMLElement, path: string, text: string, highlightedLine?: number): HTMLElement | undefined {
  const content = document.createDocumentFragment();
  const mark = highlightedLine === undefined ? undefined : document.createElement("mark");
  if (mark) mark.className = "node-source-highlight";
  let line = 0;

  function append(token: SyntaxToken, classes: string[]): void {
    if (Array.isArray(token)) {
      token.forEach(part => append(part, classes));
      return;
    }
    if (typeof token !== "string") {
      append(token.content, [...classes, token.type, ...[token.alias ?? []].flat()]);
      return;
    }
    const lines = mark ? token.split("\n") : [token];
    for (const [index, part] of lines.entries()) {
      if (index) {
        line++;
        content.append("\n");
      }
      const parent = mark && line === highlightedLine ? mark : content;
      if (parent === mark && !mark.parentNode) content.append(mark);
      if (!part) continue;
      if (!classes.length) {
        parent.append(part);
        continue;
      }
      const span = document.createElement("span");
      span.className = `token ${classes.join(" ")}`;
      span.textContent = part;
      parent.append(span);
    }
  }

  append(tokenizeSource(path, text), []);
  code.replaceChildren(content);
  return mark;
}
