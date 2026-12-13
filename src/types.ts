export interface Span {
  file: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}
export interface Instance {
  id: string;
  parent: string | null;
  path: string[];
  name: string;
  kind: string;
  definition: string;
  specialization?: string;
  location: Span | null;
  instantiation: Span | null;
  parameters: Record<string, string>;
}
export interface Binding {
  state: "matched" | "ambiguous" | "unmapped" | "width_mismatch" | string;
  method?: string;
  waves: Wave[];
}
export interface SymbolInfo {
  id: string;
  binding?: Binding;
  definition?: string;
  instance: string;
  path: string[];
  name: string;
  location: Span | null;
  width: number | null;
  direction: string;
  kind: string;
  dtype: string;
  arrayRanges?: [number, number][];
  packedRanges?: [number, number][];
  signed?: boolean;
}
export interface ParentConnection {
  instance: string;
  port: string;
  location: Span;
  symbol: SymbolInfo | null;
}
export interface Project {
  buildId: string;
  name: string;
  manifest: string;
  root: string;
  tool: string;
  instanceCount: number;
  symbolCount: number;
  cacheHit: boolean;
  offline?: boolean;
  canRebuild?: boolean;
  seconds: number;
  diagnostics: string[];
  sourceChanges: { path: string }[];
  files: { id: string; path: string }[];
  waveform: string | null;
  adapter?: { frozen: boolean; executable: string };
}
export interface Wave {
  path: string[];
  width: number | null;
  range?: [number, number] | null;
  signal?: string;
}
export interface WaveIdentity {
  path: string;
  hash: string;
  provenance: "verified" | "mismatch" | "unverified";
}
export interface Snapshot {
  loaded: boolean;
  sidePanelVisible: boolean;
  variables: Wave[];
  displayed: { id: number; path: string[]; label: string }[];
  selected: string[] | null;
  cursor: string | null;
  maxTime: string;
  timescale: unknown;
  viewports: unknown[];
  activation?: { seq: number; path: string[]; time: string } | null;
}
export interface BindingSummary {
  summary: Record<string, number>;
  symbols: number;
  signals: number;
  buildId: string;
}
export interface Page<T> {
  items: T[];
  total: number;
  nextOffset: number | null;
  truncated?: boolean;
}
export interface JobProgress {
  stage: string;
  percent: number;
  message: string;
  log?: string;
}
export interface JobSnapshot<T = unknown> {
  id: string;
  status:
    | "starting"
    | "running"
    | "cancelling"
    | "cancelled"
    | "completed"
    | "failed";
  progress: JobProgress;
  result: T | null;
  error: string | null;
  logTail: string;
  startedAtMs: number;
  finishedAtMs: number | null;
}
export interface DiagnosticCheck {
  key: string;
  ok: boolean;
  severity: "info" | "warning" | "error";
  summary: string;
  detail: string;
  path: string | null;
}
export interface Diagnostics {
  ok: boolean;
  platform: string;
  manifest: string;
  logs: string[];
  checks: DiagnosticCheck[];
}
