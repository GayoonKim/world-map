import type { ReviewView } from "./pr-review.js";

type PlanObject = Record<string, unknown>;
type Workspace = { id: string; repositoryId: string; path: string };
type ImplementationTarget = { workspace: string; baseCommit: string };
export type PullRequestReference = { repository: string; number: number };
export type IssueAcceptance = { text: string } | { test: { phaseId: string; name: string } };
export type IssueDecision = { id: string; behavior: string; acceptance: IssueAcceptance[] };
type Change = { id: string; reason: string; pullRequests?: PullRequestReference[]; issueDecisions?: IssueDecision[] };

export const validIssueId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value) && value.length <= 80;
type PhaseRef = { id: string; title: string; file: string; dependsOn: string[] };
export interface TaskPlan {
  schemaVersion: 2 | 3;
  id: string;
  title: string;
  workspaces: Workspace[];
  implementation?: ImplementationTarget[];
  delivery?: "shared" | "separate";
  phases: PhaseRef[];
  jointChecks?: JointCheck[];
  review: TaskReview;
}

export interface TaskReview {
  problem?: string;
  change: string;
  intent?: string;
  insight?: string;
  approach?: PlanApproach;
  examples?: string[];
  analogy?: string;
  acceptance: string[];
  tests?: PlannedTest[];
}

interface PlanApproach {
  technology: string;
  method: string;
  reason: string;
  architectureImpact?: string;
  alternatives?: TaskReviewAlternative[];
}

export interface PlannedTest {
  name: string;
  steps: string;
  expected: string;
  basis?: string;
}

