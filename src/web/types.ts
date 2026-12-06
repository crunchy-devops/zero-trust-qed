export interface ToolchainStatus {
  pinned_toolchain: string;
  lake_bin: string | null;
  lean_bin: string | null;
  elan_bin: string | null;
  installed_lean_version: string | null;
  lake_cache_present: boolean;
  python_version: string;
  ztproof_version: string;
}

export interface OverviewResponse {
  toolchain: ToolchainStatus;
  counts: {
    problems: number;
    steps: number;
    formalised_steps: number;
    batches: number;
    canaries: number;
    solutions: number;
    golden: number;
    lake_packages: number;
  };
}

export interface LakePackage {
  name: string;
  url: string;
  rev: string;
  inputRev: string;
  inherited: boolean;
  configFile: string;
  scope?: string;
}

export interface LakeConfigResponse {
  lakefile_toml: string;
  lean_toolchain: string;
  manifest: {
    version?: string;
    name?: string;
    packagesDir?: string;
    packages: LakePackage[];
  };
}

export interface JobRecord {
  id: string;
  action: string;
  label: string;
  command: string;
  status: 'running' | 'succeeded' | 'failed' | 'cancelled';
  started_at: number;
  finished_at: number | null;
  duration_seconds: number;
  exit_code: number | null;
  output: string;
}

export interface ProblemStep {
  id: string;
  part: string;
  locator: string;
  informal: string;
  theorem: string | null;
  signature: string | null;
  formalised: boolean;
  formalised_by: string;
  reviewed_by: string;
  expect: string;
}

export interface ProblemItem {
  id: string;
  title: string;
  source: string;
  status: string;
  informal: string;
  imports: string[];
  needs_packages: boolean;
  preamble: string;
  document: {
    kind: string;
    cite: string;
    arxiv: string;
    version: string;
  };
  context: {
    level: string;
    field: string;
    sha256: string;
    max_attempts: number | null;
    max_seconds_per_build: number | null;
    max_heartbeats: number | null;
    conventions: string[];
    not_in_mathlib: string[];
    forbidden: string[];
    assumptions: Array<{
      name: string;
      stands_for: string;
      reviewed_by: string;
    }>;
  } | null;
  steps: ProblemStep[];
}

export interface BatchItem {
  id: string;
  title: string;
  problems: string[];
  calibration: Record<string, number> | null;
}

export interface CanaryItem {
  key: string;
  problem: string;
  step: string;
  name: string;
  move: string;
  expect: string;
  body: string;
}

export interface SolutionItem {
  key: string;
  problem: string;
  step: string;
  written_by: string;
  reviewed_by: string;
  body: string;
}

export interface GoldenItem {
  key: string;
  problem: string;
  step: string;
  body: string;
}

export interface GateCheckResult {
  mode: string;
  outcome: string;
  accepted: boolean;
  reason: string;
  stages: Array<{ name: string; passed: boolean; detail: string }>;
  diagnostics: string[];
  attempt_sha256: string;
  statement_sha256: string;
}

export interface PromptResult {
  version: string;
  sha256: string;
  system: string;
  user: string;
}

export interface FlaskSourceResponse {
  web_py: string;
  flask_app_py: string;
  pyproject_toml: string;
  gate_lean: string;
}

export interface AuditFinding {
  severity: 'error' | 'warning' | 'pass';
  code: string;
  message: string;
}

export interface TranslationClause {
  informal_clause: string;
  lean_expression: string;
  role: string;
  comment: string;
}

export interface SemanticCaveat {
  severity: 'info' | 'warning';
  title: string;
  detail: string;
}

export interface FormalAssumption {
  name: string;
  stands_for: string;
  how_to_use: string;
}

export interface AutoformalisePayload {
  problem_id: string;
  step_id: string;
  title: string;
  source: string;
  status: 'known' | 'open' | 'control';
  level: string;
  field: string;
  informal: string;
  step_informal: string;
  locator: string;
  part: string;
  imports: string[];
  preamble: string;
  theorem_name: string;
  signature: string;
  annotated_lean: string;
  translation_breakdown: TranslationClause[];
  semantic_caveats: SemanticCaveat[];
  assumptions: FormalAssumption[];
  conventions: string[];
  not_in_mathlib: string[];
  back_translation: string;
  review_checklist: string[];
  formalised_by: string;
  reviewed_by: string;
}

export interface AutoformaliseResponse {
  model: string;
  prompt_version: string;
  prompt_sha256: string;
  prompt_text: string;
  usage?: {
    input_tokens: number;
    output_tokens: number;
    thinking_tokens: number;
    total_tokens: number;
    estimated_cost_usd: number;
    duration_seconds: number;
  };
  formalisation: AutoformalisePayload;
  zt_preamble_lean: string;
  zt_statement_lean: string;
  statement_sha256: string;
  problem_toml: string;
  context_yaml: string;
  audit_findings: AuditFinding[];
}

export interface TraceSpanRecord {
  trace_id: string;
  span_id: string;
  service: string;
  operation: string;
  category: 'performance' | 'security' | 'llm' | 'gate' | 'lake' | 'http';
  status: 'ok' | 'error' | 'denied';
  started_at: number;
  duration_ms: number;
  attributes: Record<string, string | number | boolean | null>;
}

export interface ModelTokenSummary {
  provider: string;
  model: string;
  input: number;
  output: number;
  thinking: number;
  total: number;
  requests: number;
  cost_usd: number;
}

export interface ObservabilitySummary {
  service: string;
  uptime_seconds: number;
  memory_rss_mb: number;
  tokens: {
    input: number;
    output: number;
    thinking: number;
    total: number;
  };
  estimated_cost_usd: number;
  models: ModelTokenSummary[];
  llm_requests: number;
  http_requests: number;
  lake_jobs_total: number;
  lake_jobs_active: number;
  gate_verdicts: Record<string, number>;
  security_events_total: number;
  security_events_by_type: Record<string, number>;
  audit_history: {
    runs_scanned: number;
    audit_attempts: number;
    audit_input_tokens: number;
    audit_output_tokens: number;
    audit_outcomes: Record<string, number>;
  };
  traces: TraceSpanRecord[];
}

export interface StackConfigFile {
  id: string;
  label: string;
  category: string;
  content: string;
}


