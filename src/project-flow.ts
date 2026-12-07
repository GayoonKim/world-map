import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import { watch } from "chokidar";
import type { FlowDiagram, KeyFlow, ProjectFlowLocation } from "./graph.js";
import { relativePath } from "./plan.js";
import { isAnalyzedSource, readSource } from "./sources.js";

type Request = { request: string; location?: ProjectFlowLocation; error?: string };

export async function watchProjectFlow(config: string, changed: () => void) {
  const filename = join(config, "project-flow-location.json");
  let current: Request | undefined;
  let revision = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function read(number: number): Promise<void> {
    let result: Request | undefined;
    try {
      const { request, repository, file, declaration } = JSON.parse(await readSource(config, filename));
      if (typeof request !== "string" || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(request) ||
          [repository, file, declaration].some(value => typeof value !== "string" || !value.trim() ||
            value.length > 1024 || /[\u0000-\u001f]/.test(value)) || !isAnalyzedSource(file)) throw new Error();
      result = { request, location: { repository, file: relativePath(file, "file"), declaration } };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        result = { request: randomUUID(), error: "대화에서 확인한 그래프 조회 위치가 올바른지 확인해 주세요." };
      }
    }
    if (number !== revision || JSON.stringify(result) === JSON.stringify(current)) return;
    current = result;
    changed();
  }
  const watcher = watch(config, {
    depth: 0, ignoreInitial: true, followSymlinks: false,
    ignored: path => path !== config && path !== filename,
  });
  watcher.on("all", () => {
    const number = ++revision;
    clearTimeout(timer);
    timer = setTimeout(() => void read(number), 70);
  });
  try { await once(watcher, "ready"); }
  catch (error) { await watcher.close(); throw error; }
  await read(revision);
  watcher.on("error", () => {
    revision++;
    current = { request: randomUUID(), error: "그래프 요청 파일을 감시할 수 없습니다. World Map을 다시 실행해 주세요." };
    changed();
  });
  return {
    view: () => current,
    close: () => { revision++; clearTimeout(timer); return watcher.close(); },
  };
}

function keyCondition(condition: string | undefined): string | undefined {
  return condition?.replace(/^[\d,]+바이트 (이하|초과|이상|미만)$/, "기준 $1");
}

export function projectKeyFlow(diagram: FlowDiagram): { flow: KeyFlow; files: string[] } {
  let remaining = 12;
  const files = new Set<string>();
  function reduce(source: FlowDiagram): KeyFlow {
    if (source.path) files.add(source.path);
    const chosen: KeyFlow["steps"] = [];
    let partial = Boolean(source.partial) || source.steps.some(step => step.unresolved && !step.implementation);
    const outgoing = new Map<string, FlowDiagram["links"]>();
    for (const link of source.links) {
      const links = outgoing.get(link.from) ?? [];
      links.push(link);
      outgoing.set(link.from, links);
    }
    const steps = source.steps.slice(1).filter(step => step.overviewLabel);
    const visible = steps.slice(0, remaining);
    remaining -= visible.length;
    if (visible.length < steps.length) partial = true;
    for (const step of visible) {
      const flow = step.implementation && reduce(step.implementation);
      chosen.push({ id: step.id, label: step.overviewLabel!, flow: flow?.steps.length || flow?.partial ? flow : undefined });
    }
    const ids = new Set(chosen.map(step => step.id));
    const links: KeyFlow["links"] = [];
    // 연결을 한 개만 가진 중간 단계를 건너뛸 때도 기존 분기 조건을 보존한다.
    for (const step of chosen) {
      for (const outgoingLink of outgoing.get(step.id) ?? []) {
        let { to, condition } = outgoingLink;
        const seen = new Set<string>();
        while (!ids.has(to) && !seen.has(to)) {
          seen.add(to);
          const next = outgoing.get(to);
          if (next?.length !== 1 || (condition && next[0].condition)) break;
          condition ??= next[0].condition;
          to = next[0].to;
        }
        if (ids.has(to)) links.push({ id: String(links.length), from: step.id, to, condition: keyCondition(condition) });
        else partial = true;
      }
    }
    return { steps: chosen, links, partial };
  }
  const flow = reduce(diagram);
  return { flow, files: [...files] };
}
