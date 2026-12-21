import { mapViewLeaseMilliseconds, type MapOperation, type MapSelection, type MapViewSnapshot } from "./mcp-contract.js";

type Page = {
  selection(): MapSelection;
  restore(selection: MapSelection): Promise<void>;
  showFlow(input: Record<string, unknown>, restoring?: boolean): { nodes: number; connections: number } | undefined;
};
type Credentials = { viewId: string; token: string };

export function connectMcpView(graphFetch: (path: string, init?: RequestInit) => Promise<Response>, events: EventTarget, page: Page) {
  const documentId = crypto.randomUUID();
  const key = (id: string) => "world-map-mcp-view-" + id;
  let credentials: Credentials | undefined;
  let snapshot: MapViewSnapshot | undefined;
  let pending = Promise.resolve();
  let selectionSnapshot = "";
  let installed = "";
  let taskProgress = "";
  const dismissed = new Map<string, MapOperation["status"]>();
  let renderedFlow = "";
  let visibleFlow: { operationId?: string } | undefined;
  let restoringFlow = false;
  let initialized = false;
  let retry: number | undefined;

  const panel = document.createElement("section");
  panel.className = "mcp-operation-panel";
  panel.hidden = true;
  panel.setAttribute("aria-label", "World Map MCP 실행");
  document.body.append(panel);

  function fragment() { return new URLSearchParams(location.hash.slice(1)); }
  function remember(viewId: string, detachPairing: boolean) {
    const hash = fragment();
    hash.set("wmView", viewId);
    if (detachPairing) hash.delete("wmConnect");
    history.replaceState(history.state, "", location.pathname + location.search + "#" + hash.toString());
  }

  async function call(action: string, fields?: object, keepalive = false) {
    const response = await graphFetch("/api/mcp/view", {
      method: "POST", headers: { "Content-Type": "application/json" }, keepalive,
      body: JSON.stringify({ documentId, ...credentials, ...fields, action }),
    }).catch(error => {
      if (error instanceof TypeError) {
        throw new Error("World Map 서버에 연결할 수 없습니다. Codex에서 World Map을 다시 열어 주세요.", { cause: error });
      }
      throw error;
    });
    const result = await response.json() as MapViewSnapshot & { token?: string; error?: string };
    if (!response.ok) throw new BrowserRequestError(response.status, result.error ?? "World Map 연결을 확인해 주세요.");
    return result;
  }

  function enqueue(run: () => Promise<void>, visible = true) {
    pending = pending.catch(() => {}).then(run).catch(error => {
      if (!visible && !fragment().has("wmConnect") && !snapshot?.connected) return;
      panel.hidden = false;
      const notice = document.createElement("p");
      notice.setAttribute("role", "alert");
      notice.textContent = error instanceof Error ? error.message : "World Map 연결을 확인해 주세요.";
      panel.replaceChildren(notice);
      installed = "";
    });
  }

  async function update(next: MapViewSnapshot, restore = false) {
    const previous = snapshot;
    snapshot = next;
    if (next.connected && (restore || (previous && next.selectionRevision !== previous.selectionRevision &&
        JSON.stringify(page.selection()) === selectionSnapshot && JSON.stringify(next.selection) !== selectionSnapshot))) {
      await page.restore(next.selection);
    }
    selectionSnapshot = JSON.stringify(next.selection);
    const flow = next.operations.find(item => item.kind === "show_code_flow" && item.status === "running" && "flow" in item) as
      (MapOperation & { flow: Record<string, unknown> }) | undefined;
    if (restore) restoringFlow = Boolean(next.flow);
    if (flow && renderedFlow !== flow.operationId) {
      restoringFlow = false;
      try {
        const result = page.showFlow(flow.flow);
        if (result) {
          renderedFlow = flow.operationId;
          visibleFlow = { operationId: flow.operationId };
          await update(await call("rendered", { operationId: flow.operationId, ...result }));
        }
      } catch (error) {
        renderedFlow = flow.operationId;
        await update(await call("rendered", { operationId: flow.operationId, error: error instanceof Error ? error.message : "흐름을 표시할 수 없습니다." }));
      }
    } else if (restoringFlow && next.flow) {
      try {
        if (page.showFlow(next.flow, true)) {
          restoringFlow = false;
          visibleFlow = { operationId: next.flowOperationId };
        }
      } catch { restoringFlow = false; }
    }
    const progress = snapshot.taskProgress ?? [];
    const serialized = JSON.stringify(progress);
    if (serialized !== taskProgress) {
      taskProgress = serialized;
      events.dispatchEvent(new CustomEvent("mcp-task-progress", { detail: progress }));
    }
    render(snapshot);
  }

  function render(view: MapViewSnapshot) {
    const candidates = view.operations.filter(op => op.approvalMode !== "codex" && dismissed.get(op.operationId) !== op.status &&
      (op.kind !== "show_code_flow" || op.status === "failed" || op.status === "expired"));
    const operation = candidates.find(op => op.status === "awaiting_approval") ?? candidates.at(-1);
    const fingerprint = JSON.stringify([view.connected, operation]);
    if (fingerprint === installed) return;
    installed = fingerprint;
    panel.hidden = !view.connected || !operation;
    panel.replaceChildren();
    if (panel.hidden || !operation) return;
    const heading = document.createElement("h2");
    heading.textContent = operation.kind === "prepare_task" ? "작업 공간 준비" :
      operation.kind === "finish_pr" ? "PR 마무리" :
      operation.kind === "add_repository" ? "저장소 추가" : "코드 흐름";
    const body = document.createElement("p");
    body.textContent = operation.title;
    panel.append(heading, body);
    if (operation.status === "awaiting_approval") {
      const details = document.createElement("ul");
      for (const detail of operation.details) {
        const row = document.createElement("li");
        row.textContent = detail;
        details.append(row);
      }
      const approve = document.createElement("button");
      approve.type = "button";
      approve.textContent = "실행 승인";
      const decline = document.createElement("button");
      decline.type = "button";
      decline.textContent = "거절";
      const decide = (action: string) => {
        approve.disabled = decline.disabled = true;
        enqueue(async () => {
          await publishSelection();
          if (action === "approve" && JSON.stringify(page.selection()) !== selectionSnapshot) {
            throw new Error("선택한 작업이 바뀌었습니다. 현재 선택과 실행 대상을 다시 확인해 주세요.");
          }
          await update(await call(action, { operationId: operation.operationId, selectionRevision: snapshot?.selectionRevision }));
        });
      };
      approve.addEventListener("click", () => decide("approve"));
      decline.addEventListener("click", () => decide("decline"));
      panel.append(details, approve, decline);
      return;
    }
    const message = document.createElement("p");
    message.setAttribute("role", operation.status === "failed" ? "alert" : "status");
    message.textContent = operation.error ?? (
      operation.status === "running" ? (typeof operation.result?.reason === "string" ? operation.result.reason :
        operation.kind === "add_repository" ? "저장소를 복제해 지도를 만들고 있습니다." : "승인한 작업을 실행하고 있습니다.") :
      operation.status === "expired" ? "승인 시간이 지났습니다. 대화에서 다시 요청해 주세요." :
      operation.status === "rejected" ? "실행 요청을 거절했습니다." :
      operation.kind === "prepare_task" ? "전용 worktree를 준비했습니다." :
      operation.kind === "add_repository" ? "저장소를 지도에 추가했습니다." :
      operation.result?.taskCompleted ? "지도 반영과 작업 정리를 마쳤습니다." :
      operation.result?.phaseCompleted ? "지도에 반영하고 이 단계의 작업 공간을 정리했습니다." : "PR을 병합했습니다. 남은 PR을 확인해 주세요.");
    panel.append(message);
    if (Array.isArray(operation.result?.worktrees)) {
      const paths = document.createElement("ul");
      for (const workspace of operation.result.worktrees as {path: string}[]) {
        const line = document.createElement("li");
        const path = document.createElement("code");
        path.textContent = workspace.path;
        line.append(path);
        paths.append(line);
      }
      panel.append(paths);
    }
    const dismiss = document.createElement("button");
    dismiss.type = "button";
    dismiss.textContent = "닫기";
    dismiss.addEventListener("click", () => {
      dismissed.set(operation.operationId, operation.status);
      render(view);
    });
    panel.append(dismiss);
  }

  async function publishSelection() {
    if (!initialized || !snapshot) return;
    const selection = page.selection();
    if (JSON.stringify(selection) === selectionSnapshot) return;
    restoringFlow = false;
    await update(await call("select", { selection, selectionRevision: snapshot.selectionRevision }));
  }

  async function initialize() {
    if (!credentials) {
      const existing = fragment().get("wmView");
      const token = existing && localStorage.getItem(key(existing));
      if (existing && token) credentials = { viewId: existing, token };
    }
    if (credentials) {
      try { await update(await call("snapshot"), !initialized); }
      catch (error) {
        if (!(error instanceof BrowserRequestError)) throw error;
        if (error.status === 409 && !initialized && !fragment().has("wmConnect")) {
          const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
          const waitUntil = Date.now() + (navigation?.type === "reload" ? mapViewLeaseMilliseconds + 1000 : 750);
          let restored = false;
          do {
            await new Promise<void>(resolve => { retry = window.setTimeout(resolve, 500); });
            try {
              await update(await call("snapshot"), true);
              restored = true;
            } catch (retryError) {
              if (!(retryError instanceof BrowserRequestError) || retryError.status !== 409) throw retryError;
            }
          } while (!restored && Date.now() < waitUntil);
          if (!restored) {
            const created = await call("create");
            if (!created.token) throw error;
            credentials = { viewId: created.viewId, token: created.token };
            localStorage.setItem(key(created.viewId), created.token);
            await update(created);
          }
        } else if (error.status === 403 && !fragment().has("wmConnect")) credentials = undefined;
        else throw error;
      }
    }
    if (!credentials) {
      if (fragment().get("wmView") && fragment().has("wmConnect")) throw new Error("연결 주소를 지정된 기존 World Map 탭에서 열어 주세요.");
      const created = await call("create");
      if (!created.token) throw new Error("World Map 탭을 식별할 수 없습니다.");
      credentials = { viewId: created.viewId, token: created.token };
      localStorage.setItem(key(created.viewId), created.token);
      await update(created);
    }
    initialized = true;
    remember(credentials.viewId, false);
    const pairing = fragment().get("wmConnect");
    if (pairing) {
      await publishSelection();
      await update(await call("claim", { pairing }));
      remember(credentials.viewId, true);
    }
  }

  window.addEventListener("hashchange", () => { if (fragment().has("wmConnect")) enqueue(initialize); });
  events.addEventListener("open", () => enqueue(initialize, false));
  events.addEventListener("mcp-selection", () => {
    if (initialized) enqueue(publishSelection, false);
  });
  events.addEventListener("map-flow-dismissed", () => {
    restoringFlow = false;
    const flow = visibleFlow;
    visibleFlow = undefined;
    if (!initialized || !flow) return;
    enqueue(async () => update(await call("dismiss_flow", flow)));
  });
  events.addEventListener("mcp-view", event => {
    try {
      if (JSON.parse((event as MessageEvent<string>).data).viewId === credentials?.viewId && credentials) {
        enqueue(async () => { await publishSelection(); await update(await call("snapshot")); });
      }
    } catch { /* Ignore a notification that does not identify this view. */ }
  });
  const heartbeat = window.setInterval(() => {
    if (initialized) enqueue(async () => { await publishSelection(); await update(await call("snapshot")); }, false);
  }, 4000);
  window.addEventListener("pagehide", event => {
    if (event.persisted) return;
    window.clearInterval(heartbeat);
    window.clearTimeout(retry);
    if (credentials) void call("release", undefined, true).catch(() => {});
  });
}

class BrowserRequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
