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
