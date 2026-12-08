import type { FlowBases } from "./graph.js";
import { isJavaScriptSource, isSwiftSource, isTypeScriptSource } from "./sources.js";

type PlanObject = Record<string, unknown>;
type SourceReference = { target: string; id: string };
type Step = { id: string; label: string; target?: string; detailFlow?: string; sourceStep?: SourceReference };
type Link = { id: string; from: string; to: string; condition?: string; sourceLink?: SourceReference };
type DetailStep = Step & {
  limit?: { value: number; unit: string };
  execution?: { mode: "serial" | "parallel"; maxConcurrent?: number };
  retryLimit?: number;
  undecided?: string;
};
type DetailLink = Link & { kind?: "data" | "repeat" | "wait" | "failure" };
type DetailFlow = { id: string; entry: string; summary?: string; steps: DetailStep[]; links: DetailLink[] };
type Target = { id: string; kind: "existing" | "planned"; workspace: string; file: string; name: string };
type Workspace = FlowBases & { id: string; repositoryId: string; path: string };

export function flowBasisForFile(bases: FlowBases | undefined, file: string): string | undefined {
  if (isSwiftSource(file)) return bases?.flowBasis;
  if (isTypeScriptSource(file)) return bases?.flowBases?.typescript;
  if (isJavaScriptSource(file)) return bases?.flowBases?.javascript;
}
type ImplementationTarget = { workspace: string; baseCommit: string };
export type PlanEffectReference = { entity: "step" | "link"; id: string };
type Effect = (PlanEffectReference & { operation: "add" | "remove" }) |
  { operation: "modify"; entity: "step"; id: string; label?: string; detailFlow?: string; removeDetailFlow?: true } |
  { operation: "modify"; entity: "link"; id: string; condition: string | undefined };
type PullRequestReference = { repository: string; number: number };
type Change = { id: string; reason: string; effects: Effect[]; pullRequests?: PullRequestReference[] };
type PhaseRef = { id: string; title: string; file: string; dependsOn: string[] };
type Definitions = { steps: Step[]; links: Link[]; targets: Target[]; detailFlows?: DetailFlow[] };

interface TaskPlanMetadata {
  id: string;
  title: string;
  changesExistingBehavior?: boolean;
  workspaces: Workspace[];
  implementation?: ImplementationTarget[];
  phases: PhaseRef[];
}

type FlowTaskPlan = TaskPlanMetadata & { initial: Definitions & { entry: string }; review?: never };
export type TaskPlan = FlowTaskPlan | (TaskPlanMetadata & { review: TaskReview; initial?: never });

export interface TaskReview {
  change: string;
  intent?: string;
  approach: {
    technology: string;
    method: string;
    reason: string;
    architectureImpact?: string;
    alternatives?: TaskReviewAlternative[];
  };
  examples: string[];
  analogy?: string;
  acceptance: string[];
}

export interface TaskReviewAlternative {
  name: string;
  selected?: boolean;
  intent: string;
  architectureImpact: string;
  advantages: string;
  disadvantages: string;
  tradeoff: string;
}

export interface PhasePlan extends Definitions {
  id: string;
  summary: string;
  currentFlowTarget?: string;
  changes: Change[];
}

type PreviewStep = Step & { change?: "add" | "modify"; labelOverride?: boolean; targetName?: string;
  targetLocation?: { workspace: string; file: string }; unresolved?: string };
export type PlanDetailPreview = Omit<DetailFlow, "steps"> & { steps: (DetailStep & PreviewStep)[] };

export interface PlanPreview {
  summary: string;
  currentFlowStart?: { workspace: string; file: string; declaration: string; basis?: string; previewSource?: string };
  steps: PreviewStep[];
  links: (Link & { change?: "add" | "modify"; conditionOverride?: boolean })[];
  detailFlows?: PlanDetailPreview[];
  reasons: string[];
  changes: { id: string; reason: string; effects: PlanEffectReference[] }[];
  removed: (PlanEffectReference & { label: string })[];
}

export interface TaskSummary {
  changes: string[];
  locations: { name: string; file: string }[];
}

export type CompletedTask = Pick<TaskItem, "key" | "title" | "summary">;

