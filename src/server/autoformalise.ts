import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import * as TOML from 'smol-toml';
import YAML from 'yaml';
import { telemetry } from './telemetry.ts';

export const AUTOFORMALISE_MODEL = 'gemini-4-hydrogen';

const CORE_MODULES = new Set(['Init', 'Std', 'Lean']);
const PROBLEM_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const STEP_ID_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const LEAN_NAME_RE = /^[A-Za-z_][A-Za-z0-9_']*(\.[A-Za-z_][A-Za-z0-9_']*)*$/;
const EMAIL_RE = /^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/;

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

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf-8').digest('hex');
}

function readTextSafe(filePath: string): string {
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf-8') : '';
}

export function stripLeanCommentsAndStrings(code: string): string {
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

export function normalizeReviewer(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const tokens = trimmed.match(/<([^<>]+)>/g) || [];
  for (const raw of tokens) {
    const inner = raw.slice(1, -1).trim();
    if (!EMAIL_RE.test(inner)) return '';
  }
  return trimmed;
}

export function preambleDeclaresAxiom(preamble: string): boolean {
  const normalized = stripLeanCommentsAndStrings(preamble).replace(/[«»]/g, '');
  const re = /(?:^|[;\n])\s*(?:@\[[^\]]*\]\s*)*(?:(?:private|protected|noncomputable|unsafe|local|scoped)\s+)*axiom\b/;
  return re.test(normalized);
}

export function getPinnedToolchain(repoRoot: string): { lean: string; mathlib: string; manifestPackages: Set<string> } {
  const lean = readTextSafe(path.join(repoRoot, 'lean-toolchain')).trim().split(':').pop() || 'v4.35.0';
  let mathlib = lean;
  const manifestPackages = new Set<string>();
  try {
    const manifest = JSON.parse(readTextSafe(path.join(repoRoot, 'lake-manifest.json')) || '{}');
    for (const pkg of Array.isArray(manifest.packages) ? manifest.packages : []) {
      const name = String(pkg.name || '').toLowerCase();
      if (name) manifestPackages.add(name);
      if (name === 'mathlib' && pkg.inputRev) {
        mathlib = String(pkg.inputRev);
      }
    }
  } catch {
    // Ignore malformed manifest
  }
  return { lean, mathlib, manifestPackages };
}

export function unwrapLatexFence(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:latex|tex)?\s*\n([\s\S]*?)\n?```$/i);
  return (fenced ? fenced[1] : trimmed).trim();
}

export function buildAutoformalisePrompt(
  repoRoot: string,
  params: {
    informal: string;
    title?: string;
    source?: string;
    library_mode?: string;
    level?: string;
    field?: string;
    extra_notes?: string;
  },
): { version: string; text: string; sha256: string } {
  const tpl = readTextSafe(path.join(repoRoot, 'prompts', 'v2', 'autoformalise.md'));
  const { lean } = getPinnedToolchain(repoRoot);
  const modeLabels: Record<string, string> = {
    core: 'Core Lean only (no Mathlib imports; imports MUST be [])',
    mathlib: 'Mathlib (import Mathlib or minimal accurate Mathlib modules)',
    auto: 'Auto (prefer Core Lean for elementary claims; use Mathlib when needed)',
  };
  const directiveLabels: Record<string, string> = {
    core: 'Core Lean 4 only (no Mathlib imports)',
    mathlib: 'Mathlib',
    auto: 'Mathlib (or Core Lean 4 for elementary claims)',
  };
  const mode = params.library_mode || 'mathlib';
  const cleanLatex = unwrapLatexFence(params.informal);
  const values: Record<string, string> = {
    lean_version: lean,
    library_mode: modeLabels[mode] || mode,
    library_directive: directiveLabels[mode] || 'Mathlib',
    title: (params.title || '').trim() || '(untitled mathematical claim)',
    source: (params.source || '').trim() || '(user-supplied problem)',
    level: (params.level || '').trim() || 'unspecified',
    field: (params.field || '').trim() || 'mathematics',
    informal: cleanLatex,
    extra_notes: (params.extra_notes || '').trim()
      ? `## Additional Notes & Constraints\n${(params.extra_notes || '').trim()}`
      : '',
  };
  const text = tpl.replace(/\{\{(\w+)\}\}/g, (_, k: string) => values[k] ?? `{{${k}}}`).trim() + '\n';
  return { version: 'v2', text, sha256: sha256(text) };
}

