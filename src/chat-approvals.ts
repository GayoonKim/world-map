import { basename, dirname } from "node:path";

type ObjectValue = Record<string, unknown>;
type Field = { label: string; text: string };
type Choice = { label: string; response: object; scope?: string; description?: string };
export type Approval = {
  id: string; itemId?: string; title: string; target?: Field; reason?: string;
  details: (Field | string)[]; choices: string[]; choiceScopes?: Record<number, string>;
  choiceDescriptions?: Record<number, string>; answered?: boolean;
};
type Request = { title: string; target?: Field; reason: string; details: Field[]; choices: Choice[] };
const object = (value: unknown): ObjectValue => value && typeof value === "object" && !Array.isArray(value)
  ? value as ObjectValue : {};
const text = (value: unknown): string => typeof value === "string" ? value : "";
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(part => typeof part === "string");
const later = "같은 Codex 설정을 쓰는 이후 대화에도 적용될 수 있습니다.";
const once = "이번 요청 허용";

function permissionsFields(permissions: ObjectValue): Field[] | undefined {
  if (Object.keys(permissions).some(key => key !== "fileSystem" && key !== "network")) return;
  const fileSystem = object(permissions.fileSystem);
  const network = object(permissions.network);
  if ((permissions.fileSystem != null && fileSystem !== permissions.fileSystem) ||
      (permissions.network != null && network !== permissions.network) ||
      Object.keys(network).some(key => key !== "enabled") ||
      (network.enabled != null && typeof network.enabled !== "boolean") ||
      Object.keys(fileSystem).some(key => !["read", "write", "globScanMaxDepth", "entries"].includes(key)) ||
      (fileSystem.globScanMaxDepth !== undefined &&
        (typeof fileSystem.globScanMaxDepth !== "number" || !Number.isSafeInteger(fileSystem.globScanMaxDepth) ||
          fileSystem.globScanMaxDepth < 0))) return;
  const fields: Field[] = [];
  for (const [key, label] of [["read", "읽기"], ["write", "쓰기"]]) {
    const paths = fileSystem[key];
    if (paths == null) continue;
    if (!strings(paths) || paths.some(path => !path.trim())) return;
    for (const path of paths) fields.push({ label, text: path });
  }
  if (fileSystem.entries !== undefined) {
    if (!Array.isArray(fileSystem.entries)) return;
    for (const raw of fileSystem.entries) {
      const entry = object(raw);
      const label = { read: "읽기", write: "쓰기", deny: "접근 제외" }[text(entry.access) as "read" | "write" | "deny"];
      const path = object(entry.path);
      const special = object(path.value);
      const kinds: ReadonlyMap<string, string> = new Map([
        ["root", "전체 파일 시스템"], ["minimal", "최소 기본 경로"], ["project_roots", "프로젝트 경로"],
        ["tmpdir", "시스템 임시 폴더"], ["slash_tmp", "/tmp"],
      ]);
      const location = path.type === "path" ? text(path.path) : path.type === "glob_pattern" ? text(path.pattern) :
        path.type === "special" ? [kinds.get(text(special.kind)), text(special.subpath)].filter(Boolean).join(" / ") : "";
      if (!["read", "write", "deny"].includes(text(entry.access)) || !location.trim() ||
          (path.type === "special" && !kinds.has(text(special.kind)))) return;
      const field = { label: path.type === "glob_pattern" ? `${label} 패턴` : label, text: location };
      if (!fields.some(item => item.label === field.label && item.text === field.text)) fields.push(field);
    }
  }
  if (fileSystem.globScanMaxDepth !== undefined) fields.push({ label: "패턴 검사 깊이", text: String(fileSystem.globScanMaxDepth) });
  if (network.enabled !== null && network.enabled !== undefined) {
    fields.push({ label: "네트워크", text: network.enabled ? "접속 허용 요청" : "접속 제한" });
  }
  return fields;
}

function permissionRequest(params: ObjectValue): Request | undefined {
  const permissions = object(params.permissions);
  if (permissions !== params.permissions) return;
  const fields = permissionsFields(permissions);
  if (!fields?.length) return;
  const files = fields.filter(({ label }) => label === "읽기" || label === "쓰기" || label.endsWith("패턴"));
  const includesNetwork = fields.some(({ label }) => label === "네트워크");
  const title = files.length ? includesNetwork ? "추가 파일 및 네트워크 접근 요청" : "추가 파일 접근 요청" : "추가 네트워크 접근 요청";
  const target = files.length === 1 && !includesNetwork
    ? { label: files[0].label, text: basename(files[0].text) || files[0].text }
    : files.length ? { label: "대상", text: `파일 접근 ${files.length}건${includesNetwork ? ", 네트워크 접속" : ""}` }
    : { label: "대상", text: "네트워크 접속" };
  const grant = Object.fromEntries(Object.entries(permissions).filter(([, value]) => value != null));
  return { title, target, reason: text(params.reason), details: [
    { label: "작업 위치", text: text(params.cwd) }, ...fields,
  ], choices: [
    { label: once, response: { permissions: grant, scope: "turn", strictAutoReview: false } },
    { label: "이번 요청 허용 및 엄격한 자동 검토", description: "이 요청의 이후 명령을 실행 전에 자동 검토합니다.",
      response: { permissions: grant, scope: "turn", strictAutoReview: true } },
    { label: "이 세션 동안 허용", response: { permissions: grant, scope: "session", strictAutoReview: false } },
    { label: "거절", response: { permissions: {}, scope: "turn", strictAutoReview: false } },
  ] };
}

