export interface CodeNode {
  id: string;
  kind: "file" | "type" | "function";
  label: string;
  path: string;
  line: number;
}

export interface CodeRelation {
  from: string;
  to: string;
  kind: "contains" | "calls" | "callback";
  path: string;
  line: number;
}

export interface Graph {
  nodes: CodeNode[];
  relations: CodeRelation[];
  unresolvedCalls: number;
  syntaxIssues: number;
  http?: HttpFact[];
}

export interface HttpFact {
  kind: "request" | "route";
  method: string;
  path: string;
  file: string;
  line: number;
  anchor?: { node: string; operation: string };
}

export interface HttpConnection {
  from: string;
  to: string;
  method: string;
  path: string;
  ambiguous: boolean;
}

export const trackedFileId = (path: string): string => "tracked-file:" + path;

export interface ManualConnection {
  id: string;
  from: { repository: string; node: string };
  to: { repository: string; node: string };
  http?: { method: string; path: string };
}

export type ConnectionEvidence = ManualConnection["from"] & { path: string; line: number; lines: number; digest: string };
export type EvidenceResult = { evidence: ConnectionEvidence; line: number | null };

export interface GroupView {
  repositories: {
    repository: RepositoryState;
    graph: Graph | null;
    publication?: string;
    trackedPaths?: string[];
  }[];
  connections: HttpConnection[];
  manualConnections?: ManualConnection[];
}

export interface RepositorySearch {
  publication?: string;
  matches: CodeNode[];
}

export interface SourceExcerpt {
  path: string;
  line: number;
  text: string;
}

export interface UnresolvedCallSite {
  caller: string;
  path: string;
  line: number;
  label: string;
}

export interface PublishedSource extends SourceExcerpt {
  publication: string;
  node: string;
  unresolvedSites?: UnresolvedCallSite[];
}

export interface RepositoryState {
  id: string;
  path: string;
  mapExpandedPaths?: string[];
  status: "pending" | "analyzing" | "ready" | "failed";
  error?: string;
  watch?: { status: "interrupted" | "failed"; reason: string } | { status: "recovering" };
  remoteError?: string;
}

interface AnalysisTarget {
  analysisId: string;
  sourcePath: string;
  databasePath: string;
}

export interface AnalysisRuleInput {
  path: string;
  digest: string | null;
}

interface SourceAnalysisRequest extends AnalysisTarget {
  mode: "source";
  target: string;
  rootIdentity: { dev: number; ino: number };
}

export type AnalysisRequest = SourceAnalysisRequest | (AnalysisTarget & { evidence?: ConnectionEvidence[] } & (
  | { mode: "initial"; allowEmpty?: boolean }
  | { mode: "recover"; baseDatabasePath: string }
  | { mode: "update"; baseDatabasePath: string; changedPaths: string[] }
));

export interface Replication {
  method: "cow" | "copy";
  databaseBytes: number;
  milliseconds: number;
  spaceRequiredBytes?: number;
}

export type AnalysisResult =
  | { analysisId: string; ok: true; changed: boolean; parsedFiles: number; replication?: Replication;
      ruleInputs?: AnalysisRuleInput[]; evidence?: EvidenceResult[] }
  | { analysisId: string; ok: true; source: (SourceExcerpt & Pick<PublishedSource, "unresolvedSites">) | "missing" | null }
  | { analysisId: string; ok: false; error: string };
