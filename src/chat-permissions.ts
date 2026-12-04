const modes = {
  ask: { permissions: ":workspace", approvalPolicy: "on-request", approvalsReviewer: "user" },
  automatic: { permissions: ":workspace", approvalPolicy: "on-request", approvalsReviewer: "auto_review" },
  full: { permissions: ":danger-full-access", approvalPolicy: "never" },
} as const;

export type PermissionMode = keyof typeof modes;
export type PermissionSettings = { permissions?: string; approvalPolicy?: string; approvalsReviewer?: string };
export type PermissionProfile = { id: string; description?: string; allowed: boolean };
export type PermissionProfiles = {
  threadId: string;
  profiles: PermissionProfile[];
  modes: { id: PermissionMode; allowed: boolean }[];
  current?: string;
  currentMode?: PermissionMode;
  next?: boolean;
};

export function modeSettings(value: string): PermissionSettings | undefined {
  return Object.hasOwn(modes, value) ? modes[value as PermissionMode] : undefined;
}

export function permissionMatches(current: PermissionSettings | undefined, requested: PermissionSettings): boolean {
  return Boolean(current) && (!requested.permissions || current?.permissions === requested.permissions) &&
    (!requested.approvalPolicy || current?.approvalPolicy === requested.approvalPolicy) &&
    (!requested.approvalsReviewer || current?.approvalsReviewer === requested.approvalsReviewer);
}

export function currentPermissionMode(settings: PermissionSettings | undefined): PermissionMode | undefined {
  return (Object.keys(modes) as PermissionMode[]).find(mode => permissionMatches(settings, modes[mode]));
}

export function availablePermissionModes(profiles: Map<string, PermissionProfile>, requirements: Record<string, unknown> | undefined,
  automatic: boolean): PermissionProfiles["modes"] {
  const allows = (values: unknown, value: string): boolean => values == null || (Array.isArray(values) && values.includes(value));
  return (Object.keys(modes) as PermissionMode[]).map(id => {
    const { permissions, approvalPolicy, approvalsReviewer } = modes[id] as PermissionSettings;
    const allowed = Boolean(permissions && approvalPolicy && profiles.get(permissions)?.allowed && requirements &&
      allows(requirements.allowedApprovalPolicies, approvalPolicy) &&
      (!approvalsReviewer || allows(requirements.allowedApprovalsReviewers, approvalsReviewer)) &&
      (id !== "automatic" || automatic));
    return { id, allowed };
  });
}