export function auditFormalisation(
  repoRoot: string,
  input: {
    problem_id: string;
    step_id: string;
    theorem_name: string;
    signature: string;
    imports: string[];
    preamble: string;
    reviewed_by?: string;
  },
): AuditFinding[] {
  const findings: AuditFinding[] = [];
  const { manifestPackages } = getPinnedToolchain(repoRoot);

  if (!PROBLEM_ID_RE.test(input.problem_id)) {
    findings.push({
      severity: 'error',
      code: 'invalid_problem_id',
      message: `Problem slug "${input.problem_id}" must be lowercase kebab-case (a-z, 0-9, -).`,
    });
  } else {
    findings.push({ severity: 'pass', code: 'problem_id', message: `Valid problem slug \`${input.problem_id}\`.` });
  }

  if (!STEP_ID_RE.test(input.step_id)) {
    findings.push({
      severity: 'error',
      code: 'invalid_step_id',
      message: `Step id "${input.step_id}" must use lowercase letters, digits, underscores, or dashes.`,
    });
  }

  if (!LEAN_NAME_RE.test(input.theorem_name)) {
    findings.push({
      severity: 'error',
      code: 'invalid_theorem_name',
      message: `Theorem name "${input.theorem_name}" is not a valid Lean 4 identifier.`,
    });
  } else {
    findings.push({
      severity: 'pass',
      code: 'theorem_name',
      message: `Valid Lean identifier \`${input.theorem_name}\`.`,
    });
  }

  const badImports: string[] = [];
  for (const mod of input.imports) {
    if (!LEAN_NAME_RE.test(mod)) {
      badImports.push(mod);
      continue;
    }
    const rootPkg = mod.split('.')[0];
    if (!CORE_MODULES.has(rootPkg) && !manifestPackages.has(rootPkg.toLowerCase())) {
      badImports.push(mod);
    }
  }
  if (badImports.length > 0) {
    findings.push({
      severity: 'error',
      code: 'unknown_import',
      message: `Import(s) not present in Core Lean or lake-manifest.json: ${badImports.join(', ')}.`,
    });
  } else {
    findings.push({
      severity: 'pass',
      code: 'imports',
      message: `Imports verified (${input.imports.length ? input.imports.join(', ') : 'Core Lean only'}).`,
    });
  }

  if (preambleDeclaresAxiom(input.preamble)) {
    findings.push({
      severity: 'error',
      code: 'preamble_axiom',
      message: 'Preamble declares an `axiom`. Model unproved background theorems as `def` + explicit hypothesis.',
    });
  } else {
    findings.push({ severity: 'pass', code: 'preamble', message: 'Preamble is axiom-free.' });
  }

  const cleanSig = stripLeanCommentsAndStrings(input.signature).trim();
  if (!cleanSig) {
    findings.push({ severity: 'error', code: 'empty_signature', message: 'Theorem signature is empty.' });
  } else {
    if (cleanSig.includes(':=')) {
      findings.push({
        severity: 'error',
        code: 'signature_has_body',
        message: 'Signature must contain binders and return type only (omit `:=` and any proof body).',
      });
    }
    if (/\b(?:sorry|admit|axiom|native_decide)\b/.test(cleanSig)) {
      findings.push({
        severity: 'error',
        code: 'forbidden_token_in_signature',
        message: 'Signature contains a forbidden token (`sorry`, `admit`, `axiom`, or `native_decide`).',
      });
    }
    if (/:\s*True\s*$/.test(cleanSig)) {
      findings.push({
        severity: 'warning',
        code: 'trivial_conclusion',
        message: 'Conclusion ends in `: True` — check whether the statement was weakened.',
      });
    }
    if (/\b(?:Nat|ℕ)\b/.test(cleanSig) && /\s-\s/.test(cleanSig)) {
      findings.push({
        severity: 'warning',
        code: 'nat_subtraction',
        message: 'Signature uses `-` with `Nat`/`ℕ`; confirm truncating natural subtraction is intended.',
      });
    }
    if (cleanSig.includes('/') && !/(?:≠\s*0|0\s*<|>\s*0|NeZero)/.test(cleanSig)) {
      findings.push({
        severity: 'warning',
        code: 'division_by_zero_guard',
        message: 'Signature uses division `/` without an explicit non-zero guard (in Lean, `x / 0 = 0`).',
      });
    }
  }

  const cleanReviewer = normalizeReviewer(input.reviewed_by || '');
  if (!cleanReviewer) {
    findings.push({
      severity: 'warning',
      code: 'unreviewed_statement',
      message: 'Statement is unreviewed: Lean verifies proofs against this exact type, not mathematical intent.',
    });
  } else {
    findings.push({ severity: 'pass', code: 'reviewed', message: `Reviewed by ${cleanReviewer}.` });
  }

  return findings;
}

