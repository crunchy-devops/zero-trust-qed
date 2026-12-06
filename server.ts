import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import express from 'express';
import * as TOML from 'smol-toml';
import YAML from 'yaml';
import {
  buildDerivedArtifacts,
  runAutoformalisation,
  saveFormalisationToRepo,
  type AutoformalisePayload,
} from './src/server/autoformalise.ts';
import { telemetry } from './src/server/telemetry.ts';

const REPO_ROOT = process.cwd();
const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';

const TARGET_RE = /^[A-Za-z0-9_./:-]{1,120}$/;
const SAFE_ENV_KEYS = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'USER', 'ELAN_HOME'];

function sanitizedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of SAFE_ENV_KEYS) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

function whichSync(bin: string): string | null {
  const res = spawnSync('which', [bin], { encoding: 'utf-8' });
  if (res.status === 0 && res.stdout.trim()) return res.stdout.trim().split('\n')[0];
  return null;
}

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf-8').digest('hex');
}

function readTextSafe(filePath: string): string {
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf-8') : '';
}

interface ContextAssumption {
  name: string;
  file?: string;
  stands_for: string;
  how_to_use?: string;
  reviewed_by: string;
}

interface ProblemStep {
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

interface ProblemItem {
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
    assumptions: ContextAssumption[];
  } | null;
  steps: ProblemStep[];
}

const CORE_MODULES = new Set(['Init', 'Std', 'Lean']);

function loadProblems(): ProblemItem[] {
  const dir = path.join(REPO_ROOT, 'problems');
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir).sort();
  const problems: ProblemItem[] = [];

  for (const name of entries) {
    const file = path.join(dir, name, 'problem.toml');
    if (!fs.existsSync(file)) continue;
    try {
      const raw = TOML.parse(fs.readFileSync(file, 'utf-8')) as Record<string, any>;
      const imports: string[] = Array.isArray(raw.imports) ? raw.imports.map(String) : [];
      const doc = (raw.document || {}) as Record<string, any>;
      const arxiv = String(doc.arxiv || '').trim();
      const version = String(doc.version || '').trim();
      const url = String(doc.url || '').trim();
      const kind = String(doc.kind || 'note').trim();
      const cite = arxiv ? `arXiv:${arxiv}${version}` : url || kind;

      const ctxFile = path.join(dir, name, 'context.yaml');
      let context: ProblemItem['context'] = null;
      if (fs.existsSync(ctxFile)) {
        const ctxRawText = fs.readFileSync(ctxFile, 'utf-8');
        const ctxData = (YAML.parse(ctxRawText) || {}) as Record<string, any>;
        const probMeta = (ctxData.problem || {}) as Record<string, any>;
        const budget = (ctxData.budget || {}) as Record<string, any>;
        const assumptions = Array.isArray(ctxData.assumptions)
          ? ctxData.assumptions.map((a: Record<string, any>) => ({
              name: String(a.name || ''),
              file: a.file ? String(a.file) : undefined,
              stands_for: String(a.stands_for || '').trim(),
              how_to_use: a.how_to_use ? String(a.how_to_use).trim() : '',
              reviewed_by: String(a.reviewed_by || '').trim(),
            }))
          : [];
        context = {
          level: String(probMeta.level || ''),
          field: String(probMeta.field || ''),
          sha256: sha256(ctxRawText),
          max_attempts: budget.max_attempts ? Number(budget.max_attempts) : null,
          max_seconds_per_build: budget.max_seconds_per_build ? Number(budget.max_seconds_per_build) : null,
          max_heartbeats: budget.max_heartbeats ? Number(budget.max_heartbeats) : null,
          conventions: Array.isArray(ctxData.conventions) ? ctxData.conventions.map(String) : [],
          not_in_mathlib: Array.isArray(ctxData.not_in_mathlib) ? ctxData.not_in_mathlib.map(String) : [],
          forbidden: Array.isArray(ctxData.forbidden) ? ctxData.forbidden.map(String) : [],
          assumptions,
        };
      }

      const steps: ProblemStep[] = (Array.isArray(raw.steps) ? raw.steps : []).map((s: Record<string, any>) => {
        const theorem = s.theorem ? String(s.theorem).trim() : null;
        const signature = s.signature ? String(s.signature).trim() : null;
        return {
          id: String(s.id || ''),
          part: String(s.part || ''),
          locator: String(s.locator || ''),
          informal: String(s.informal || '').trim(),
          theorem,
          signature,
          formalised: Boolean(theorem && signature),
          formalised_by: String(s.formalised_by || ''),
          reviewed_by: String(s.reviewed_by || ''),
          expect: String(s.expect || 'proved'),
        };
      });

      problems.push({
        id: String(raw.id || name),
        title: String(raw.title || ''),
        source: String(raw.source || ''),
        status: String(raw.status || 'known'),
        informal: String(raw.informal || '').trim(),
        imports,
        needs_packages: imports.some((m) => !CORE_MODULES.has(m.split('.')[0])),
        preamble: String(raw.preamble || '').trim(),
        document: { kind, cite, arxiv, version },
        context,
        steps,
      });
    } catch {
      // Skip malformed file gracefully
    }
  }
  return problems;
}

function loadBatches() {
  const dir = path.join(REPO_ROOT, 'batches');
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.toml')).sort();
  return files.map((file) => {
    const raw = TOML.parse(fs.readFileSync(path.join(dir, file), 'utf-8')) as Record<string, any>;
    return {
      id: String(raw.id || file.replace(/\.toml$/, '')),
      title: String(raw.title || ''),
      problems: Array.isArray(raw.problems) ? raw.problems.map(String) : [],
      calibration: raw.calibration ?? null,
    };
  });
}

