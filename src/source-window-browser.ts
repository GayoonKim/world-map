type Bounds = { left: number; top: number; right: number; bottom: number };
type Frame = { x: number; y: number; width: number; height: number };
type Operation = "move" | "resize";

const margin = 8;
const minimumWidth = 360;
const minimumHeight = 240;
const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

export function showSourceWindow(pane: HTMLElement) {
  let viewport = pane.parentElement!;
  const scrollArea = pane.closest(".map")!;
  const sidebar = document.getElementById("sidebar")!;
  const chat = document.getElementById("chat")!;
  const sidebarDivider = document.getElementById("sidebar-divider")!;
  const chatDivider = document.getElementById("chat-divider")!;
  const taskViews = document.getElementById("task-flow-views")!;
  const taskViewport = document.getElementById("task-current-panel")!;
  const header = document.getElementById("node-source-header")!;
  const move = document.getElementById("move-node-source")!;
  const resize = document.getElementById("resize-node-source")!;
  const close = document.getElementById("close-node-source")!;
  const preferred: Omit<Frame, "x" | "y"> & Partial<Pick<Frame, "x" | "y">> = { width: 600, height: 420 };
  let drag: { id: number; originX: number; originY: number; frame: Frame; handle: HTMLElement } | undefined;

  function bounds(): Bounds {
    const scene = viewport.getBoundingClientRect();
    const view = scrollArea.getBoundingClientRect();
    const left = sidebarDivider.hidden ? 0 : Math.max(0, sidebarDivider.getBoundingClientRect().right - scene.left);
    const right = chatDivider.hidden ? scene.width : Math.min(scene.width, chatDivider.getBoundingClientRect().left - scene.left);
    const visibleTop = viewport === taskViewport && !taskViews.hidden
      ? Math.max(view.top, taskViews.getBoundingClientRect().bottom) : view.top;
    const top = Math.max(0, visibleTop - scene.top);
    const bottom = Math.min(scene.height, view.bottom - scene.top);
    // 좁은 화면에서 패널이 지도 대부분을 덮으면 패널을 닫을 때 원래 위치를 다시 쓴다.
    const hasWidth = right - left >= 112;
    // 지도를 스크롤해 그래프를 벗어나는 동안에는 창도 지도와 함께 스크롤한다.
    const hasHeight = bottom - top >= 96;
    return {
      left: (hasWidth ? left : 0) + margin, right: (hasWidth ? right : scene.width) - margin,
      top: (hasHeight ? top : 0) + margin, bottom: (hasHeight ? bottom : scene.height) - margin,
    };
  }

  function frame(area: Bounds): Frame {
    const width = Math.min(preferred.width, area.right - area.left);
    const height = Math.min(preferred.height, area.bottom - area.top);
    return {
      x: clamp(preferred.x ?? area.right - width, area.left, area.right - width),
      y: clamp(preferred.y ?? area.top, area.top, area.bottom - height), width, height,
    };
  }

  function fit(): void {
    if (pane.hidden || !viewport.clientWidth) return;
    const { x, y, width, height } = frame(bounds());
    Object.assign(pane.style, { left: `${x}px`, top: `${y}px`, width: `${width}px`, height: `${height}px` });
  }

  function adjust(operation: Operation, from: Frame, dx: number, dy: number): void {
    const area = bounds();
    if (operation === "move") {
      const { width, height } = frame(area);
      preferred.x = clamp(from.x + dx, area.left, area.right - width);
      preferred.y = clamp(from.y + dy, area.top, area.bottom - height);
    } else {
      const minWidth = Math.min(minimumWidth, area.right - area.left);
      const minHeight = Math.min(minimumHeight, area.bottom - area.top);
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

  for (const [operation, handle, keyButton] of [["move", header, move], ["resize", resize, resize]] as const) {
    handle.addEventListener("pointerdown", event => {
      if (event.button !== 0 || drag || close.contains(event.target as Node)) return;
      drag = { id: event.pointerId, originX: event.clientX, originY: event.clientY, frame: frame(bounds()), handle };
      handle.setPointerCapture(event.pointerId);
      if (operation === "move") pane.dataset.moving = "";
      event.preventDefault();
    });
    handle.addEventListener("pointermove", event => {
      if (drag?.id !== event.pointerId) return;
      adjust(operation, drag.frame, event.clientX - drag.originX, event.clientY - drag.originY);
    });
    handle.addEventListener("lostpointercapture", event => {
      if (drag?.id === event.pointerId) cancelDrag();
    });
    keyButton.addEventListener("keydown", event => {
      const step = 20;
      const horizontal = Number(event.key === "ArrowRight") - Number(event.key === "ArrowLeft");
      const vertical = Number(event.key === "ArrowDown") - Number(event.key === "ArrowUp");
      if (!horizontal && !vertical) return;
      event.preventDefault();
      adjust(operation, frame(bounds()), horizontal * step, vertical * step);
    });
  }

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