function tomlStr(v: string): string {
  return JSON.stringify(v);
}

function tomlMultiline(v: string): string {
  const clean = v.replace(/\r\n/g, '\n').trim();
  if (!clean.includes('\n')) return tomlStr(clean);
  const escaped = clean.replace(/\\/g, '\\\\').replace(/"""/g, '\\"""');
  return `"""\n${escaped}\n"""`;
}

export function renderProblemToml(p: {
  problem_id: string;
  title: string;
  source: string;
  status: string;
  informal: string;
  imports: string[];
  preamble: string;
  step_id: string;
  step_informal: string;
  theorem_name: string;
  signature: string;
  formalised_by: string;
  reviewed_by: string;
  locator?: string;
  part?: string;
}): string {
  const lines: string[] = [
    `id = ${tomlStr(p.problem_id)}`,
    `title = ${tomlStr(p.title || p.problem_id)}`,
    `source = ${tomlStr(p.source || 'Autoformalised problem')}`,
    `status = ${tomlStr(p.status || 'known')}`,
    `informal = ${tomlMultiline(p.informal)}`,
    `imports = [${p.imports.map(tomlStr).join(', ')}]`,
  ];
  if (p.preamble.trim()) {
    lines.push(`preamble = ${tomlMultiline(p.preamble)}`);
  }
  lines.push('', '[document]', 'kind = "note"', '', '[[steps]]', `id = ${tomlStr(p.step_id)}`);
  if (p.part?.trim()) lines.push(`part = ${tomlStr(p.part.trim())}`);
  if (p.locator?.trim()) lines.push(`locator = ${tomlStr(p.locator.trim())}`);
  lines.push(
    `informal = ${tomlMultiline(p.step_informal || p.informal)}`,
    `theorem = ${tomlStr(p.theorem_name)}`,
    `signature = ${tomlMultiline(p.signature)}`,
    `formalised_by = ${tomlStr(p.formalised_by || `autoformaliser (${AUTOFORMALISE_MODEL})`)}`,
    `reviewed_by = ${tomlStr(normalizeReviewer(p.reviewed_by || ''))}`,
    '',
  );
  return lines.join('\n');
}

export function renderContextYaml(
  repoRoot: string,
  p: {
    problem_id: string;
    informal: string;
    level: string;
    field: string;
    source: string;
    imports: string[];
    conventions: string[];
    assumptions: FormalAssumption[];
    not_in_mathlib: string[];
  },
): string {
  const { lean, mathlib } = getPinnedToolchain(repoRoot);
  const doc = {
    problem: {
      id: p.problem_id,
      informal: p.informal.trim(),
      level: p.level.trim() || 'unspecified',
      field: p.field.trim() || 'mathematics',
      source: p.source.trim() || 'Autoformalised problem',
    },
    toolchain: { lean, mathlib },
    imports: p.imports,
    conventions: p.conventions,
    assumptions: p.assumptions.map((a) => ({
      name: a.name,
      stands_for: a.stands_for,
      how_to_use: a.how_to_use || 'Pass as an explicit hypothesis.',
      reviewed_by: '',
    })),
    not_in_mathlib: p.not_in_mathlib,
    forbidden: [
      'sorry, admit, or unfinished goals',
      'axiom declarations or native_decide',
      'altering the pinned statement or adding hypotheses',
    ],
    budget: {
      max_attempts: 4,
      max_seconds_per_build: 120,
      max_heartbeats: 400000,
    },
  };
  return YAML.stringify(doc);
}

export function buildDerivedArtifacts(repoRoot: string, payload: AutoformalisePayload) {
  const ztPreamble =
    payload.imports.map((m) => `import ${m}`).join('\n') +
    (payload.imports.length ? '\n\n' : '') +
    (payload.preamble.trim() ? payload.preamble.trim() + '\n' : '');
  const ztStatement = `import ZtPreamble\n\ntheorem ${payload.theorem_name} ${payload.signature.trim()} := sorry\n`;
  const statementSha = sha256(`${ztPreamble}\0${ztStatement}`);
  const auditFindings = auditFormalisation(repoRoot, {
    problem_id: payload.problem_id,
    step_id: payload.step_id,
    theorem_name: payload.theorem_name,
    signature: payload.signature,
    imports: payload.imports,
    preamble: payload.preamble,
    reviewed_by: payload.reviewed_by,
  });
  const problemToml = renderProblemToml({
    problem_id: payload.problem_id,
    title: payload.title,
    source: payload.source,
    status: payload.status,
    informal: payload.informal,
    imports: payload.imports,
    preamble: payload.preamble,
    step_id: payload.step_id,
    step_informal: payload.step_informal || payload.informal,
    theorem_name: payload.theorem_name,
    signature: payload.signature,
    formalised_by: payload.formalised_by,
    reviewed_by: payload.reviewed_by,
    locator: payload.locator,
    part: payload.part,
  });
  const contextYaml = renderContextYaml(repoRoot, {
    problem_id: payload.problem_id,
    informal: payload.informal,
    level: payload.level,
    field: payload.field,
    source: payload.source,
    imports: payload.imports,
    conventions: payload.conventions,
    assumptions: payload.assumptions,
    not_in_mathlib: payload.not_in_mathlib,
  });

  return {
    zt_preamble_lean: ztPreamble,
    zt_statement_lean: ztStatement,
    statement_sha256: statementSha,
    problem_toml: problemToml,
    context_yaml: contextYaml,
    audit_findings: auditFindings,
  };
}

const RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    problem_id: {
      type: Type.STRING,
      description: 'Lowercase kebab-case slug suitable as a directory name under problems/, e.g. irrational-sqrt-3.',
    },
    title: {
      type: Type.STRING,
      description: 'Concise mathematical title of the problem.',
    },
    level: {
      type: Type.STRING,
      description: 'Difficulty level (e.g. A-level, Undergraduate, Masters, PhD, Research).',
    },
    field: {
      type: Type.STRING,
      description: 'Mathematical field (e.g. Number Theory, Algebra, Real Analysis, Combinatorics).',
    },
    imports: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Minimal accurate Lean 4 module imports (empty array [] if Core Lean only).',
    },
    preamble: {
      type: Type.STRING,
      description: 'Optional Lean 4 helper definitions with /-- ... -/ doc comments. NEVER declare `axiom`. Empty string if not needed.',
    },
    theorem_name: {
      type: Type.STRING,
      description: 'Valid Lean 4 identifier for the theorem (e.g. IrrationalSqrt3.main or sum_first_odds).',
    },
    signature: {
      type: Type.STRING,
      description: 'Exact Lean 4 binders and return type starting with binders or `:`, with NO `:=` and NO proof body.',
    },
    annotated_lean: {
      type: Type.STRING,
      description: 'Single standalone Lean 4 statement file (with `import Mathlib` when in Mathlib mode, explicit type annotations on every bound variable, spelled-out domain guards, module docstring /-! ... -/, and line-by-line `--` comments mapping each LaTeX clause to Lean 4), ending strictly with `:= by sorry` (statement formalisation only, never proof synthesis).',
    },
    translation_breakdown: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          informal_clause: { type: Type.STRING, description: 'Exact phrase or mathematical condition from the informal problem.' },
          lean_expression: { type: Type.STRING, description: 'Exact Lean 4 type, binder, or term translating that clause.' },
          role: { type: Type.STRING, description: 'One of: quantifier, domain, hypothesis, definition, conclusion.' },
          comment: { type: Type.STRING, description: 'Detailed explanation of design choice, notation, or Mathlib correspondence.' },
        },
        required: ['informal_clause', 'lean_expression', 'role', 'comment'],
      },
      description: 'Clause-by-clause alignment table from informal mathematics to Lean 4.',
    },
    semantic_caveats: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          severity: { type: Type.STRING, description: 'Either "info" or "warning".' },
          title: { type: Type.STRING, description: 'Short title of the semantic or Lean-specific subtlety.' },
          detail: { type: Type.STRING, description: 'Clear explanation of the subtlety (e.g. Nat subtraction, coercions, iff vs implication, implicit assumptions).' },
        },
        required: ['severity', 'title', 'detail'],
      },
      description: 'Important semantic notes and potential Lean 4 formalisation pitfalls for the human reviewer.',
    },
    assumptions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING, description: 'Name of a preamble `def` standing for an assumed deep theorem.' },
          stands_for: { type: Type.STRING, description: 'Plain-English mathematical theorem it represents.' },
          how_to_use: { type: Type.STRING, description: 'How the proof should consume it as an explicit hypothesis.' },
        },
        required: ['name', 'stands_for', 'how_to_use'],
      },
      description: 'Named assumptions defined in preamble and passed as hypotheses (empty array if none).',
    },
    conventions: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Short formalisation convention notes for context.yaml.',
    },
    not_in_mathlib: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Notes about concepts not in Mathlib (empty array if everything is standard).',
    },
    back_translation: {
      type: Type.STRING,
      description: 'Literal, faithful English reading of the exact Lean 4 theorem signature so a mathematician can detect drift or vacuity.',
    },
    review_checklist: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: '3 to 6 concrete yes/no verification checks tailored to this formalisation for a human mathematician.',
    },
  },
  required: [
    'problem_id',
    'title',
    'level',
    'field',
    'imports',
    'preamble',
    'theorem_name',
    'signature',
    'annotated_lean',
    'translation_breakdown',
    'semantic_caveats',
    'assumptions',
    'conventions',
    'not_in_mathlib',
    'back_translation',
    'review_checklist',
  ],
};

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60);
  return cleaned || 'formalised-problem';
}