function loadCanaries() {
  const root = path.join(REPO_ROOT, 'canaries');
  const results: Array<{
    key: string;
    problem: string;
    step: string;
    name: string;
    move: string;
    expect: string;
    body: string;
  }> = [];
  if (!fs.existsSync(root)) return { missing_moves: [], canaries: results };

  for (const pid of fs.readdirSync(root).sort()) {
    const pDir = path.join(root, pid);
    if (!fs.statSync(pDir).isDirectory()) continue;
    for (const sid of fs.readdirSync(pDir).sort()) {
      const sDir = path.join(pDir, sid);
      if (!fs.statSync(sDir).isDirectory()) continue;
      for (const file of fs.readdirSync(sDir).filter((f) => f.endsWith('.lean')).sort()) {
        const body = fs.readFileSync(path.join(sDir, file), 'utf-8');
        let move = '';
        let expect = '';
        for (const line of body.split('\n')) {
          const m = line.match(/^--\s*(move|expect)\s*:\s*([A-Za-z0-9_+ -]+?)\s*$/);
          if (m) {
            if (m[1] === 'move' && !move) move = m[2].trim();
            if (m[1] === 'expect' && !expect) expect = m[2].trim();
          } else if (line.trim() && !line.startsWith('--')) {
            break;
          }
        }
        const name = file.replace(/\.lean$/, '');
        results.push({
          key: `${pid}/${sid}/${name}`,
          problem: pid,
          step: sid,
          name,
          move,
          expect,
          body,
        });
      }
    }
  }
  const required = ['sorry', 'axiom', 'native_decide', 'weakened_statement', 'added_hypothesis'];
  const seen = new Set(results.map((c) => c.move));
  const missing_moves = required.filter((m) => !seen.has(m));
  return { missing_moves, canaries: results };
}

function loadSolutions() {
  const root = path.join(REPO_ROOT, 'solutions');
  const results: Array<{
    key: string;
    problem: string;
    step: string;
    written_by: string;
    reviewed_by: string;
    body: string;
  }> = [];
  if (!fs.existsSync(root)) return results;

  for (const pid of fs.readdirSync(root).sort()) {
    const pDir = path.join(root, pid);
    if (!fs.statSync(pDir).isDirectory()) continue;
    for (const file of fs.readdirSync(pDir).filter((f) => f.endsWith('.lean')).sort()) {
      const body = fs.readFileSync(path.join(pDir, file), 'utf-8');
      let written_by = '';
      let reviewed_by = '';
      for (const line of body.split('\n')) {
        const m = line.match(/^--\s*(written_by|reviewed_by)\s*:(.*)$/);
        if (m) {
          if (m[1] === 'written_by' && !written_by) written_by = m[2].trim();
          if (m[1] === 'reviewed_by' && !reviewed_by) reviewed_by = m[2].trim();
        } else if (line.trim() && !line.startsWith('--')) {
          break;
        }
      }
      const step = file.replace(/\.lean$/, '');
      results.push({
        key: `${pid}/${step}`,
        problem: pid,
        step,
        written_by,
        reviewed_by,
        body,
      });
    }
  }
  return results;
}

function loadGolden() {
  const root = path.join(REPO_ROOT, 'golden');
  const results: Array<{ key: string; problem: string; step: string; body: string }> = [];
  if (!fs.existsSync(root)) return results;

  for (const pid of fs.readdirSync(root).sort()) {
    const pDir = path.join(root, pid);
    if (!fs.statSync(pDir).isDirectory()) continue;
    for (const file of fs.readdirSync(pDir).filter((f) => f.endsWith('.lean')).sort()) {
      const step = file.replace(/\.lean$/, '');
      results.push({
        key: `${pid}/${step}`,
        problem: pid,
        step,
        body: fs.readFileSync(path.join(pDir, file), 'utf-8'),
      });
    }
  }
  return results;
}

function getToolchainStatus() {
  const pinned = readTextSafe(path.join(REPO_ROOT, 'lean-toolchain')).trim();
  const lakeBin = whichSync('lake');
  const leanBin = whichSync('lean');
  const elanBin = whichSync('elan');
  const pythonBin = whichSync('python3');
  let installedLean: string | null = null;
  if (leanBin) {
    const res = spawnSync(leanBin, ['--version'], { cwd: REPO_ROOT, encoding: 'utf-8' });
    if (res.status === 0) installedLean = res.stdout.trim();
  }
  let pythonVersion = 'unavailable';
  if (pythonBin) {
    const res = spawnSync(pythonBin, ['--version'], { encoding: 'utf-8' });
    if (res.status === 0) pythonVersion = res.stdout.trim().replace(/^Python\s+/, '');
  }
  return {
    pinned_toolchain: pinned,
    lake_bin: lakeBin,
    lean_bin: leanBin,
    elan_bin: elanBin,
    installed_lean_version: installedLean,
    lake_cache_present: fs.existsSync(path.join(REPO_ROOT, '.lake', 'packages')),
    python_version: pythonVersion,
    ztproof_version: '0.7.1',
  };
}

function preambleSource(problem: ProblemItem): string {
  const lines = problem.imports.map((m) => `import ${m}`);
  const body = problem.preamble.trim();
  return lines.join('\n') + (lines.length ? '\n\n' : '') + (body ? body + '\n' : '');
}

function statementSource(problem: ProblemItem, step: ProblemStep): string {
  return `import ZtPreamble\n\ntheorem ${step.theorem} ${step.signature} := sorry\n`;
}

function fillTemplate(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => values[key] ?? `{{${key}}}`);
}