export interface JointCheck {
  id: string;
  title: string;
  phaseIds: string[];
  tests: PlannedTest[];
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

export interface PhasePlan {
  id: string;
  summary: string;
  workspaces?: string[];
  insight?: string;
  acceptance?: string[];
  approach?: PlanApproach;
  changes: Change[];
  tests?: PlannedTest[];
}

export interface TaskSummary {
  changes: string[];
  locations: { name: string; file: string }[];
}

export type CompletedTask = Pick<TaskItem, "key" | "title" | "summary">;

export type PhaseScope = {
  id: string;
  title: string;
  repositoryIds: string[];
  unassigned: boolean;
  hasJointChecks: boolean;
};

export interface TaskItem {
  key: string;
  id?: string;
  title: string;
  phases: PhaseScope[];
  repositoryIds?: string[];
  hasImplementation?: boolean;
  hasJointChecks?: boolean;
  summary?: TaskSummary;
  reviewStatus?: ReviewView["status"];
  finish?: { merged: number; required: number; error?: string };
  error?: string;
}

export interface TaskList { tasks: TaskItem[]; revision: number; error?: string }
export type PhasePreview = PhaseScope & Pick<PhasePlan, "summary" | "approach" | "insight" | "acceptance"> & {
  changes: { id: string; reason: string }[]; tests?: PlannedTest[];
};

export interface TaskPreview {
  schemaVersion?: TaskPlan["schemaVersion"];
  review?: TaskReview;
  phases?: PhasePreview[];
  jointChecks?: JointCheck[];
  pullReviews?: ReviewView[];
  pullReviewError?: string;
  planVersion?: string;
  error?: string;
  stale?: boolean;
}

export interface WorkspacePreparationView {
  planVersion: string;
  status: "review" | "preparing" | "ready" | "failed";
  workspaces: { repository: string; path: string; baseCommit: string; phaseId?: string }[];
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

function count(value: unknown, field: string, minimum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`${field}에 ${minimum} 이상의 정수를 지정해 주세요.`);
  }
  return value;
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

function parsePlannedTests(value: unknown, label = "테스트 계획"): PlannedTest[] | undefined {
  if (value === undefined) return;
  return list(value, label, (value, field) => {
    const test = object(value, field);
    return {
      name: text(test.name, `${field}의 검증 대상`),
      steps: text(test.steps, `${field}의 실행 조건과 절차`),
      expected: text(test.expected, `${field}의 기대 결과`),
      basis: optionalText(test.basis, `${field}의 운영 근거`),
    };
  });
}

function parsePlanApproach(value: unknown, field: string): PlanApproach {
  const approach = object(value, field);
  const alternatives = approach.alternatives === undefined ? undefined : list(approach.alternatives, `${field}의 검토한 대안`, parseReviewAlternative);
  if (alternatives && alternatives.filter(option => option.selected).length > 1) {
    throw new Error(`${field}에서 검토한 대안의 채택안은 한 개만 지정해 주세요.`);
  }
  return {
    technology: text(approach.technology, `${field}의 사용 기술`),
    method: text(approach.method, `${field}의 구현 방식`),
    reason: text(approach.reason, `${field}의 선택 이유`),
    architectureImpact: optionalText(approach.architectureImpact, `${field}의 기존 아키텍처에 미치는 영향`),
    alternatives,
  };
}

function parseReview(value: unknown, version: TaskPlan["schemaVersion"]): TaskReview {
  const review = object(value, "작업 설명");
  const legacy = version === 2;
  if (legacy && review.insight !== undefined) {
    throw new Error("개발자 관점을 사용하려면 공통 계획과 세부 계획을 schemaVersion 3에 맞춰 작성해 주세요.");
  }
  return {
    problem: legacy ? optionalText(review.problem, "해결할 문제") : text(review.problem, "해결할 문제"),
    change: text(review.change, "변경 내용"),
    intent: optionalText(review.intent, "작업 의도"),
    insight: legacy ? undefined : text(review.insight, "개발자 관점"),
    approach: !legacy && review.approach === undefined ? undefined : parsePlanApproach(review.approach, "구현 방식과 이유"),
    examples: !legacy && review.examples === undefined ? undefined : reviewTextList(review.examples, "사용 예시"),
    analogy: optionalText(review.analogy, "비유"),
    acceptance: reviewTextList(review.acceptance, "완료 기준"),
    tests: parsePlannedTests(review.tests),
  };
}

export function parseTaskPlan(value: unknown): TaskPlan {
  const data = object(value, "공통 계획");
  const { schemaVersion } = data;
  if (schemaVersion !== 2 && schemaVersion !== 3) {
    throw new Error("공통 계획은 설명형 schemaVersion 2 또는 3으로 작성해 주세요.");
  }
  const workspaces = list(data.workspaces, "작업 공간", (value, at) => {
    const item = object(value, at);
    return { id: text(item.id, `${at}.id`), repositoryId: text(item.repositoryId, `${at}.repositoryId`),
      path: relativePath(item.path, `${at}.path`) };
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
  const jointChecks = data.jointChecks === undefined ? undefined : list(data.jointChecks, "공동 검증", (value, field) => {
    const group = object(value, field);
    const id = text(group.id, `${field}의 ID`);
    const title = text(group.title, `공동 검증 ${id}의 제목`);
    const phaseIds = reviewTextList(group.phaseIds, `공동 검증 ${id}의 세부 계획 ID`);
    if (new Set(phaseIds).size !== phaseIds.length) {
      throw new Error(`공동 검증 ${id}에서 중복된 세부 계획 ID를 제거해 주세요.`);
    }
    for (const phaseId of phaseIds) {
      if (!phases.some(phase => phase.id === phaseId)) {
        throw new Error(`공동 검증 ${id}의 세부 계획 ${phaseId}를 찾을 수 없습니다. 공통 계획의 단계 ID를 확인해 주세요.`);
      }
    }
    const tests = parsePlannedTests(group.tests);
    if (!tests?.length) throw new Error(`공동 검증 ${id}에 검사를 하나 이상 지정해 주세요.`);
    return { id, title, phaseIds, tests };
  });
  if (jointChecks) unique(new Map(), jointChecks);
  const delivery = data.delivery;
  if (delivery !== undefined && delivery !== "shared" && delivery !== "separate") {
    throw new Error("PR 제출 단위를 shared 또는 separate로 지정해 주세요.");
  }
  return { schemaVersion, id: text(data.id, "작업 ID"), title: text(data.title, "작업 이름"),
    workspaces, implementation, delivery, phases, jointChecks, review: parseReview(data.review, schemaVersion) };
}

export function parsePhasePlan(value: unknown, id: string, version: TaskPlan["schemaVersion"] = 2): PhasePlan {
  const label = `세부 계획 ${id}`;
  const data = object(value, label);
  if (data.id !== id) throw new Error(`세부 계획 ID가 공통 계획의 ${id}와 일치해야 합니다.`);
  const legacy = version === 2;
  if (legacy && (data.insight !== undefined || data.acceptance !== undefined)) {
    throw new Error(`세부 계획 ${id}의 개발자 관점과 완료 기준은 공통 계획의 schemaVersion 3에서 사용해 주세요.`);
  }
  const changes = list(data.changes, `${label}의 변경`, (value, at) => {
    const item = object(value, at);
    const pullRequests = item.pullRequests === undefined ? undefined : list(item.pullRequests, `${at}.pullRequests`, (value, at) => {
      const reference = object(value, at);
      const repository = text(reference.repository, `${at}.repository`);
      if (!/^[a-z\d-]+\/(?!\.{1,2}$)[a-z\d_.-]+$/i.test(repository)) {
        throw new Error(`${at}.repository에 owner/repo 형식의 GitHub 저장소명을 지정해 주세요.`);
      }
      return { repository, number: count(reference.number, `${at}.number`, 1) };
    });
    const issueDecisions = item.issueDecisions === undefined ? undefined :
      list<IssueDecision>(item.issueDecisions, `${at}.issueDecisions`, (value, at) => {
        const decision = object(value, at);
        if (!validIssueId(decision.id)) throw new Error(`${at}.id에 고정 쟁점 ID를 지정해 주세요.`);
        const acceptance = list<IssueAcceptance>(decision.acceptance, `${at}.acceptance`, (value, at) => {
          const criterion = object(value, at);
          if (criterion.test === undefined) return { text: text(criterion.text, `${at}.text`) };
          if (criterion.text !== undefined) throw new Error(`${at}에는 기준이나 기존 테스트 참조 하나를 지정해 주세요.`);
          const test = object(criterion.test, at);
          return { test: { phaseId: text(test.phaseId, `${at}.test.phaseId`), name: text(test.name, `${at}.test.name`) } };
        });
        if (!acceptance.length) throw new Error(`${at}.acceptance에 합격 기준을 지정해 주세요.`);
        return { id: decision.id, behavior: text(decision.behavior, `${at}.behavior`), acceptance };
      });
    return { id: text(item.id, `${at}.id`), reason: text(item.reason, `${at}.reason`), pullRequests, issueDecisions };
  });
  if (!legacy && !changes.length) throw new Error(`${label}에 변경 내용을 하나 이상 적어 주세요.`);
  const workspaces = data.workspaces === undefined ? undefined : list(data.workspaces, `${label}의 작업 공간`, text);
  if (workspaces && (!workspaces.length || new Set(workspaces).size !== workspaces.length)) {
    throw new Error(`${label}의 작업 공간을 하나 이상 지정하고 중복을 제거해 주세요.`);
  }
  return { id, summary: text(data.summary, `${label}의 설명`), workspaces,
    insight: legacy ? undefined : text(data.insight, `${label}의 개발자 관점`),
    acceptance: legacy ? undefined : reviewTextList(data.acceptance, `${label}의 완료 기준`),
    approach: data.approach === undefined ? undefined : parsePlanApproach(data.approach, `${label}의 구현 상세`),
    changes, tests: parsePlannedTests(data.tests, `${label}의 테스트 계획`) };
}

export function phaseScope(plan: TaskPlan, phase: PhasePlan): PhaseScope {
  const ref = plan.phases.find(({ id }) => id === phase.id)!;
  if (plan.schemaVersion === 3 && new Set(plan.workspaces.map(space => space.repositoryId)).size > 1 &&
      phase.workspaces?.length !== 1) {
    throw new Error(`세부 계획 ${phase.id}에 담당 작업 공간을 하나만 지정해 주세요.`);
  }
  const spaces = plan.workspaces.filter(space => !phase.workspaces || phase.workspaces.includes(space.id));
  if (phase.workspaces && spaces.length !== phase.workspaces.length) {
    const missing = phase.workspaces.find(id => !spaces.some(space => space.id === id));
    throw new Error(`세부 계획 ${phase.id}의 작업 공간 ${missing}을 찾을 수 없습니다. 공통 계획의 작업 공간 ID를 확인해 주세요.`);
  }
  const repositoryIds = [...new Set(spaces.map(space => space.repositoryId))];
  const hasJointChecks = Boolean(plan.jointChecks?.some(check => check.phaseIds.includes(ref.id)));
  return { id: ref.id, title: ref.title, repositoryIds, unassigned: repositoryIds.length > 1, hasJointChecks };
}

export function phaseOrder(task: TaskPlan, id: string): PhaseRef[] {
  const byId = new Map(task.phases.map((phase) => [phase.id, phase]));
  const active = new Set<string>();
  const done = new Set<string>();
  const ordered: PhaseRef[] = [];
  function visit(next: string) {
    if (done.has(next)) return;
    const phase = byId.get(next);
    if (!phase) throw new Error(`세부 계획 또는 선행 계획 ${next}를 찾을 수 없습니다. 선행 단계 ID를 확인해 주세요.`);
    if (active.has(next)) throw new Error(`세부 계획 ${next}의 선행 관계가 순환합니다. 순환하는 선행 단계 지정을 제거해 주세요.`);
    active.add(next);
    for (const prerequisite of phase.dependsOn) visit(prerequisite);
    active.delete(next);
    done.add(next);
    ordered.push(phase);
  }
  visit(id);
  return ordered;
}