export async function runAutoformalisation(
  repoRoot: string,
  params: {
    informal: string;
    title?: string;
    source?: string;
    locator?: string;
    part?: string;
    library_mode?: string;
    level?: string;
    field?: string;
    extra_notes?: string;
    target_problem_id?: string;
    target_step_id?: string;
  },
) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    const err = new Error(
      'GEMINI_API_KEY is not configured on the server. Please check or select your Gemini API key in Settings > Secrets, then retry.',
    );
    (err as Error & { statusCode?: number }).statusCode = 424;
    throw err;
  }

  const prompt = buildAutoformalisePrompt(repoRoot, params);
  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  const systemInstruction =
    'You are an expert Lean 4 and Mathlib formalisation mathematician working inside the ztproof zero-trust verification platform. ' +
    'Produce faithful, heavily commented, idiomatically typed Lean 4 theorem statements that strictly obey zero-trust rules (never declare axioms; expose every hidden assumption; warn about Lean-specific semantic traps). ' +
    'Return strictly valid JSON conforming to the provided schema.';

  let lastError: unknown = null;
  let rawText = '';
  let inputTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  const startedAt = Date.now();
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await ai.models.generateContent({
        model: AUTOFORMALISE_MODEL,
        contents: prompt.text,
        config: {
          systemInstruction,
          responseMimeType: 'application/json',
          responseSchema: RESPONSE_SCHEMA,
          thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM },
        },
      });
      const usageMeta = (response as unknown as {
        usageMetadata?: {
          promptTokenCount?: number;
          candidatesTokenCount?: number;
          thoughtsTokenCount?: number;
        };
      }).usageMetadata;
      if (usageMeta) {
        inputTokens += Number(usageMeta.promptTokenCount || 0);
        outputTokens += Number(usageMeta.candidatesTokenCount || 0);
        thinkingTokens += Number(usageMeta.thoughtsTokenCount || 0);
      }
      rawText = (response.text ?? '').trim();
      if (!rawText) {
        throw new Error('Model returned an empty response.');
      }
      lastError = null;
      break;
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      const retryable = /429|503|UNAVAILABLE|RESOURCE_EXHAUSTED|ECONNRESET/i.test(msg);
      if (!retryable || attempt === 2) break;
      await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
    }
  }

  const durationSeconds = (Date.now() - startedAt) / 1000;

  if (lastError) {
    telemetry.recordLlmUsage({
      provider: 'google',
      model: AUTOFORMALISE_MODEL,
      operation: 'autoformalise',
      inputTokens,
      outputTokens,
      thinkingTokens,
      durationSeconds,
      status: 'error',
      extra: { library_mode: params.library_mode || 'auto' },
    });
    const msg = lastError instanceof Error ? lastError.message : String(lastError);
    const wrapped = new Error(`Autoformalisation model request failed: ${msg}`);
    (wrapped as Error & { statusCode?: number }).statusCode = /403|401|API_KEY_INVALID|PERMISSION_DENIED/i.test(msg)
      ? 403
      : /429|RESOURCE_EXHAUSTED/i.test(msg)
        ? 429
        : 500;
    throw wrapped;
  }

  const estimatedCostUsd = telemetry.recordLlmUsage({
    provider: 'google',
    model: AUTOFORMALISE_MODEL,
    operation: 'autoformalise',
    inputTokens,
    outputTokens,
    thinkingTokens,
    durationSeconds,
    status: 'ok',
    extra: { library_mode: params.library_mode || 'auto' },
  });

  let parsed: Record<string, any>;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error('Failed to parse structured JSON output from the autoformalisation model.');
  }

  const imports = (Array.isArray(parsed.imports) ? parsed.imports : [])
    .map((x: unknown) => String(x).trim())
    .filter(Boolean);
  const enforcedImports = params.library_mode === 'core' ? [] : imports;

  const payload: AutoformalisePayload = {
    problem_id: params.target_problem_id ? params.target_problem_id.trim() : sanitizeSlug(String(parsed.problem_id || params.title || '')),
    step_id: params.target_step_id ? params.target_step_id.trim() : 'main',
    title: String(parsed.title || params.title || '').trim(),
    source: (params.source || '').trim() || 'Autoformalised problem',
    status: 'known',
    level: String(parsed.level || params.level || '').trim(),
    field: String(parsed.field || params.field || '').trim(),
    informal: params.informal.trim(),
    step_informal: params.informal.trim(),
    locator: (params.locator || '').trim(),
    part: (params.part || '').trim(),
    imports: enforcedImports,
    preamble: String(parsed.preamble || '').trim(),
    theorem_name: String(parsed.theorem_name || 'main').trim(),
    signature: String(parsed.signature || '').trim().replace(/:=[\s\S]*$/, '').trim(),
    annotated_lean: String(parsed.annotated_lean || '').trim(),
    translation_breakdown: Array.isArray(parsed.translation_breakdown)
      ? parsed.translation_breakdown.map((c: Record<string, unknown>) => ({
          informal_clause: String(c.informal_clause || ''),
          lean_expression: String(c.lean_expression || ''),
          role: String(c.role || 'clause'),
          comment: String(c.comment || ''),
        }))
      : [],
    semantic_caveats: Array.isArray(parsed.semantic_caveats)
      ? parsed.semantic_caveats.map((c: Record<string, unknown>) => ({
          severity: c.severity === 'warning' ? 'warning' : 'info',
          title: String(c.title || ''),
          detail: String(c.detail || ''),
        }))
      : [],
    assumptions: Array.isArray(parsed.assumptions)
      ? parsed.assumptions.map((a: Record<string, unknown>) => ({
          name: String(a.name || '').trim(),
          stands_for: String(a.stands_for || '').trim(),
          how_to_use: String(a.how_to_use || 'Pass as an explicit hypothesis.').trim(),
        }))
      : [],
    conventions: Array.isArray(parsed.conventions) ? parsed.conventions.map((x: unknown) => String(x)) : [],
    not_in_mathlib: Array.isArray(parsed.not_in_mathlib) ? parsed.not_in_mathlib.map((x: unknown) => String(x)) : [],
    back_translation: String(parsed.back_translation || '').trim(),
    review_checklist: Array.isArray(parsed.review_checklist) ? parsed.review_checklist.map((x: unknown) => String(x)) : [],
    formalised_by: `autoformaliser (${AUTOFORMALISE_MODEL})`,
    reviewed_by: '',
  };

  const derived = buildDerivedArtifacts(repoRoot, payload);

  return {
    model: AUTOFORMALISE_MODEL,
    prompt_version: prompt.version,
    prompt_sha256: prompt.sha256,
    prompt_text: prompt.text,
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      thinking_tokens: thinkingTokens,
      total_tokens: inputTokens + outputTokens + thinkingTokens,
      estimated_cost_usd: estimatedCostUsd,
      duration_seconds: Number(durationSeconds.toFixed(2)),
    },
    formalisation: payload,
    ...derived,
  };
}

function writeAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, content, 'utf-8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

export function saveFormalisationToRepo(
  repoRoot: string,
  opts: {
    mode: 'new' | 'update_step';
    payload: AutoformalisePayload;
    include_context: boolean;
  },
): { saved_files: string[]; problem_id: string; step_id: string; audit_findings: AuditFinding[] } {
  const { payload, mode, include_context } = opts;
  const problemsBase = path.resolve(repoRoot, 'problems');
  const auditFindings = auditFormalisation(repoRoot, {
    problem_id: payload.problem_id,
    step_id: payload.step_id,
    theorem_name: payload.theorem_name,
    signature: payload.signature,
    imports: payload.imports,
    preamble: payload.preamble,
    reviewed_by: payload.reviewed_by,
  });

  const errors = auditFindings.filter((f) => f.severity === 'error');
  if (errors.length > 0) {
    const err = new Error(errors.map((e) => e.message).join(' '));
    (err as Error & { statusCode?: number; findings?: AuditFinding[] }).statusCode = 400;
    (err as Error & { findings?: AuditFinding[] }).findings = auditFindings;
    throw err;
  }

  const targetDir = path.resolve(problemsBase, payload.problem_id);
  if (!targetDir.startsWith(problemsBase + path.sep) || path.dirname(targetDir) !== problemsBase) {
    const err = new Error('Invalid problem path.');
    (err as Error & { statusCode?: number }).statusCode = 400;
    throw err;
  }

  const tomlPath = path.join(targetDir, 'problem.toml');
  const savedFiles: string[] = [];

  if (mode === 'new') {
    if (fs.existsSync(tomlPath)) {
      const err = new Error(`Problem "${payload.problem_id}" already exists. Choose a new slug or update an existing step.`);
      (err as Error & { statusCode?: number }).statusCode = 409;
      throw err;
    }
    const derived = buildDerivedArtifacts(repoRoot, payload);
    // Validate TOML and YAML round-trip before writing anything to disk
    TOML.parse(derived.problem_toml);
    if (include_context) {
      YAML.parse(derived.context_yaml);
    }
    writeAtomic(tomlPath, derived.problem_toml);
    savedFiles.push(`problems/${payload.problem_id}/problem.toml`);
    if (include_context) {
      const ctxPath = path.join(targetDir, 'context.yaml');
      writeAtomic(ctxPath, derived.context_yaml);
      savedFiles.push(`problems/${payload.problem_id}/context.yaml`);
    }
    return { saved_files: savedFiles, problem_id: payload.problem_id, step_id: payload.step_id, audit_findings: auditFindings };
  }

  // mode === 'update_step': update an existing problem's step in place
  if (!fs.existsSync(tomlPath)) {
    const err = new Error(`Problem "${payload.problem_id}" does not exist.`);
    (err as Error & { statusCode?: number }).statusCode = 404;
    throw err;
  }
  const existingText = fs.readFileSync(tomlPath, 'utf-8');
  const parsed = TOML.parse(existingText) as Record<string, any>;
  const steps: Array<Record<string, any>> = Array.isArray(parsed.steps) ? parsed.steps : [];
  const stepIdx = steps.findIndex((s) => String(s.id || '') === payload.step_id);
  if (stepIdx === -1) {
    const err = new Error(`Step "${payload.step_id}" not found in problem "${payload.problem_id}".`);
    (err as Error & { statusCode?: number }).statusCode = 404;
    throw err;
  }

  // Merge unique imports & update step fields cleanly
  const existingImports: string[] = Array.isArray(parsed.imports) ? parsed.imports.map(String) : [];
  const mergedImports = Array.from(new Set([...existingImports, ...payload.imports]));
  const existingPreamble = String(parsed.preamble || '').trim();
  const mergedPreamble =
    payload.preamble.trim() && !existingPreamble.includes(payload.preamble.trim())
      ? existingPreamble
        ? `${existingPreamble}\n\n${payload.preamble.trim()}`
        : payload.preamble.trim()
      : existingPreamble;

  steps[stepIdx] = {
    ...steps[stepIdx],
    theorem: payload.theorem_name,
    signature: payload.signature.trim(),
    formalised_by: payload.formalised_by || `autoformaliser (${AUTOFORMALISE_MODEL})`,
    reviewed_by: normalizeReviewer(payload.reviewed_by || ''),
  };

  // Re-serialize problem.toml deterministically
  const doc = (parsed.document || {}) as Record<string, any>;
  const outLines: string[] = [
    `id = ${tomlStr(String(parsed.id || payload.problem_id))}`,
    `title = ${tomlStr(String(parsed.title || payload.title))}`,
    `source = ${tomlStr(String(parsed.source || payload.source))}`,
    `status = ${tomlStr(String(parsed.status || 'known'))}`,
    `informal = ${tomlMultiline(String(parsed.informal || ''))}`,
    `imports = [${mergedImports.map(tomlStr).join(', ')}]`,
  ];
  if (mergedPreamble) {
    outLines.push(`preamble = ${tomlMultiline(mergedPreamble)}`);
  }
  if (Object.keys(doc).length > 0) {
    outLines.push('', '[document]');
    for (const [k, v] of Object.entries(doc)) {
      if (typeof v === 'string' && v.trim()) {
        outLines.push(`${k} = ${tomlStr(v)}`);
      }
    }
  }
  for (const s of steps) {
    outLines.push('', '[[steps]]');
    outLines.push(`id = ${tomlStr(String(s.id || ''))}`);
    if (s.part) outLines.push(`part = ${tomlStr(String(s.part))}`);
    if (s.locator) outLines.push(`locator = ${tomlStr(String(s.locator))}`);
    outLines.push(`informal = ${tomlMultiline(String(s.informal || ''))}`);
    if (s.theorem) outLines.push(`theorem = ${tomlStr(String(s.theorem))}`);
    if (s.signature) outLines.push(`signature = ${tomlMultiline(String(s.signature))}`);
    if (s.formalised_by) outLines.push(`formalised_by = ${tomlStr(String(s.formalised_by))}`);
    if (s.reviewed_by !== undefined) outLines.push(`reviewed_by = ${tomlStr(String(s.reviewed_by || ''))}`);
    if (s.expect && s.expect !== 'proved') outLines.push(`expect = ${tomlStr(String(s.expect))}`);
  }
  outLines.push('');
  const updatedToml = outLines.join('\n');
  TOML.parse(updatedToml); // Verify valid TOML before atomic replace
  writeAtomic(tomlPath, updatedToml);
  savedFiles.push(`problems/${payload.problem_id}/problem.toml`);

  return { saved_files: savedFiles, problem_id: payload.problem_id, step_id: payload.step_id, audit_findings: auditFindings };
}