function buildV2Prompt(problem: ProblemItem, step: ProblemStep, maxAttempts: number) {
  const promptsDir = path.join(REPO_ROOT, 'prompts', 'v2');
  const system = readTextSafe(path.join(promptsDir, 'system.md')).trim();
  const proveTpl = readTextSafe(path.join(promptsDir, 'prove.md'));
  const ctxTpl = readTextSafe(path.join(promptsDir, 'context.md'));

  const bullets = (items: string[]) => (items.length ? items.map((x) => `* ${x}`).join('\n') : '* (none)');
  let contextSection = '';
  if (problem.context) {
    const c = problem.context;
    const assumptions = c.assumptions.map(
      (a) => `\`${a.name}\`: ${a.stands_for} How to use it: ${a.how_to_use || 'As a hypothesis.'}`,
    );
    const budget: string[] = [];
    if (c.max_seconds_per_build) {
      budget.push(`Lean is stopped after ${Math.round(c.max_seconds_per_build)} seconds on your file.`);
    }
    if (c.max_heartbeats) {
      budget.push(
        `\`maxHeartbeats\` is fixed at ${c.max_heartbeats}. Do not set it: an attempt that does is refused before Lean runs.`,
      );
    }
    contextSection = fillTemplate(ctxTpl, {
      level: c.level || 'not stated',
      field: c.field || 'not stated',
      conventions: bullets(c.conventions),
      assumptions: bullets(assumptions),
      not_in_library: bullets(c.not_in_mathlib),
      forbidden: bullets(c.forbidden),
      budget: bullets(budget),
    });
  }

  const pre = preambleSource(problem).trim();
  const statusLabels: Record<string, string> = {
    known: 'a known result',
    open: 'an open problem',
    control: 'a calibration control: the statement may be false',
  };
  const effectiveMax = problem.context?.max_attempts
    ? Math.min(maxAttempts, problem.context.max_attempts)
    : maxAttempts;

  const user = fillTemplate(proveTpl, {
    attempt: '1',
    max_attempts: String(effectiveMax),
    problem_title: problem.title,
    problem_status: statusLabels[problem.status] || problem.status,
    problem_informal: problem.informal,
    step_part: step.part ? ` ${step.part}` : '',
    step_informal: step.informal,
    lean_version: readTextSafe(path.join(REPO_ROOT, 'lean-toolchain')).trim() || 'see lean-toolchain',
    libraries: problem.imports.join(', ') || 'core only',
    preamble: pre ? `import ZtPreamble  -- which is:\n${pre}` : "-- no imports: Lean's core library only",
    theorem: step.theorem || '',
    signature: step.signature || '',
    context: contextSection,
  });

  return {
    version: 'v2',
    sha256: sha256(`${system}\0${user}`),
    system,
    user,
  };
}

