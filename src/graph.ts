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
  kind: "contains" | "calls";
  path: string;
  line: number;
}

export interface Graph {
  nodes: CodeNode[];
  relations: CodeRelation[];
  unresolvedCalls: number;
  syntaxIssues: number;
  http?: HttpFact[];
  firebaseCallables?: FirebaseCallableFact[];
}

export interface HttpFact {
  kind: "request" | "route";
  method: string;
  path: string;
  file: string;
  line: number;
}

export interface HttpConnection {
  from: string;
  to: string;
  method: string;
  path: string;
  ambiguous: boolean;
}

export interface FirebaseCallableFact {
  kind: "request" | "export";
  name: string;
  file: string;
  line: number;
}

export interface FirebaseCallableMatch {
  from: string;
  to: string;
  request: FirebaseCallableFact;
  target: FirebaseCallableFact;
  ambiguous: boolean;
}

export interface GroupView {
  repositories: { repository: RepositoryState; graph: Graph | null; publication?: string }[];
  connections: HttpConnection[];
  firebaseCandidates?: FirebaseCallableMatch[];
}

export interface RepositorySearch {
  publication?: string;
  matches: CodeNode[];
}

export interface FlowBases {
  flowBasis?: string;
  flowBases?: { typescript?: string; javascript?: string };
}

export interface PublishedImplementation {
  publication: string;
  flowBasis: string;
  node: string;
  diagram: FlowDiagram;
}

export interface SourceExcerpt {
  path: string;
  line: number;
  text: string;
}

export interface PublishedSource extends SourceExcerpt {
  publication: string;
  node: string;
}

export interface RepositoryState {
  id: string;
  path: string;
  status: "pending" | "analyzing" | "ready" | "failed";
  error?: string;
  watch?: { status: "interrupted"; reason: string } | { status: "recovering" };
  remoteError?: string;
}

interface AnalysisTarget {
  analysisId: string;
  sourcePath: string;
  databasePath: string;
}

export interface FlowDiagram {
  path?: string;
  sourceNode?: string;
  summary?: string;
  partial?: boolean;
  steps: { id: string; label: string; line?: number; note?: string; unresolved?: string; overviewLabel?: string; implementation?: FlowDiagram }[];
  links: { id: string; from: string; to: string; condition?: string }[];
}

export interface ProjectFlowLocation {
  repository: string;
  file: string;
  declaration: string;
}

export interface KeyFlow {
  steps: { id: string; label: string; flow?: KeyFlow }[];
  links: FlowDiagram["links"];
  partial?: boolean;
}

export interface ProjectFlowView {
  request?: string;
  repository?: string;
  publication?: string;
  node?: string;
  files?: string[];
  flow?: KeyFlow;
  pending?: boolean;
  error?: string;
}

export interface FlowLocation {
  task: string;
  workspace: string;
  file: string;
  declaration: string;
}

export interface CurrentFlowView {
  location: FlowLocation | null;
  request?: string;
  diagram?: FlowDiagram;
  pending?: boolean;
  error?: string;
  compare?: boolean;
  basis?: string;
  source?: { repository: string; publication: string };
  unavailable?: boolean;
}

interface ImplementationAnalysisRequest extends AnalysisTarget {
  mode: "implementation";
  target: string | Pick<ProjectFlowLocation, "file" | "declaration">;
  rootIdentity: { dev: number; ino: number };
  swiftOnly?: true;
}

interface SourceAnalysisRequest extends AnalysisTarget {
  mode: "source";
  target: string;
  rootIdentity: { dev: number; ino: number };
}

export type AnalysisRequest = ImplementationAnalysisRequest | SourceAnalysisRequest | (AnalysisTarget & (
  | { mode: "initial" }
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
  | { analysisId: string; ok: true; changed: boolean; parsedFiles: number; flowBasis: string; flowBases?: FlowBases["flowBases"]; replication?: Replication }
  | { analysisId: string; ok: true; implementation: FlowDiagram | "missing" | null; node?: string }
  | { analysisId: string; ok: true; source: SourceExcerpt | "missing" | null }
  | { analysisId: string; ok: false; error: string };
