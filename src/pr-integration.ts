import { sha, type FinishRecord } from "./finish-record.js";
import type { PullRequestReference } from "./plan.js";
import type { MergedPull } from "./remote-sync.js";
import type { CompletionPlan } from "./tasks.js";

export function phaseIntegration(plan: CompletionPlan, record: FinishRecord | undefined,
  branch: (reference: PullRequestReference) => string | undefined) {
  const scope = record?.id === plan.id && record.task.key === plan.key
    ? record.scopes[JSON.stringify(plan.phaseId ?? null)] : undefined;
  const current = scope?.plan === plan.planVersion && scope.completion === plan.completionVersion &&
    (scope.approvedVersion === undefined || scope.approvedVersion === plan.approvalVersion);
  const confirmed: MergedPull[] = [];
  const pending: PullRequestReference[] = [];
  for (const reference of plan.references) {
    const { repository, number } = reference;
    const id = JSON.stringify([repository, number]);
    const target = branch(reference);
    const approval = current && scope.pulls.includes(id) ? record?.approvals[id] : undefined;
    const proof = target && approval && sha(approval.head) && target === approval.branch && approval.completion === plan.completionVersion
      ? record?.pulls.find(pull => pull.repository === repository && pull.number === number &&
        pull.base === target && pull.head === approval.head && sha(pull.merge)) : undefined;
    if (proof) confirmed.push(proof);
    else pending.push(reference);
  }
  return { status: pending.length || !confirmed.length ? "waiting" as const : "confirmed" as const,
    required: plan.references.length, confirmed, pending };
}