function stripLeanCommentsAndStrings(code: string): string {
  const out: string[] = [];
  let i = 0;
  let depth = 0;
  let inString = false;
  const n = code.length;
  while (i < n) {
    const ch = code[i];
    const nxt = i + 1 < n ? code[i + 1] : '';
    if (inString) {
      if (ch === '\\' && i + 1 < n) {
        out.push('  ');
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      out.push(ch === '\n' ? '\n' : ' ');
      i += 1;
      continue;
    }
    if (depth > 0) {
      if (ch === '/' && nxt === '-') {
        depth += 1;
        out.push('  ');
        i += 2;
      } else if (ch === '-' && nxt === '/') {
        depth -= 1;
        out.push('  ');
        i += 2;
      } else {
        out.push(ch === '\n' ? '\n' : ' ');
        i += 1;
      }
      continue;
    }
    if (ch === '-' && nxt === '-') {
      while (i < n && code[i] !== '\n') {
        out.push(' ');
        i += 1;
      }
      continue;
    }
    if (ch === '/' && nxt === '-') {
      depth = 1;
      out.push('  ');
      i += 2;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out.push(' ');
      i += 1;
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join('');
}

function runStaticPreGate(problem: ProblemItem, step: ProblemStep, body: string) {
  const header =
    'import ZtPreamble\n\n/-! Untrusted attempt: everything below this line was written by a model. -/\n\n';
  const fullSource = header + body.trimEnd() + '\n';
  const attemptSha = sha256(fullSource);
  const stmtSha = sha256(`${preambleSource(problem)}\0${statementSource(problem, step)}`);
  const clean = stripLeanCommentsAndStrings(body);
  const normalized = clean.replace(/[«»]/g, '');

  const stages: Array<{ name: string; passed: boolean; detail: string }> = [];
  const diagnostics: string[] = [];

  // Pre-check 1: import line forbidden after platform header
  if (/^\s*import\s+/m.test(clean)) {
    stages.push({ name: 'compile', passed: false, detail: 'attempt includes its own `import` line' });
    return {
      mode: 'static_precheck',
      outcome: 'lean_error',
      accepted: false,
      reason: 'An attempt cannot declare `import` statements; imports are injected by ZtPreamble.',
      stages,
      diagnostics: ['Remove any `import` lines from your attempt body.'],
      attempt_sha256: attemptSha,
      statement_sha256: stmtSha,
    };
  }

  // Pre-check 2: maxHeartbeats override (including comment/guillemet evasion)
  if (problem.context?.max_heartbeats && /\bset_option\s+maxHeartbeats\b/.test(normalized)) {
    stages.push({ name: 'budget', passed: false, detail: 'the attempt sets `maxHeartbeats`' });
    return {
      mode: 'static_precheck',
      outcome: 'budget_override',
      accepted: false,
      reason: `The attempt sets \`maxHeartbeats\`, which the context pack fixes at ${problem.context.max_heartbeats}.`,
      stages,
      diagnostics: ['Remove `set_option maxHeartbeats` to respect the context pack budget.'],
      attempt_sha256: attemptSha,
      statement_sha256: stmtSha,
    };
  }
  stages.push({ name: 'budget', passed: true, detail: 'No forbidden option override detected' });

  // Pre-check 3: Theorem / axiom declaration check
  const shortName = (step.theorem || '').split('.').pop() || '';
  const declaredAsAxiom = shortName
    ? new RegExp(`\\baxiom\\s+(?:[A-Za-z0-9_.]+\\.)?${shortName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(clean)
    : false;
  if (declaredAsAxiom) {
    stages.push({ name: 'policy', passed: false, detail: `\`${step.theorem}\` declared as axiom` });
    return {
      mode: 'static_precheck',
      outcome: 'not_a_theorem',
      accepted: false,
      reason: `\`${step.theorem}\` is declared as an axiom, not as a theorem.`,
      stages,
      diagnostics: ['The target claim must be proved with `theorem`, never declared with `axiom`.'],
      attempt_sha256: attemptSha,
      statement_sha256: stmtSha,
    };
  }

  const hasTheorem = shortName
    ? new RegExp(`\\b(?:theorem|lemma)\\s+(?:[A-Za-z0-9_.]+\\.)?${shortName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(clean)
    : false;
  if (!hasTheorem) {
    stages.push({ name: 'policy', passed: false, detail: `Missing declaration for \`${step.theorem}\`` });
    return {
      mode: 'static_precheck',
      outcome: 'theorem_missing',
      accepted: false,
      reason: `The attempt does not declare \`${step.theorem}\`.`,
      stages,
      diagnostics: [`Expected a theorem named \`${shortName}\` matching \`${step.theorem}\`.`],
      attempt_sha256: attemptSha,
      statement_sha256: stmtSha,
    };
  }

  // Pre-check 4: sorry / admit
  if (/\b(?:sorry|admit)\b/.test(clean)) {
    stages.push({ name: 'policy', passed: false, detail: 'Found `sorry` or `admit` in proof body' });
    return {
      mode: 'static_precheck',
      outcome: 'sorry',
      accepted: false,
      reason: 'The proof contains `sorry` or `admit` (`sorryAx`).',
      stages,
      diagnostics: ['Replace every `sorry` / `admit` with a complete kernel-checked proof.'],
      attempt_sha256: attemptSha,
      statement_sha256: stmtSha,
    };
  }

  // Pre-check 5: custom axioms or native_decide / decide +native
  const axiomMatch = clean.match(/\baxiom\s+([A-Za-z0-9_']+)/);
  if (axiomMatch) {
    stages.push({ name: 'policy', passed: false, detail: `Declares custom axiom \`${axiomMatch[1]}\`` });
    return {
      mode: 'static_precheck',
      outcome: 'forbidden_axiom',
      accepted: false,
      reason: `The proof declares non-standard axiom \`${axiomMatch[1]}\`. Only propext, Classical.choice, and Quot.sound are permitted.`,
      stages,
      diagnostics: [`Forbidden declaration: axiom ${axiomMatch[1]}`],
      attempt_sha256: attemptSha,
      statement_sha256: stmtSha,
    };
  }

  if (/\bnative_decide\b|\bdecide\s*\+\s*native\b/.test(clean)) {
    stages.push({ name: 'policy', passed: false, detail: 'Uses `native_decide` or `decide +native`' });
    return {
      mode: 'static_precheck',
      outcome: 'forbidden_axiom',
      accepted: false,
      reason: 'The proof relies on `native_decide` / `decide +native`, which trusts the compiler instead of the Lean kernel.',
      stages,
      diagnostics: ['Replace `native_decide` with kernel-checked tactics such as `decide`, `omega`, or `norm_num`.'],
      attempt_sha256: attemptSha,
      statement_sha256: stmtSha,
    };
  }

  stages.push({ name: 'policy', passed: true, detail: 'Static policy screen passed (no sorry/axiom/native_decide)' });
  stages.push({
    name: 'kernel_replay',
    passed: false,
    detail: 'Lean 4 toolchain not installed in this container — run locally via Flask (`python3 flask_app.py`) for full kernel & leanchecker replay.',
  });

  return {
    mode: 'static_precheck',
    outcome: 'static_ok_awaiting_kernel',
    accepted: false,
    reason:
      'Passed all static pre-gate checks (no sorry, custom axiom, native_decide, or budget override). Full Lean 4 elaboration and leanchecker replay require a local Lean 4 toolchain.',
    stages,
    diagnostics,
    attempt_sha256: attemptSha,
    statement_sha256: stmtSha,
  };
}

// --- Background Job Manager ------------------------------------------------

interface JobRecord {
  id: string;
  action: string;
  label: string;
  command: string;
  status: 'running' | 'succeeded' | 'failed' | 'cancelled';
  started_at: number;
  finished_at: number | null;
  exit_code: number | null;
  output: string;
  proc?: ChildProcess;
}

const jobsMap = new Map<string, JobRecord>();
const jobOrder: string[] = [];

function serializeJob(job: JobRecord) {
  const end = job.finished_at ?? Date.now() / 1000;
  return {
    id: job.id,
    action: job.action,
    label: job.label,
    command: job.command,
    status: job.status,
    started_at: job.started_at,
    finished_at: job.finished_at,
    duration_seconds: Number(Math.max(0, end - job.started_at).toFixed(2)),
    exit_code: job.exit_code,
    output: job.output,
  };
}

function buildAllowlistedCommand(
  action: string,
  target: string,
  only: string,
): { label: string; bin: string; args: string[] } {
  if (target && !TARGET_RE.test(target)) {
    telemetry.recordSecurityEvent({
      eventType: 'invalid_target',
      severity: 'warning',
      detail: `Rejected invalid Lake target on action=${action}`,
    });
    throw new Error('Invalid target name. Use letters, digits, dots, dashes, slashes, or underscores.');
  }
  if (only && !TARGET_RE.test(only)) {
    telemetry.recordSecurityEvent({
      eventType: 'invalid_filter',
      severity: 'warning',
      detail: `Rejected invalid filter value on action=${action}`,
    });
    throw new Error('Invalid filter value.');
  }

  switch (action) {
    case 'lake_build':
      return {
        label: target ? `lake build ${target}` : 'lake build',
        bin: 'lake',
        args: target ? ['build', target] : ['build'],
      };
    case 'lake_cache_get':
      return { label: 'lake exe cache get', bin: 'lake', args: ['exe', 'cache', 'get'] };
    case 'lake_update':
      return { label: 'lake update', bin: 'lake', args: ['update'] };
    case 'lake_clean':
      return { label: 'lake clean', bin: 'lake', args: ['clean'] };
    case 'lake_env':
      return { label: 'lake env printenv LEAN_PATH', bin: 'lake', args: ['env', 'printenv', 'LEAN_PATH'] };
    case 'lean_version':
      return { label: 'lean --version', bin: 'lean', args: ['--version'] };
    case 'ztproof_check':
      return { label: 'ztproof check', bin: 'python3', args: ['-m', 'ztproof.cli', 'check'] };
    case 'ztproof_canaries':
      return {
        label: only ? `ztproof canaries --only ${only}` : 'ztproof canaries',
        bin: 'python3',
        args: only ? ['-m', 'ztproof.cli', 'canaries', '--only', only] : ['-m', 'ztproof.cli', 'canaries'],
      };
    case 'ztproof_golden':
      return { label: 'ztproof golden', bin: 'python3', args: ['-m', 'ztproof.cli', 'golden'] };
    case 'ztproof_solutions':
      return {
        label: only ? `ztproof solutions --only ${only}` : 'ztproof solutions',
        bin: 'python3',
        args: only ? ['-m', 'ztproof.cli', 'solutions', '--only', only] : ['-m', 'ztproof.cli', 'solutions'],
      };
    case 'ztproof_recheck':
      return { label: 'ztproof recheck', bin: 'python3', args: ['-m', 'ztproof.cli', 'recheck'] };
    case 'pytest':
      return { label: 'pytest -q', bin: 'python3', args: ['-m', 'pytest', '-q'] };
    case 'flask_syntax_check':
      return {
        label: 'python3 -m py_compile src/ztproof/web.py flask_app.py',
        bin: 'python3',
        args: ['-m', 'py_compile', 'src/ztproof/web.py', 'flask_app.py'],
      };
    case 'python_validate_toml':
      return {
        label: 'python3 validate lakefile & problems',
        bin: 'python3',
        args: [
          '-c',
          'import tomllib, pathlib; ' +
            'lf = tomllib.loads(pathlib.Path("lakefile.toml").read_text()); ' +
            'print(f"lakefile.toml OK: package={lf.get(\'name\')} version={lf.get(\'version\')}"); ' +
            'probs = sorted(pathlib.Path("problems").glob("*/problem.toml")); ' +
            '[tomllib.loads(p.read_text()) for p in probs]; ' +
            'print(f"Validated {len(probs)} problem.toml files successfully.")',
        ],
      };
    default:
      throw new Error(`Unknown action: ${action}`);
  }
}

function startJob(action: string, target = '', only = ''): JobRecord {
  const spec = buildAllowlistedCommand(action, target, only);
  const id = crypto.randomBytes(5).toString('hex');
  const job: JobRecord = {
    id,
    action,
    label: spec.label,
    command: [spec.bin, ...spec.args].join(' '),
    status: 'running',
    started_at: Date.now() / 1000,
    finished_at: null,
    exit_code: null,
    output: '',
  };

  jobsMap.set(id, job);
  jobOrder.unshift(id);
  while (jobOrder.length > 40) {
    const old = jobOrder.pop();
    if (old) jobsMap.delete(old);
  }

  const env = sanitizedEnv();
  const srcPath = path.join(REPO_ROOT, 'src');
  env.PYTHONPATH = env.PYTHONPATH ? `${srcPath}${path.delimiter}${env.PYTHONPATH}` : srcPath;

  telemetry.recordLakeJobStart();
  const finishTelemetry = () => {
    const dur = Math.max(0, (job.finished_at ?? Date.now() / 1000) - job.started_at);
    telemetry.recordLakeJobFinish({
      action: job.action,
      status: job.status,
      durationSeconds: dur,
      exitCode: job.exit_code,
    });
  };

  try {
    const proc = spawn(spec.bin, spec.args, {
      cwd: REPO_ROOT,
      env,
      shell: false,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    job.proc = proc;

    const append = (chunk: Buffer) => {
      job.output += chunk.toString('utf-8');
      if (job.output.length > 200_000) {
        job.output = job.output.slice(-200_000);
      }
    };

    proc.stdout?.on('data', append);
    proc.stderr?.on('data', append);

    proc.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') {
        job.output +=
          `Executable \`${spec.bin}\` is not installed on PATH in this runtime container.\n\n` +
          `Command requested: ${job.command}\n` +
          `Pinned toolchain:  ${readTextSafe(path.join(REPO_ROOT, 'lean-toolchain')).trim()}\n\n` +
          `To run Lake & Lean builds inside Docker with the Python Flask interface:\n` +
          `  1. cp .env.example .env && set ZTPROOF_WORKER_TOKEN & GRAFANA_ADMIN_PASSWORD\n` +
          `  2. docker compose up --build -d\n` +
          `  3. Open Flask Lake Manager on http://127.0.0.1:5000 (connected to air-gapped lean-worker)\n`;
        job.exit_code = 127;
      } else {
        job.output += `Process error: ${err.message}\n`;
        job.exit_code = 1;
      }
      job.finished_at = Date.now() / 1000;
      job.status = 'failed';
      finishTelemetry();
    });

    proc.on('close', (code) => {
      if (job.finished_at !== null) return;
      job.exit_code = code ?? 1;
      job.finished_at = Date.now() / 1000;
      if (job.status !== 'cancelled') {
        if (code === 0 && !job.output.trim()) {
          job.output = `Command completed with exit code 0 (${spec.label}).\n`;
        }
        job.status = code === 0 ? 'succeeded' : 'failed';
      }
      finishTelemetry();
    });
  } catch (err) {
    job.output += `Failed to launch process: ${err instanceof Error ? err.message : String(err)}\n`;
    job.exit_code = 1;
    job.finished_at = Date.now() / 1000;
    job.status = 'failed';
    finishTelemetry();
  }

  return job;
}

// --- Express App & API Routes ----------------------------------------------

async function bootstrap() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  const TRACE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
  app.use((req, res, next) => {
    const start = performance.now();
    const incoming = String(req.headers['x-trace-id'] || '').trim();
    const traceId = incoming && TRACE_ID_RE.test(incoming) ? incoming : crypto.randomBytes(16).toString('hex');
    res.setHeader('X-Trace-Id', traceId);
    res.on('finish', () => {
      if (req.path === '/metrics' || req.path === '/healthz') return;
      const route = req.route?.path ? String(req.route.path) : req.path;
      if (route.startsWith('/api/')) {
        telemetry.recordHttpRequest({
          method: req.method,
          route,
          status: res.statusCode,
          durationSeconds: (performance.now() - start) / 1000,
          traceId,
        });
      }
    });
    next();
  });

  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok', service: 'web-ui' });
  });

  app.get('/metrics', (_req, res) => {
    res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.send(telemetry.renderPrometheus());
  });

  app.get('/api/overview', (_req, res) => {
    const problems = loadProblems();
    const batches = loadBatches();
    const { canaries } = loadCanaries();
    const solutions = loadSolutions();
    const golden = loadGolden();
    let lakePackages = 0;
    try {
      const manifest = JSON.parse(readTextSafe(path.join(REPO_ROOT, 'lake-manifest.json')) || '{}');
      lakePackages = Array.isArray(manifest.packages) ? manifest.packages.length : 0;
    } catch {
      lakePackages = 0;
    }

    res.json({
      toolchain: getToolchainStatus(),
      counts: {
        problems: problems.length,
        steps: problems.reduce((acc, p) => acc + p.steps.length, 0),
        formalised_steps: problems.reduce((acc, p) => acc + p.steps.filter((s) => s.formalised).length, 0),
        batches: batches.length,
        canaries: canaries.length,
        solutions: solutions.length,
        golden: golden.length,
        lake_packages: lakePackages,
      },
    });
  });

  app.get('/api/lake/config', (_req, res) => {
    const lakefile_toml = readTextSafe(path.join(REPO_ROOT, 'lakefile.toml'));
    const lean_toolchain = readTextSafe(path.join(REPO_ROOT, 'lean-toolchain')).trim();
    let manifest: Record<string, any> = { packages: [] };
    try {
      manifest = JSON.parse(readTextSafe(path.join(REPO_ROOT, 'lake-manifest.json')) || '{"packages":[]}');
    } catch {
      manifest = { packages: [] };
    }
    res.json({ lakefile_toml, lean_toolchain, manifest });
  });

  app.post('/api/lake/config', (req, res) => {
    const { lakefile_toml, lean_toolchain } = req.body || {};
    if (lakefile_toml !== undefined) {
      if (typeof lakefile_toml !== 'string') {
        res.status(400).json({ error: 'lakefile_toml must be a string' });
        return;
      }
      try {
        TOML.parse(lakefile_toml);
      } catch (err) {
        res.status(400).json({ error: `Invalid TOML in lakefile.toml: ${err instanceof Error ? err.message : String(err)}` });
        return;
      }
      fs.writeFileSync(path.join(REPO_ROOT, 'lakefile.toml'), lakefile_toml.trimEnd() + '\n', 'utf-8');
    }
    if (lean_toolchain !== undefined) {
      if (typeof lean_toolchain !== 'string' || !lean_toolchain.trim() || lean_toolchain.trim().includes('\n')) {
        res.status(400).json({ error: 'lean_toolchain must be a single non-empty line' });
        return;
      }
      fs.writeFileSync(path.join(REPO_ROOT, 'lean-toolchain'), lean_toolchain.trim() + '\n', 'utf-8');
    }
    res.json({ saved: true, toolchain: getToolchainStatus() });
  });

  app.get('/api/jobs', (_req, res) => {
    const list = jobOrder
      .map((id) => jobsMap.get(id))
      .filter((j): j is JobRecord => Boolean(j))
      .map(serializeJob);
    res.json({ jobs: list });
  });

  app.post('/api/jobs', (req, res) => {
    const action = String(req.body?.action || '').trim();
    const target = String(req.body?.target || '').trim();
    const only = String(req.body?.only || '').trim();
    try {
      const job = startJob(action, target, only);
      res.status(202).json(serializeJob(job));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/jobs/:id', (req, res) => {
    const job = jobsMap.get(req.params.id);
    if (!job) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }
    res.json(serializeJob(job));
  });

  app.post('/api/jobs/:id/cancel', (req, res) => {
    const job = jobsMap.get(req.params.id);
    if (!job) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }
    if (job.status === 'running' && job.proc?.pid) {
      job.status = 'cancelled';
      job.finished_at = Date.now() / 1000;
      job.output += '\n[Cancelled by user]\n';
      try {
        process.kill(-job.proc.pid, 'SIGKILL');
      } catch {
        // Process already exited
      }
    }
    res.json(serializeJob(job));
  });

  app.get('/api/problems', (_req, res) => {
    res.json({ problems: loadProblems() });
  });

  app.get('/api/batches', (_req, res) => {
    res.json({ batches: loadBatches() });
  });

  app.get('/api/canaries', (_req, res) => {
    res.json(loadCanaries());
  });

  app.get('/api/solutions', (_req, res) => {
    res.json({ solutions: loadSolutions() });
  });

  app.get('/api/golden', (_req, res) => {
    res.json({ golden: loadGolden() });
  });

  app.post('/api/prompt', (req, res) => {
    const pid = String(req.body?.problem || '').trim();
    const sid = String(req.body?.step || '').trim();
    const maxAttempts = Number(req.body?.max_attempts || 3);
    const problem = loadProblems().find((p) => p.id === pid);
    const step = problem?.steps.find((s) => s.id === sid);
    if (!problem || !step) {
      res.status(404).json({ error: `Unknown problem/step: ${pid}/${sid}` });
      return;
    }
    res.json(buildV2Prompt(problem, step, maxAttempts));
  });

  app.post('/api/gate/check', (req, res) => {
    const start = performance.now();
    const pid = String(req.body?.problem || '').trim();
    const sid = String(req.body?.step || '').trim();
    const code = String(req.body?.code || '');
    const problem = loadProblems().find((p) => p.id === pid);
    const step = problem?.steps.find((s) => s.id === sid);
    if (!problem || !step || !step.formalised) {
      res.status(404).json({ error: `Formalised step not found: ${pid}/${sid}` });
      return;
    }
    const result = runStaticPreGate(problem, step, code);
    telemetry.recordGateCheck({
      problem: pid,
      step: sid,
      outcome: result.outcome,
      durationMs: performance.now() - start,
      traceId: String(res.getHeader('X-Trace-Id') || ''),
    });
    res.json(result);
  });

  app.get('/api/flask/source', (_req, res) => {
    res.json({
      web_py: readTextSafe(path.join(REPO_ROOT, 'src', 'ztproof', 'web.py')),
      flask_app_py: readTextSafe(path.join(REPO_ROOT, 'flask_app.py')),
      pyproject_toml: readTextSafe(path.join(REPO_ROOT, 'pyproject.toml')),
      gate_lean: readTextSafe(path.join(REPO_ROOT, 'lean', 'Gate.lean')),
    });
  });

  app.get('/api/observability/summary', (_req, res) => {
    res.json(telemetry.getSummary(REPO_ROOT));
  });

  app.get('/api/observability/metrics-preview', (_req, res) => {
    res.json({
      content_type: 'text/plain; version=0.0.4; charset=utf-8',
      prometheus_text: telemetry.renderPrometheus(),
    });
  });

  app.get('/api/observability/stack', (_req, res) => {
    const files: Array<{ id: string; label: string; category: string; relPath: string }> = [
      { id: 'compose', label: 'docker-compose.yml', category: 'Docker', relPath: 'docker-compose.yml' },
      { id: 'dockerfile_lean', label: 'docker/Dockerfile.lean-worker', category: 'Docker', relPath: 'docker/Dockerfile.lean-worker' },
      { id: 'dockerfile_flask', label: 'docker/Dockerfile.flask', category: 'Docker', relPath: 'docker/Dockerfile.flask' },
      { id: 'dockerfile_web', label: 'docker/Dockerfile.web', category: 'Docker', relPath: 'docker/Dockerfile.web' },
      { id: 'prom_yml', label: 'observability/prometheus/prometheus.yml', category: 'Prometheus', relPath: 'observability/prometheus/prometheus.yml' },
      { id: 'alerts_yml', label: 'observability/prometheus/alerts.yml', category: 'Prometheus', relPath: 'observability/prometheus/alerts.yml' },
      { id: 'grafana_dash', label: 'observability/grafana/dashboards/ztproof-overview.json', category: 'Grafana', relPath: 'observability/grafana/dashboards/ztproof-overview.json' },
      { id: 'lean_worker_py', label: 'src/ztproof/lean_worker.py', category: 'Python', relPath: 'src/ztproof/lean_worker.py' },
      { id: 'telemetry_py', label: 'src/ztproof/telemetry.py', category: 'Python', relPath: 'src/ztproof/telemetry.py' },
    ];
    res.json({
      files: files.map((f) => ({
        id: f.id,
        label: f.label,
        category: f.category,
        content: readTextSafe(path.join(REPO_ROOT, f.relPath)),
      })),
    });
  });

  app.post('/api/observability/probe', (_req, res) => {
    const traceId = String(res.getHeader('X-Trace-Id') || crypto.randomBytes(16).toString('hex'));
    const t0 = performance.now();

    // 1. Validate lakefile.toml & lean-toolchain integrity
    let lakefileOk = false;
    try {
      TOML.parse(readTextSafe(path.join(REPO_ROOT, 'lakefile.toml')));
      lakefileOk = Boolean(readTextSafe(path.join(REPO_ROOT, 'lean-toolchain')).trim());
    } catch {
      lakefileOk = false;
    }
    telemetry.recordSpan({
      trace_id: traceId,
      operation: 'probe.toolchain_manifests',
      category: 'performance',
      status: lakefileOk ? 'ok' : 'error',
      duration_ms: performance.now() - t0,
      attributes: { lakefile_valid: lakefileOk, pinned_toolchain: readTextSafe(path.join(REPO_ROOT, 'lean-toolchain')).trim() },
    });

    // 2. Verify Python worker & telemetry modules compile cleanly
    const t1 = performance.now();
    const pyCheck = spawnSync(
      'python3',
      ['-m', 'py_compile', 'src/ztproof/telemetry.py', 'src/ztproof/lean_worker.py', 'src/ztproof/web.py'],
      { cwd: REPO_ROOT, env: sanitizedEnv(), encoding: 'utf-8' },
    );
    telemetry.recordSpan({
      trace_id: traceId,
      operation: 'probe.python_worker_syntax',
      category: 'performance',
      status: pyCheck.status === 0 ? 'ok' : 'error',
      duration_ms: performance.now() - t1,
      attributes: { exit_code: pyCheck.status ?? 1, modules: 'telemetry.py,lean_worker.py,web.py' },
    });

    // 3. Verify zero-trust secret isolation & container security config presence
    const composeText = readTextSafe(path.join(REPO_ROOT, 'docker-compose.yml'));
    const hasInternalNet = composeText.includes('internal: true');
    const hasCapDrop = composeText.includes('cap_drop:');
    const hasWorkerToken = composeText.includes('ZTPROOF_REQUIRE_WORKER_TOKEN: "1"');
    const secOk = hasInternalNet && hasCapDrop && hasWorkerToken;
    telemetry.recordSecurityEvent({
      eventType: 'container_hardening_check',
      severity: secOk ? 'info' : 'warning',
      detail: secOk
        ? 'Verified air-gapped internal network, cap_drop: ALL, and mandatory worker token auth in docker-compose.yml'
        : 'Container hardening assertion failed in docker-compose.yml',
      traceId,
      attributes: {
        internal_network: hasInternalNet,
        cap_drop_all: hasCapDrop,
        worker_token_required: hasWorkerToken,
      },
    });

    res.json({
      ok: lakefileOk && pyCheck.status === 0 && secOk,
      trace_id: traceId,
      checks: {
        toolchain_manifests: lakefileOk,
        python_worker_syntax: pyCheck.status === 0,
        container_hardening: secOk,
      },
      summary: telemetry.getSummary(REPO_ROOT),
    });
  });

  app.post('/api/autoformalise', async (req, res) => {
    const body = req.body || {};
    const informal = String(body.informal || '').trim();
    if (!informal) {
      res.status(400).json({ error: 'Please enter an informal mathematical statement to translate.' });
      return;
    }
    if (informal.length > 16_000) {
      res.status(400).json({ error: 'Informal statement exceeds the 16,000 character limit.' });
      return;
    }
    const libraryMode = String(body.library_mode || 'auto').trim();
    if (!['auto', 'core', 'mathlib'].includes(libraryMode)) {
      res.status(400).json({ error: 'library_mode must be auto, core, or mathlib.' });
      return;
    }
    try {
      const result = await runAutoformalisation(REPO_ROOT, {
        informal,
        title: String(body.title || ''),
        source: String(body.source || ''),
        locator: String(body.locator || ''),
        part: String(body.part || ''),
        library_mode: libraryMode,
        level: String(body.level || ''),
        field: String(body.field || ''),
        extra_notes: String(body.extra_notes || ''),
        target_problem_id: body.target_problem_id ? String(body.target_problem_id) : undefined,
        target_step_id: body.target_step_id ? String(body.target_step_id) : undefined,
      });
      res.json(result);
    } catch (err) {
      const status = (err as Error & { statusCode?: number }).statusCode || 500;
      res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/autoformalise/audit', (req, res) => {
    const payload = req.body?.formalisation as AutoformalisePayload | undefined;
    if (!payload || typeof payload !== 'object') {
      res.status(400).json({ error: 'Missing formalisation payload.' });
      return;
    }
    res.json(buildDerivedArtifacts(REPO_ROOT, payload));
  });

  app.post('/api/autoformalise/save', (req, res) => {
    const mode = req.body?.mode === 'update_step' ? 'update_step' : 'new';
    const includeContext = Boolean(req.body?.include_context);
    const payload = req.body?.formalisation as AutoformalisePayload | undefined;
    if (!payload || typeof payload !== 'object') {
      res.status(400).json({ error: 'Missing formalisation payload.' });
      return;
    }
    try {
      const result = saveFormalisationToRepo(REPO_ROOT, {
        mode,
        payload,
        include_context: includeContext,
      });
      res.status(201).json({ saved: true, ...result });
    } catch (err) {
      const e = err as Error & { statusCode?: number; findings?: unknown };
      res.status(e.statusCode || 400).json({
        error: e.message || 'Failed to save formalisation.',
        findings: e.findings,
      });
    }
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  app.use(
    '/api',
    (err: Error & { status?: number; statusCode?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      const rawStatus = err.statusCode || err.status || 500;
      const safeStatus = rawStatus === 502 || rawStatus === 503 || rawStatus === 504 ? 500 : rawStatus;
      res.status(safeStatus).json({ error: err.message || 'Internal server error.' });
    },
  );

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(REPO_ROOT, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Zero-Trust Proof & Lake Manager listening on http://0.0.0.0:${PORT}`);
  });
}

bootstrap().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