export interface TaskItem {
  key: string;
  id?: string;
  title: string;
  phases: { id: string; title: string }[];
  repositoryIds?: string[];
  canCompareCurrent: boolean;
  hasImplementation?: boolean;
  hasReview?: boolean;
  summary?: TaskSummary;
  error?: string;
}

export interface TaskList { tasks: TaskItem[]; revision: number; error?: string }
export interface TaskPreview {
  preview: PlanPreview | null;
  review?: TaskReview;
  planVersion?: string;
  error?: string;
  stale?: boolean;
}

export interface WorkspacePreparationView {
  planVersion: string;
  status: "review" | "preparing" | "ready" | "failed";
  workspaces: { repository: string; path: string; baseCommit: string }[];
  error?: string;
}

function object(value: unknown, field: string): PlanObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field}에 객체를 지정해 주세요.`);
  return value as PlanObject;
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) throw new Error(`${field}에 값을 지정해 주세요.`);
  return value.trim();
}

function list<T>(value: unknown, field: string, parse: (item: unknown, field: string) => T): T[] {
  if (!Array.isArray(value)) throw new Error(`${field}에 목록을 지정해 주세요.`);
  return value.map((item, index) => parse(item, `${field}[${index}]`));
}

function optionalText(value: unknown, field: string): string | undefined {
  return value === undefined ? undefined : text(value, field);
}

function sourceReference(value: unknown, at: string): SourceReference {
  const item = object(value, at);
  return { target: text(item.target, `${at}.target`), id: text(item.id, `${at}.id`) };
}

function step(value: unknown, at: string): Step {
  const item = object(value, at);
  return { id: text(item.id, `${at}.id`), label: text(item.label, `${at}.label`),
    target: optionalText(item.target, `${at}.target`), detailFlow: optionalText(item.detailFlow, `${at}.detailFlow`),
    ...(item.sourceStep === undefined ? {} : { sourceStep: sourceReference(item.sourceStep, `${at}.sourceStep`) }) };
}

function link(value: unknown, at: string): Link {
  const item = object(value, at);
  return { id: text(item.id, `${at}.id`), from: text(item.from, `${at}.from`), to: text(item.to, `${at}.to`),
    condition: optionalText(item.condition, `${at}.condition`),
    ...(item.sourceLink === undefined ? {} : { sourceLink: sourceReference(item.sourceLink, `${at}.sourceLink`) }) };
}

function count(value: unknown, field: string, minimum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`${field}에 ${minimum} 이상의 정수를 지정해 주세요.`);
  }
  return value;
}

function parseDetailStep(value: unknown, at: string): DetailStep {
  const item = object(value, at);
  if (item.sourceStep !== undefined) throw new Error(`${at}.sourceStep은 예정 흐름의 최상위 처리에 지정해 주세요.`);
  const result: DetailStep = step(item, at);
  if (item.limit !== undefined) {
    const limit = object(item.limit, `${at}.limit`);
    if (typeof limit.value !== "number" || !Number.isFinite(limit.value) || limit.value < 0) {
      throw new Error(`${at}.limit.value에 0 이상의 수를 지정해 주세요.`);
    }
    result.limit = { value: limit.value, unit: text(limit.unit, `${at}.limit.unit`) };
  }
  if (item.execution !== undefined) {
    const execution = object(item.execution, `${at}.execution`);
    if (execution.mode !== "serial" && execution.mode !== "parallel") {
      throw new Error(`${at}.execution.mode에 직렬 또는 병렬을 지정해 주세요.`);
    }
    result.execution = { mode: execution.mode };
    if (execution.maxConcurrent !== undefined) {
      if (execution.mode === "serial") throw new Error(`${at}.execution의 동시 실행 한도는 병렬 단계에 지정해 주세요.`);
      result.execution.maxConcurrent = count(execution.maxConcurrent, `${at}.execution.maxConcurrent`, 1);
    }
  }
  if (item.retryLimit !== undefined) result.retryLimit = count(item.retryLimit, `${at}.retryLimit`, 0);
  if (item.undecided !== undefined) result.undecided = text(item.undecided, `${at}.undecided`);
  return result;
}

function parseDetailLink(value: unknown, at: string): DetailLink {
  const item = object(value, at);
  if (item.sourceLink !== undefined) throw new Error(`${at}.sourceLink는 예정 흐름의 최상위 연결에 지정해 주세요.`);
  const { kind } = item;
  if (kind !== undefined && kind !== "data" && kind !== "repeat" && kind !== "wait" && kind !== "failure") {
    throw new Error(`${at}.kind에 데이터 전달, 반복, 완료 대기 또는 실패를 지정해 주세요.`);
  }
  return { ...link(item, at), kind };
}

function parseDetailFlow(value: unknown, at: string): DetailFlow {
  const item = object(value, at);
  return { id: text(item.id, `${at}.id`), entry: text(item.entry, `${at}.entry`),
    summary: optionalText(item.summary, `${at}.summary`), steps: list(item.steps, `${at}.steps`, parseDetailStep),
    links: list(item.links ?? [], `${at}.links`, parseDetailLink) };
}

export function relativePath(value: unknown, field: string): string {
  const path = text(value, field);
  if (/[\\:]/.test(path) || path.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error(`${field}은 기준 폴더 안의 상대 경로여야 합니다.`);
  }
  return path;
}

function unique<T extends { id: string }>(map: Map<string, T>, items: T[]): void {
  for (const item of items) {
    if (map.has(item.id)) throw new Error(`식별자 ${item.id}가 중복됩니다.`);
    map.set(item.id, item);
  }
}

function definitions(data: PlanObject, field: string): Definitions {
  return {
    steps: list(data.steps ?? [], `${field}.steps`, step),
    links: list(data.links ?? [], `${field}.links`, link),
    detailFlows: data.detailFlows === undefined ? undefined : list(data.detailFlows, `${field}.detailFlows`, parseDetailFlow),
    targets: list(data.targets ?? [], `${field}.targets`, (value, at) => {
      const item = object(value, at);
      if (item.kind !== "existing" && item.kind !== "planned") throw new Error(`${at}.kind는 기존 또는 예정 대상이어야 합니다.`);
      return { id: text(item.id, `${at}.id`), kind: item.kind, workspace: text(item.workspace, `${at}.workspace`),
        file: relativePath(item.file, `${at}.file`), name: text(item.name, `${at}.name`) };
    }),
  };
}

export const commonPlanName = "worldmap-task.json";
export const isPhaseFile = (file: string): boolean => /^worldmap-plan-[A-Za-z0-9_-]+\.json$/.test(file);

function reviewTextList(value: unknown, field: string): string[] {
  const entries = list(value, field, text);
  if (!entries.length) throw new Error(`${field}에 항목을 하나 이상 적어 주세요.`);
  return entries;
}

function parseReviewAlternative(value: unknown, field: string): TaskReviewAlternative {
  const option = object(value, field);
  const { selected } = option;
  if (selected !== undefined && typeof selected !== "boolean") {
    throw new Error(`${field}의 채택 여부를 true 또는 false로 지정해 주세요.`);
  }
  return {
    name: text(option.name, `${field}의 이름`),
    selected,
    intent: text(option.intent, `${field}의 동작 방식`),
    architectureImpact: text(option.architectureImpact, `${field}의 아키텍처 영향`),
    advantages: text(option.advantages, `${field}의 장점`),
    disadvantages: text(option.disadvantages, `${field}의 단점`),
    tradeoff: text(option.tradeoff, `${field}의 트레이드오프`),
  };
}

function parseReview(value: unknown): TaskReview {
  const review = object(value, "작업 설명");
  const approach = object(review.approach, "구현 방식과 이유");
  const alternatives = approach.alternatives === undefined ? undefined : list(approach.alternatives, "검토한 대안", parseReviewAlternative);
  if (alternatives && alternatives.filter(option => option.selected).length > 1) {
    throw new Error("검토한 대안의 채택안은 한 개만 지정해 주세요.");
  }
  return {
    change: text(review.change, "변경 내용"),
    intent: optionalText(review.intent, "작업 의도"),
    approach: {
      technology: text(approach.technology, "사용 기술"),
      method: text(approach.method, "구현 방식"),
      reason: text(approach.reason, "선택 이유"),
      architectureImpact: optionalText(approach.architectureImpact, "기존 아키텍처에 미치는 영향"),
      alternatives,
    },
    examples: reviewTextList(review.examples, "사용 예시"),
    analogy: optionalText(review.analogy, "비유"),
    acceptance: reviewTextList(review.acceptance, "완료 기준"),
  };
}

export function parseTaskPlan(value: unknown): TaskPlan {
  const data = object(value, "공통 계획");
  if (data.schemaVersion !== 1 && data.schemaVersion !== 2) {
    throw new Error("공통 계획의 schemaVersion은 1 또는 2여야 합니다.");
  }
  const { changesExistingBehavior } = data;
  if (changesExistingBehavior !== undefined && typeof changesExistingBehavior !== "boolean") {
    throw new Error("changesExistingBehavior는 true 또는 false여야 합니다.");
  }
  const workspaces = list(data.workspaces, "작업 공간", (value, at) => {
    const item = object(value, at);
    const flowBasis = optionalText(item.flowBasis, `${at}.flowBasis`);
    if (flowBasis && !/^[a-f0-9]{64}$/.test(flowBasis)) throw new Error(`${at}.flowBasis의 공개 흐름 기준을 확인해 주세요.`);
    let flowBases: FlowBases["flowBases"];
    if (item.flowBases !== undefined) {
      const bases = object(item.flowBases, `${at}.flowBases`);
      flowBases = {};
      for (const language of ["typescript", "javascript"] as const) {
        const field = `${at}.flowBases.${language}`;
        const basis = optionalText(bases[language], field);
        if (!basis) continue;
        if (!/^[a-f0-9]{64}$/.test(basis)) throw new Error(`${field}의 공개 흐름 기준을 확인해 주세요.`);
        flowBases[language] = basis;
      }
      if (!Object.keys(flowBases).length) throw new Error(`${at}.flowBases에 공개 흐름 기준을 지정해 주세요.`);
    }
    return { id: text(item.id, `${at}.id`), repositoryId: text(item.repositoryId, `${at}.repositoryId`),
      path: relativePath(item.path, `${at}.path`), ...(flowBasis ? { flowBasis } : {}), ...(flowBases ? { flowBases } : {}) };
  });
  unique(new Map(), workspaces);
  const implementation = data.implementation === undefined ? undefined : list(data.implementation, "수정 대상", (value, at) => {
    const item = object(value, at);
    const workspace = text(item.workspace, `${at}.workspace`);
    const baseCommit = text(item.baseCommit, `${at}.baseCommit`);
    if (!workspaces.some(space => space.id === workspace)) throw new Error(`${at}의 작업 공간 ${workspace}를 찾을 수 없습니다.`);
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseCommit)) {
      throw new Error(`${at}에 검토한 기준 커밋의 전체 ID를 지정해 주세요.`);
    }
    return { workspace, baseCommit };
  });
  const selectedSpaces = workspaces.filter(space => implementation?.some(target => target.workspace === space.id));
  if (implementation && (selectedSpaces.length !== implementation.length ||
      new Set(selectedSpaces.map(space => space.repositoryId)).size !== selectedSpaces.length ||
      selectedSpaces.some(space => selectedSpaces.some(other => other !== space &&
        (other.path === space.path || other.path.startsWith(`${space.path}/`)))))) {
    throw new Error("수정 대상의 저장소와 작업 공간은 한 번씩만 지정하고 경로를 겹치지 않게 해 주세요.");
  }
  const phases = list(data.phases, "세부 계획", (value, at) => {
    const item = object(value, at);
    const file = text(item.file, `${at}.file`);
    if (!isPhaseFile(file)) throw new Error(`${at}.file은 같은 작업 폴더 안의 세부 계획 이름이어야 합니다.`);
    return { id: text(item.id, `${at}.id`), title: text(item.title, `${at}.title`), file,
      dependsOn: list(item.dependsOn ?? [], `${at}.dependsOn`, text) };
  });
  if (!phases.length) throw new Error("공통 계획에 세부 계획을 하나 이상 지정해 주세요.");
  unique(new Map(), phases);
  if (new Set(phases.map(({ file }) => file)).size !== phases.length) throw new Error("세부 계획 파일이 중복됩니다.");
  const plan = { id: text(data.id, "작업 ID"), title: text(data.title, "작업 이름"),
    changesExistingBehavior, workspaces, implementation, phases };
  if (data.schemaVersion === 2) return { ...plan, review: parseReview(data.review) };
  const initial = object(data.initial, "초기 흐름");
  return { ...plan, initial: { ...definitions(initial, "초기 흐름"), entry: text(initial.entry, "초기 진입 항목") } };
}

export function parsePhasePlan(value: unknown, id: string, format: "flow" | "review" = "flow"): PhasePlan {
  const data = object(value, "세부 계획");
  if (data.id !== id) throw new Error(`세부 계획 ID가 공통 계획의 ${id}와 일치해야 합니다.`);
  const changes = list(data.changes, "변경", (value, at) => {
    const item = object(value, at);
    const pullRequests = item.pullRequests === undefined ? undefined : list(item.pullRequests, `${at}.pullRequests`, (value, at) => {
      const reference = object(value, at);
      const repository = text(reference.repository, `${at}.repository`);
      if (!/^[a-z\d-]+\/(?!\.{1,2}$)[a-z\d_.-]+$/i.test(repository)) {
        throw new Error(`${at}.repository에 owner/repo 형식의 GitHub 저장소명을 지정해 주세요.`);
      }
      return { repository, number: count(reference.number, `${at}.number`, 1) };
    });
    return { id: text(item.id, `${at}.id`), reason: text(item.reason, `${at}.reason`),
      ...(pullRequests === undefined ? {} : { pullRequests }),
      effects: format === "review" ? [] : list<Effect>(item.effects, `${at}.effects`, (value, at) => {
        const effect = object(value, at);
        if (effect.entity !== "step" && effect.entity !== "link") throw new Error(`${at}.entity를 지원하지 않습니다.`);
      const id = text(effect.id, `${at}.id`);
      if (effect.operation === "add" || effect.operation === "remove") {
        return { operation: effect.operation, entity: effect.entity, id };
      }
      if (effect.operation !== "modify") throw new Error(`${at}.operation을 지원하지 않습니다.`);
      const remove = list(effect.remove === undefined ? [] : effect.remove, `${at}.remove`, text);
      if (effect.entity === "step") {
        const removeDetailFlow = remove.length === 1 && remove[0] === "detailFlow" && effect.detailFlow === undefined;
        if (remove.length && !removeDetailFlow) throw new Error(`${at}에서 하위 흐름의 연결과 제거를 구분해 주세요.`);
        const label = optionalText(effect.label, `${at}.label`);
        const detailFlow = optionalText(effect.detailFlow, `${at}.detailFlow`);
        if (!label && !detailFlow && !removeDetailFlow) throw new Error(`${at}에 처리 설명 또는 하위 흐름 변경을 지정해 주세요.`);
        return { operation: "modify", entity: "step", id, label, detailFlow, removeDetailFlow: removeDetailFlow ? true : undefined };
      }
      const clearsCondition = remove.length === 1 && remove[0] === "condition";
      if (remove.length && (!clearsCondition || effect.condition !== undefined)) {
        throw new Error(`${at}에서 조건의 설정과 제거를 구분해 주세요.`);
      }
      return { operation: "modify", entity: "link", id,
        condition: clearsCondition ? undefined : text(effect.condition, `${at}.condition`) };
      }) };
  });
  if (format === "review") {
    return { id, summary: text(data.summary, "세부 계획 설명"), changes, steps: [], links: [], targets: [] };
  }
  const currentFlowTarget = data.currentFlowTarget === undefined ? undefined : text(data.currentFlowTarget, "현재 구현의 시작 대상");
  return { id, summary: text(data.summary, "세부 계획 설명"), currentFlowTarget, changes, ...definitions(data, "세부 계획") };
}

export function phaseOrder(task: TaskPlan, id: string): PhaseRef[] {
  const byId = new Map(task.phases.map((phase) => [phase.id, phase]));
  const active = new Set<string>();
  const done = new Set<string>();
  const ordered: PhaseRef[] = [];
  function visit(next: string) {
    if (done.has(next)) return;
    const phase = byId.get(next);
    if (!phase) throw new Error(`세부 계획 또는 선행 계획 ${next}를 찾을 수 없습니다.`);
    if (active.has(next)) throw new Error(`세부 계획 ${next}의 선행 관계가 순환합니다.`);
    active.add(next);
    for (const prerequisite of phase.dependsOn) visit(prerequisite);
    active.delete(next);
    done.add(next);
    ordered.push(phase);
  }
  visit(id);
  return ordered;
}

function flowOrder(entry: string, steps: ReadonlySet<string>, links: DetailLink[], context = ""): string[] {
  if (!steps.has(entry)) throw new Error(`${context}활성 흐름에 진입 항목이 없습니다.`);
  const outgoing = new Map<string, string[]>();
  for (const { from, to, kind } of links) {
    if (!steps.has(from) || !steps.has(to)) throw new Error(`${context}연결 ${from} → ${to}의 처리 항목을 찾을 수 없습니다.`);
    if (kind === "data") continue;
    const next = outgoing.get(from) ?? [];
    next.push(to);
    outgoing.set(from, next);
  }
  const order = new Set([entry]);
  for (const step of order) for (const next of outgoing.get(step) ?? []) order.add(next);
  if (order.size !== steps.size) throw new Error(`${context}진입 항목에서 연결되지 않은 처리 항목이 있습니다.`);
  return Array.from(order);
}

export function composePreview(task: FlowTaskPlan, phases: PhasePlan[]): PlanPreview {
  const selected = phases.at(-1);
  if (!selected) throw new Error("세부 계획을 선택해 주세요.");
  const targets = new Map<string, Target>();
  const steps = new Map<string, Step>();
  const links = new Map<string, Link>();
  const details = new Map<string, DetailFlow>();
  const changes = new Map<string, Change>();
  unique(targets, task.initial.targets);
  unique(steps, task.initial.steps);
  unique(links, task.initial.links);
  unique(details, task.initial.detailFlows ?? []);
  const initialSteps = new Map(steps);
  const initialLinks = new Map(links);
  const activeSteps = new Set(steps.keys());
  const activeLinks = new Set(links.keys());
  const removedSteps = new Set<string>();
  const removedLinks = new Set<string>();
  const labelsOverridden = new Set<string>();
  const conditionsOverridden = new Set<string>();
  for (const phase of phases) {
    unique(targets, phase.targets);
    unique(steps, phase.steps);
    unique(links, phase.links);
    unique(details, phase.detailFlows ?? []);
    unique(changes, phase.changes);
    for (const { effects } of phase.changes) for (const effect of effects) {
      const { id, entity, operation } = effect;
      const definitions = entity === "step" ? steps : links;
      const active = entity === "step" ? activeSteps : activeLinks;
      const removed = entity === "step" ? removedSteps : removedLinks;
      if (operation === "add" && definitions.has(id) && !active.has(id)) {
        active.add(id);
        removed.delete(id);
      } else if (operation === "remove" && active.delete(id)) {
        removed.add(id);
      } else if (operation === "modify" && active.has(id)) {
        if (effect.entity === "step") {
          const previous = steps.get(id)!;
          if (effect.label !== undefined) labelsOverridden.add(id);
          steps.set(id, { ...previous, label: effect.label ?? previous.label,
            detailFlow: effect.removeDetailFlow ? undefined : effect.detailFlow ?? previous.detailFlow });
        } else {
          conditionsOverridden.add(id);
          links.set(id, { ...links.get(id)!, condition: effect.condition });
        }
      } else {
        throw new Error(`변경에 지정한 ${id}를 적용할 수 없습니다.`);
      }
    }
  }
  const workspaceIds = new Set(task.workspaces.map(({ id }) => id));
  for (const target of targets.values()) if (!workspaceIds.has(target.workspace)) {
    throw new Error(`대상 ${target.id}의 작업 공간 ${target.workspace}를 찾을 수 없습니다.`);
  }
  const connections: PlanPreview["links"] = [...activeLinks].map((id) => {
    const link = links.get(id)!;
    const initial = initialLinks.get(id);
    const conditionOverride = Boolean(link.sourceLink && conditionsOverridden.has(id));
    return { ...link, change: !initial ? "add" : conditionOverride || initial.condition !== link.condition ? "modify" : undefined,
      ...(conditionOverride ? { conditionOverride } : {}) };
  });
  function attachTarget<T extends Step>(step: T): T & PreviewStep {
    if (!step.target) return step;
    const target = targets.get(step.target);
    if (!target) throw new Error(`처리 항목 ${step.id}의 대상 ${step.target}을 찾을 수 없습니다.`);
    return { ...step, targetName: target.name, targetLocation: { workspace: target.workspace, file: target.file },
      unresolved: target.kind === "existing" ? "기준 코드 확인 필요" : undefined };
  }
  const shownSteps: PlanPreview["steps"] = flowOrder(task.initial.entry, activeSteps, connections).map(id => {
    const step = steps.get(id)!;
    const initial = initialSteps.get(id);
    const labelOverride = Boolean(step.sourceStep && labelsOverridden.has(id));
    const change = !initial ? "add" : labelOverride || initial.label !== step.label ? "modify" : undefined;
    return { ...attachTarget(step), change, ...(labelOverride ? { labelOverride } : {}) };
  });
  const detailFlows: PlanDetailPreview[] = [];
  const visiting = new Set<string>();
  const done = new Set<string>();
  const pending: { id: string; leave: boolean }[] = [];
  for (const { detailFlow } of shownSteps) if (detailFlow) pending.push({ id: detailFlow, leave: false });
  while (pending.length) {
    const { id, leave } = pending.pop()!;
    if (leave) { visiting.delete(id); done.add(id); continue; }
    if (done.has(id)) continue;
    if (visiting.has(id)) throw new Error(`하위 흐름 ${id}의 펼침 참조가 순환합니다.`);
    const detail = details.get(id);
    if (!detail) throw new Error(`하위 흐름 ${id}를 공통 계획이나 선택 단계의 유효한 계획에서 찾을 수 없습니다.`);
    const localSteps = new Map<string, DetailStep>();
    unique(localSteps, detail.steps);
    unique(new Map(), detail.links);
    const ordered = flowOrder(detail.entry, new Set(localSteps.keys()), detail.links, `하위 흐름 ${id} / `);
    detailFlows.push({ ...detail, steps: ordered.map(stepId => attachTarget(localSteps.get(stepId)!)) });
    visiting.add(id);
    pending.push({ id, leave: true });
    for (const child of detail.steps) if (child.detailFlow) pending.push({ id: child.detailFlow, leave: false });
  }
  const removed: PlanPreview["removed"] = [...removedSteps].map(id => ({ entity: "step", id, label: steps.get(id)!.label }));
  const stepLabel = (id: string) => steps.get(id)?.label ?? `대상 미확인 (${id})`;
  for (const id of removedLinks) {
    const { from, to, condition } = links.get(id)!;
    const direction = condition ? ` (${condition}) → ` : " → ";
    removed.push({ entity: "link", id, label: `${stepLabel(from)}${direction}${stepLabel(to)}` });
  }
  const start = selected.currentFlowTarget ? targets.get(selected.currentFlowTarget) : undefined;
  if (selected.currentFlowTarget && start?.kind !== "existing") {
    throw new Error("현재 구현의 시작 대상에는 세부 계획과 선행 계획에서 확인되는 기존 코드 대상을 지정해 주세요.");
  }
  const sourceReferences = [...shownSteps.map(({ sourceStep }) => sourceStep), ...connections.map(({ sourceLink }) => sourceLink)]
    .filter(reference => reference !== undefined);
  if (sourceReferences.length && !start) throw new Error("예정 흐름에 기존 처리와 연결을 참조하려면 현재 구현의 시작 대상을 지정해 주세요.");
  for (const { target } of sourceReferences) if (targets.get(target)?.kind !== "existing") {
    throw new Error(`예정 흐름이 참조하는 기존 함수 대상 ${target}을 찾을 수 없습니다.`);
  }
  const basis = start && flowBasisForFile(task.workspaces.find(space => space.id === start.workspace), start.file);
  return { summary: selected.summary, steps: shownSteps, links: connections,
    ...(detailFlows.length ? { detailFlows } : {}),
    currentFlowStart: start && { workspace: start.workspace, file: start.file, declaration: start.name,
      ...(basis ? { basis } : {}),
      ...(sourceReferences.length ? { previewSource: start.id } : {}) },
    reasons: [...changes.values()].map(({ reason }) => reason),
    changes: [...changes.values()].map(({ id, reason, effects }) => ({ id, reason,
      effects: effects.map(({ id, entity }) => ({ id, entity })) })), removed };
}