function connectorRequest(params: ObjectValue): Request | undefined {
  const meta = object(params._meta);
  const schema = object(params.requestedSchema);
  const tool = text(meta.tool_title) || text(meta.tool_name);
  const app = text(meta.connector_name) || text(params.serverName);
  if (params.mode !== "form" || meta.codex_approval_kind !== "mcp_tool_call" || !tool || !app ||
      schema.type !== "object" || Object.keys(object(schema.properties)).length || schema.required != null &&
      (!Array.isArray(schema.required) || schema.required.length)) return;
  const modes = Array.isArray(meta.persist) ? meta.persist : [meta.persist];
  const choices: Choice[] = [{ label: once, response: { action: "accept", content: null, _meta: null } }];
  if (modes.includes("session")) choices.push({ label: "이 세션 동안 허용",
    response: { action: "accept", content: null, _meta: { persist: "session" } } });
  if (modes.includes("always")) choices.push({ label: "이후에도 이 도구 허용", description: later,
    response: { action: "accept", content: null, _meta: { persist: "always" } } });
  choices.push({ label: "취소", response: { action: "cancel", content: null,
    _meta: { codex_approval_cancellation_reason: "user" } } });
  return { title: "연결 앱 작업 승인", target: { label: app, text: tool }, reason: text(params.message), choices, details: [
    { label: "도구 입력", text: text(meta.tool_params_display) ||
      (meta.tool_params == null ? "" : JSON.stringify(meta.tool_params, null, 2)) },
  ] };
}

export function approvalRequest(method: string | undefined, params: ObjectValue, files: string[]): Request | undefined {
  if (method === "item/permissions/requestApproval") return permissionRequest(params);
  if (method === "mcpServer/elicitation/request") return connectorRequest(params);
  const command = method === "item/commandExecution/requestApproval";
  const file = method === "item/fileChange/requestApproval";
  if (!command && !file) return;
  const network = object(params.networkApprovalContext);
  const host = text(network.host);
  const protocol = text(network.protocol);
  const protocolLabel = protocol === "socks5Tcp" ? "SOCKS5 TCP" : protocol === "socks5Udp" ? "SOCKS5 UDP" : protocol.toUpperCase();
  const networkTarget = { label: "접속 대상", text: [protocolLabel, host].filter(Boolean).join(" ") };
  const working = { label: "작업 위치", text: text(params.cwd) };
  const grant = { label: "권한 범위", text: text(params.grantRoot) };
  const folder = files.length ? dirname(files[0]) : "";
  const sharedFolder = folder !== "." && files.every(path => dirname(path) === folder) ? folder : "";
  const fileTarget = { label: "변경 대상", text: files.length === 1 ? files[0] :
    [`파일 ${files.length}개`, sharedFolder].filter(Boolean).join(" / ") };
  const additional = params.additionalPermissions == null ? [] : permissionsFields(object(params.additionalPermissions));
  if (!additional) return;
  const decisions = Array.isArray(params.availableDecisions) ? params.availableDecisions :
    file || (!host && !params.proposedExecpolicyAmendment && !params.additionalPermissions)
      ? ["accept", "acceptForSession", "decline", "cancel"] : [];
  const labels = new Map([["accept", once], ["decline", "거절"], ["cancel", "취소"],
    ["acceptForSession", host ? "이 대화에서 같은 호스트 허용" :
      additional.length ? "이 세션 동안 같은 권한 허용" : "이 대화에서 같은 범위 허용"]]);
  const choices: Choice[] = [];
  for (const decision of decisions) {
    const response = { decision };
    const label = labels.get(text(decision));
    if (label) { choices.push({ label, response }); continue; }
    const prefix = object(object(decision).acceptWithExecpolicyAmendment).execpolicy_amendment;
    if (command && strings(prefix) && prefix.length) {
      choices.push({ label: "명령 허용 규칙 추가", response, scope: JSON.stringify(prefix, null, 2), description: later });
      continue;
    }
    const amendment = object(object(decision).applyNetworkPolicyAmendment).network_policy_amendment;
    const rule = object(amendment);
    if (command && host && protocol && text(rule.host) && (rule.action === "allow" || rule.action === "deny")) {
      choices.push({ label: rule.action === "allow" ? "이 호스트의 이후 접속 허용" : "이 호스트의 이후 접속 차단",
        response, scope: [protocolLabel, text(rule.host)].join(" "),
        description: rule.action === "allow" ? `이번 접속도 허용합니다. ${later}` : `이번 접속도 차단합니다. ${later}` });
      continue;
    }
    return;
  }
  if (!choices.length) return;
  const terminal = params.kind === "writeStdin";
  return {
    title: file ? "파일 변경 승인" : host ? "네트워크 접근 승인" : terminal ? "터미널 입력 승인" : "명령 실행 승인",
    target: host ? networkTarget : files.length ? fileTarget : grant.text ? grant : working,
    reason: text(params.reason),
    choices,
    details: [
      { label: terminal ? "터미널 입력" : "실행 명령", text: command ? text(params.command) : "" },
      ...(host ? [networkTarget] : []), working, grant, { label: "변경 파일", text: files.join("\n") }, ...additional,
    ],
  };
}
