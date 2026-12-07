import { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  ArrowUpRight,
  Check,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  Code2,
  Copy,
  Eraser,
  FileCode2,
  RefreshCw,
  Save,
  Languages,
} from 'lucide-react';
import type {
  AuditFinding,
  AutoformalisePayload,
  AutoformaliseResponse,
  ProblemItem,
} from '../types';

interface Props {
  problems: ProblemItem[];
  initialTarget: { problemId: string; stepId: string } | null;
  leanToolchain?: string;
  onProblemSaved: () => Promise<void>;
  onOpenInGate: (problemId: string, stepId: string, code?: string) => void;
}

interface ExamplePreset {
  label: string;
  title: string;
  source: string;
  level: string;
  field: string;
  library: 'auto' | 'core' | 'mathlib';
  informal: string;
  notes: string;
}

const LATEX_PLACEHOLDER_BODY =
  '% Paste your raw LaTeX problem (plus any custom \\newcommand definitions) here';

const LATEX_STARTER_TEMPLATE = `\`\`\`latex\n${LATEX_PLACEHOLDER_BODY}\n\`\`\``;

function unwrapLatexFence(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:latex|tex)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i);
  return match ? match[1].trim() : trimmed;
}

function stripCosmeticLatex(raw: string): { cleaned: string; removedCount: number } {
  const patterns: RegExp[] = [
    /\\vspace\*?\{[^{}]*\}/g,
    /\\hspace\*?\{[^{}]*\}/g,
    /\\label\{[^{}]*\}/g,
    /\\(?:eq|page)?ref\{[^{}]*\}/g,
    /\\(?:noindent|smallskip|medskip|bigskip|clearpage|newpage|pagebreak|linebreak|centering)\b[ \t]*/g,
  ];
  let removedCount = 0;
  let cleaned = raw;
  for (const rx of patterns) {
    cleaned = cleaned.replace(rx, () => {
      removedCount += 1;
      return '';
    });
  }
  cleaned = cleaned.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  return { cleaned, removedCount };
}

const PRESETS: ExamplePreset[] = [
  {
    label: 'Mathlib · AM-GM for two reals',
    title: 'Two-variable AM-GM inequality',
    source: 'Real analysis exercise',
    level: 'A-level',
    field: 'Real Analysis',
    library: 'mathlib',
    informal: [
      '```latex',
      '\\newcommand{\\R}{\\mathbb{R}}',
      'For all $x, y \\in \\R$ with $x \\ge 0$ and $y \\ge 0$, prove that',
      '\\[ \\sqrt{x y} \\le \\frac{x + y}{2}, \\]',
      'with equality if and only if $x = y$.',
      '```',
    ].join('\n'),
    notes: 'State both the inequality and the iff equality condition with explicit non-negativity guards.',
  },
  {
    label: 'Mathlib · Irrationality of √3',
    title: 'Irrationality of the square root of 3',
    source: 'Classic proof by contradiction',
    level: 'Undergraduate',
    field: 'Number Theory',
    library: 'mathlib',
    informal: [
      '```latex',
      '\\newcommand{\\R}{\\mathbb{R}}',
      '\\newcommand{\\Q}{\\mathbb{Q}}',
      'Prove that $\\sqrt{3} \\in \\R \\setminus \\Q$ (i.e., $\\sqrt{3}$ is irrational).',
      '```',
    ].join('\n'),
    notes: 'Use Mathlib Irrational (Real.sqrt 3) and comment on how Mathlib defines Irrational.',
  },
  {
    label: 'Mathlib · Sum of cubes',
    title: 'Sum of the first n cubes',
    source: 'Elementary induction exercise',
    level: 'A-level',
    field: 'Number Theory',
    library: 'mathlib',
    informal: [
      '```latex',
      '\\newcommand{\\N}{\\mathbb{N}}',
      'For every $n \\in \\N$, prove that',
      '\\[ 4 \\sum_{k=0}^{n} k^3 = (n (n + 1))^2. \\]',
      '```',
    ].join('\n'),
    notes: 'Keep the multiplication form 4 * sum = (n * (n + 1))^2 to avoid natural-number division or subtraction truncation.',
  },
  {
    label: 'Core Lean · Divisibility of n³ - n',
    title: 'Three consecutive integers product is divisible by 6',
    source: 'Elementary number theory',
    level: 'A-level',
    field: 'Number Theory',
    library: 'core',
    informal: [
      '```latex',
      '\\newcommand{\\Z}{\\mathbb{Z}}',
      'For every $n \\in \\Z$, prove that $6 \\mid (n^3 - n)$.',
      '```',
    ].join('\n'),
    notes: 'Use Int (not Nat) so n^3 - n has exact integer subtraction without truncation.',
  },
];

type OutputTab = 'annotated' | 'audit' | 'artifacts';

export function AutoformaliseView({
  problems,
  initialTarget,
  leanToolchain,
  onProblemSaved,
  onOpenInGate,
}: Props) {
  const unformalisedTargets = useMemo(() => {
    const list: Array<{ problem: ProblemItem; stepId: string; part: string; locator: string; informal: string }> = [];
    for (const p of problems) {
      for (const s of p.steps) {
        if (!s.formalised) {
          list.push({
            problem: p,
            stepId: s.id,
            part: s.part,
            locator: s.locator,
            informal: s.informal,
          });
        }
      }
    }
    return list;
  }, [problems]);

  const [sourceMode, setSourceMode] = useState<'new' | 'existing'>(
    initialTarget ? 'existing' : 'new',
  );
  const [selectedExistingKey, setSelectedExistingKey] = useState<string>(
    initialTarget
      ? `${initialTarget.problemId}/${initialTarget.stepId}`
      : unformalisedTargets[0]
        ? `${unformalisedTargets[0].problem.id}/${unformalisedTargets[0].stepId}`
        : '',
  );

  // Input form state
  const [title, setTitle] = useState('');
  const [source, setSource] = useState('');
  const [locator, setLocator] = useState('');
  const [part, setPart] = useState('');
  const [level, setLevel] = useState('Undergraduate');
  const [field, setField] = useState('Number Theory');
  const [libraryMode, setLibraryMode] = useState<'auto' | 'core' | 'mathlib'>('mathlib');
  const [informal, setInformal] = useState('');
  const [extraNotes, setExtraNotes] = useState('');
  const [latexCleanNote, setLatexCleanNote] = useState<string | null>(null);

  const leanVersion = useMemo(() => {
    const raw = (leanToolchain || '').trim();
    if (!raw) return 'v4.35.0';
    const parts = raw.split(':');
    return parts[parts.length - 1] || 'v4.35.0';
  }, [leanToolchain]);

  const promptPreview = useMemo(() => {
    const libLabel =
      libraryMode === 'core'
        ? 'Core Lean 4 only (no Mathlib imports)'
        : libraryMode === 'auto'
          ? 'Mathlib (or Core Lean 4 for elementary claims)'
          : 'Mathlib';
    const body = unwrapLatexFence(informal) || LATEX_PLACEHOLDER_BODY;
    return [
      `Translate the LaTeX problem below into a Lean 4 theorem statement using ${libLabel} (Lean ${leanVersion}).`,
      '- Output ONLY one ```lean code block.',
      '- Formalise the statement only and end with `:= by sorry`.',
      '- Use explicit types for all variables and avoid `ℕ` subtraction unless strictly intended.',
      '- Spell out any implicit domain guards (e.g., non-zero denominators, positivity).',
      '',
      '```latex',
      body,
      '```',
    ].join('\n');
  }, [informal, libraryMode, leanVersion]);

  // Autoformalisation result & editable copy
  const [translating, setTranslating] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [response, setResponse] = useState<AutoformaliseResponse | null>(null);
  const [draft, setDraft] = useState<AutoformalisePayload | null>(null);
  const [importsText, setImportsText] = useState('');
  const [derived, setDerived] = useState<{
    zt_preamble_lean: string;
    zt_statement_lean: string;
    statement_sha256: string;
    problem_toml: string;
    context_yaml: string;
    audit_findings: AuditFinding[];
  } | null>(null);

  const [outputTab, setOutputTab] = useState<OutputTab>('annotated');
  const [checkedItems, setCheckedItems] = useState<Record<number, boolean>>({});
  const [includeContext, setIncludeContext] = useState(true);
  const [auditing, setAuditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState<{
    ok: boolean;
    message: string;
    problemId?: string;
    stepId?: string;
  } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const loadExistingTarget = (key: string) => {
    const match = unformalisedTargets.find((u) => `${u.problem.id}/${u.stepId}` === key);
    if (!match) return;
    setSelectedExistingKey(key);
    setTitle(`${match.problem.title} — ${match.stepId}`);
    setSource(match.problem.source);
    setLocator(match.locator);
    setPart(match.part);
    setLevel(match.problem.context?.level || 'Research');
    setField(match.problem.context?.field || 'Mathematics');
    setLibraryMode(match.problem.needs_packages ? 'mathlib' : 'auto');
    setInformal(match.informal);
    setExtraNotes(
      match.problem.preamble
        ? `Existing problem preamble:\n${match.problem.preamble}\nExisting imports: ${match.problem.imports.join(', ') || 'none'}`
        : match.problem.imports.length
          ? `Existing imports: ${match.problem.imports.join(', ')}`
          : '',
    );
    setErrorMsg(null);
    setSaveFeedback(null);
  };

  useEffect(() => {
    if (initialTarget) {
      const key = `${initialTarget.problemId}/${initialTarget.stepId}`;
      setSourceMode('existing');
      loadExistingTarget(key);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialTarget]);

  const applyPreset = (preset: ExamplePreset) => {
    setSourceMode('new');
    setTitle(preset.title);
    setSource(preset.source);
    setLocator('');
    setPart('');
    setLevel(preset.level);
    setField(preset.field);
    setLibraryMode(preset.library);
    setInformal(preset.informal);
    setExtraNotes(preset.notes);
    setLatexCleanNote(null);
    setErrorMsg(null);
    setSaveFeedback(null);
  };

  const handleStripCosmeticLatex = () => {
    const { cleaned, removedCount } = stripCosmeticLatex(informal);
    setInformal(cleaned);
    setLatexCleanNote(
      removedCount > 0
        ? `Removed ${removedCount} cosmetic LaTeX layout command${removedCount === 1 ? '' : 's'}.`
        : 'No cosmetic layout commands (\\vspace, \\label, \\ref, etc.) found.',
    );
  };

  const handleWrapLatexTemplate = () => {
    const trimmed = informal.trim();
    if (!trimmed) {
      setInformal(LATEX_STARTER_TEMPLATE);
      setLatexCleanNote('Inserted fenced ```latex starter template.');
      return;
    }
    const unwrapped = unwrapLatexFence(trimmed);
    setInformal(`\`\`\`latex\n${unwrapped}\n\`\`\``);
    setLatexCleanNote('Wrapped problem statement in a fenced ```latex block.');
  };

  const parseJsonSafe = async (res: Response): Promise<{ data: any; rawText: string }> => {
    const rawText = await res.text();
    try {
      return { data: rawText ? JSON.parse(rawText) : null, rawText };
    } catch {
      return { data: null, rawText };
    }
  };

  const handleTranslate = async () => {
    if (!informal.trim()) {
      setErrorMsg('Enter an informal mathematical problem statement before translating.');
      return;
    }
    setTranslating(true);
    setErrorMsg(null);
    setSaveFeedback(null);

    const existingParts = sourceMode === 'existing' ? selectedExistingKey.split('/') : [];
    try {
      const res = await fetch('/api/autoformalise', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          informal,
          title,
          source,
          locator,
          part,
          level,
          field,
          library_mode: libraryMode,
          extra_notes: extraNotes,
          target_problem_id: existingParts[0] || undefined,
          target_step_id: existingParts[1] || undefined,
        }),
      });
      const { data, rawText } = await parseJsonSafe(res);
      if (!res.ok || !data) {
        const isHtml = rawText.trim().toLowerCase().startsWith('<!doctype') || rawText.trim().startsWith('<html');
        setErrorMsg(
          data?.error ||
            (isHtml
              ? 'The server returned an HTML page instead of JSON (the server may have been restarting or timed out). Please try again.'
              : `Autoformalisation failed (HTTP ${res.status}).`),
        );
        return;
      }
      const typed = data as AutoformaliseResponse;
      setResponse(typed);
      setDraft(typed.formalisation);
      setImportsText(typed.formalisation.imports.join(', '));
      setDerived({
        zt_preamble_lean: typed.zt_preamble_lean,
        zt_statement_lean: typed.zt_statement_lean,
        statement_sha256: typed.statement_sha256,
        problem_toml: typed.problem_toml,
        context_yaml: typed.context_yaml,
        audit_findings: typed.audit_findings,
      });
      setCheckedItems({});
      setOutputTab('annotated');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Network error while calling autoformalisation API.');
    } finally {
      setTranslating(false);
    }
  };

  const handleReaudit = async (nextDraft?: AutoformalisePayload) => {
    const current = nextDraft ?? draft;
    if (!current) return;
    setAuditing(true);
    setSaveFeedback(null);
    try {
      const res = await fetch('/api/autoformalise/audit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ formalisation: current }),
      });
      const { data } = await parseJsonSafe(res);
      if (res.ok && data) {
        setDerived(data);
      }
    } finally {
      setAuditing(false);
    }
  };

  const updateDraftField = <K extends keyof AutoformalisePayload>(key: K, value: AutoformalisePayload[K]) => {
    setDraft((prev) => (prev ? { ...prev, [key]: value } : prev));
    setSaveFeedback(null);
  };

  const handleImportsChange = (val: string) => {
    setImportsText(val);
    const parsed = val
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    updateDraftField('imports', parsed);
  };

  const handleSaveToRepo = async () => {
    if (!draft) return;
    setSaving(true);
    setSaveFeedback(null);
    try {
      const res = await fetch('/api/autoformalise/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: sourceMode === 'existing' ? 'update_step' : 'new',
          include_context: sourceMode === 'new' && includeContext,
          formalisation: draft,
        }),
      });
      const { data } = await parseJsonSafe(res);
      if (!res.ok || !data) {
        if (data?.findings && derived) {
          setDerived({ ...derived, audit_findings: data.findings });
        }
        setSaveFeedback({ ok: false, message: data?.error || `Failed to pin formalisation (HTTP ${res.status}).` });
        return;
      }
      await onProblemSaved();
      setSaveFeedback({
        ok: true,
        message: `Pinned to ${(data.saved_files as string[]).join(' and ')}.`,
        problemId: data.problem_id,
        stepId: data.step_id,
      });
    } catch (err) {
      setSaveFeedback({
        ok: false,
        message: err instanceof Error ? err.message : 'Network error while saving files.',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleCopy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800);
    } catch {
      // Clipboard API unavailable in restricted iframe
    }
  };

  const errorCount = derived?.audit_findings.filter((f) => f.severity === 'error').length ?? 0;
  const warningCount = derived?.audit_findings.filter((f) => f.severity === 'warning').length ?? 0;
  const completedChecks = draft
    ? draft.review_checklist.filter((_, idx) => Boolean(checkedItems[idx])).length
    : 0;

  return (
    <div className="space-y-8">
      {/* Pipeline Context Strip */}
      <section className="border border-slate-200 bg-white rounded-lg p-6 space-y-4">
        <div className="flex flex-col md:flex-row md:items-baseline md:justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Autoformalisation Step: Informal Mathematics to Lean 4
            </h2>
            <p className="text-sm text-slate-600 mt-0.5">
              Translate a plain-English mathematical claim into a documented, auditable Lean 4 statement before pinning it for the proof gate.
            </p>
          </div>
          <div className="text-xs text-slate-500 font-mono whitespace-nowrap">
            prompts/v2/autoformalise.md
          </div>
        </div>

        <ol className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 pt-1 border-t border-slate-100">
          {[
            { num: '01', name: 'Informal Claim', desc: 'Paste problem or pick unformalised step', active: !response },
            { num: '02', name: 'Lean 4 Translation', desc: 'Annotated Lean, clauses & caveats', active: Boolean(response && !saveFeedback?.ok) },
            { num: '03', name: 'Human Review & Pin', desc: 'Back-translation, audit & problem.toml', active: Boolean(saveFeedback?.ok) },
            { num: '04', name: 'Lean 4 Gate', desc: 'Kernel check & proof verification', active: false },
          ].map((stage) => (
            <li
              key={stage.num}
              className={`rounded-md px-3.5 py-2.5 border text-xs ${
                stage.active
                  ? 'border-blue-600/40 bg-blue-50/40 text-slate-900'
                  : 'border-slate-200 bg-slate-50/50 text-slate-600'
              }`}
            >
              <div className="flex items-center gap-2 font-medium">
                <span className="font-mono tabular-nums text-slate-500">{stage.num}.</span>
                <span className={stage.active ? 'text-blue-700 font-semibold' : 'text-slate-800'}>
                  {stage.name}
                </span>
              </div>
              <div className="mt-0.5 text-slate-500">{stage.desc}</div>
            </li>
          ))}
        </ol>
      </section>

      {/* Input & Configuration Panel */}
      <section className="border border-slate-200 bg-white rounded-lg p-6 space-y-5">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div className="inline-flex items-center p-1 bg-slate-100 rounded-lg self-start">
            <button
              type="button"
              onClick={() => {
                setSourceMode('new');
                setSaveFeedback(null);
              }}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                sourceMode === 'new' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              New Math Problem
            </button>
            <button
              type="button"
              onClick={() => {
                setSourceMode('existing');
                if (selectedExistingKey) loadExistingTarget(selectedExistingKey);
              }}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                sourceMode === 'existing' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Existing Unformalised Claim ({unformalisedTargets.length})
            </button>
          </div>

          {sourceMode === 'new' && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-slate-500">Examples:</span>
              {PRESETS.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  onClick={() => applyPreset(preset)}
                  className="px-2.5 py-1 text-xs font-medium text-slate-700 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-md transition-colors whitespace-nowrap cursor-pointer"
                >
                  {preset.label}
                </button>
              ))}
            </div>
          )}
        </div>

        {sourceMode === 'existing' && (
          <div className="space-y-1.5">
            <label htmlFor="af-existing" className="block text-xs font-medium text-slate-700">
              Select an Unformalised Step from the Repository
            </label>
            {unformalisedTargets.length === 0 ? (
              <div className="text-sm text-slate-500 border border-dashed border-slate-200 rounded-lg p-4">
                Every step across all pinned problems already has a Lean 4 statement. Switch to &ldquo;New Math Problem&rdquo; to autoformalise a new claim.
              </div>
            ) : (
              <select
                id="af-existing"
                value={selectedExistingKey}
                onChange={(e) => loadExistingTarget(e.target.value)}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
              >
                {unformalisedTargets.map((item) => {
                  const key = `${item.problem.id}/${item.stepId}`;
                  return (
                    <option key={key} value={key}>
                      {key} {item.part ? `(${item.part})` : ''} — {item.informal.slice(0, 90)}
                    </option>
                  );
                })}
              </select>
            )}
          </div>
        )}

        {/* LaTeX & Statement-Only Formalisation Guidance */}
        <div className="border border-slate-200 bg-slate-50/70 rounded-lg p-4 space-y-2.5 text-xs leading-relaxed text-slate-700">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <span className="font-semibold text-slate-900">
              How to Format LaTeX Problems for Gemini Statement Formalisation
            </span>
            <span className="font-mono text-slate-500">
              Pinned toolchain: Lean {leanVersion}
            </span>
          </div>
          <p>
            The cleanest way to feed a maths problem into Gemini is to paste the raw LaTeX source inside a fenced{' '}
            <code className="font-mono text-slate-900 bg-white border border-slate-200 rounded px-1 py-0.5">
              ```latex
            </code>{' '}
            code block, rather than copy-pasting rendered equations out of a PDF where fractions and subscripts tend to
            arrive looking as though they survived a small explosion. Before hitting send, strip out purely cosmetic
            layout commands (
            <code className="font-mono text-slate-900">\vspace</code>,{' '}
            <code className="font-mono text-slate-900">\label</code>,{' '}
            <code className="font-mono text-slate-900">\ref</code>), and if the paper relies on custom author macros
            like <code className="font-mono text-slate-900">\R</code> or{' '}
            <code className="font-mono text-slate-900">\eps</code>, paste those{' '}
            <code className="font-mono text-slate-900">\newcommand</code> lines at the top of the block so Gemini does
            not have to guess what they mean.
          </p>
          <p>
            Once the LaTeX is neatly fenced, resist the temptation to ask Gemini for a complete Lean 4 proof in one
            breath. Research on natural-language-to-Lean pipelines consistently shows that separating statement
            formalisation from proof synthesis is the single best way to keep models honest. Ask Gemini to output only a
            single{' '}
            <code className="font-mono text-slate-900 bg-white border border-slate-200 rounded px-1 py-0.5">
              ```lean
            </code>{' '}
            block with <code className="font-mono text-slate-900">import Mathlib</code>, explicit type annotations on
            every bound variable, and <code className="font-mono text-slate-900">:= by sorry</code> at the end, while
            pinning your Lean 4 version and warning it away from truncated natural-number subtraction when{' '}
            <code className="font-mono text-slate-900">\mathbb&#123;Z&#125;</code> or{' '}
            <code className="font-mono text-slate-900">\mathbb&#123;R&#125;</code> is meant.
          </p>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <div className="lg:col-span-8 space-y-3">
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label htmlFor="af-informal" className="block text-xs font-medium text-slate-700">
                  Raw LaTeX Problem Statement (fenced <span className="font-mono">```latex</span> + custom{' '}
                  <span className="font-mono">\newcommand</span> macros)
                </label>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleWrapLatexTemplate}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-200 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Code2 className="w-3.5 h-3.5 text-slate-500" />
                    Wrap / Insert LaTeX Fence
                  </button>
                  <button
                    type="button"
                    onClick={handleStripCosmeticLatex}
                    disabled={!informal.trim()}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-slate-700 bg-white hover:bg-slate-50 disabled:opacity-50 border border-slate-200 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Eraser className="w-3.5 h-3.5 text-slate-500" />
                    Strip Cosmetic LaTeX
                  </button>
                </div>
              </div>
              <textarea
                id="af-informal"
                rows={8}
                value={informal}
                onChange={(e) => {
                  setInformal(e.target.value);
                  if (latexCleanNote) setLatexCleanNote(null);
                }}
                spellCheck={false}
                placeholder={LATEX_STARTER_TEMPLATE}
                className="w-full rounded-lg border border-slate-300 bg-slate-50/50 p-3.5 font-mono text-xs leading-relaxed text-slate-900 placeholder:text-slate-400 focus:bg-white focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
              />
              {latexCleanNote && (
                <p className="text-xs text-slate-500">{latexCleanNote}</p>
              )}
            </div>

            <div className="space-y-1.5">
              <label htmlFor="af-notes" className="block text-xs font-medium text-slate-700">
                Formalisation Hints, Notation Preferences, or Extra Comments (Optional)
              </label>
              <textarea
                id="af-notes"
                rows={2}
                value={extraNotes}
                onChange={(e) => setExtraNotes(e.target.value)}
                placeholder="Example: Prefer Int or Real over Nat; state solve problems as iff; spell out non-zero denominators and positivity guards."
                className="w-full rounded-lg border border-slate-300 bg-slate-50/50 p-3 text-xs leading-relaxed text-slate-900 placeholder:text-slate-400 focus:bg-white focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
              />
            </div>

            <div className="space-y-1.5 pt-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-slate-700">
                  Prompt Template Sent to Gemini (Statement-Only Directive)
                </span>
                <button
                  type="button"
                  onClick={() => handleCopy('prompt_preview', promptPreview)}
                  className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-slate-900 cursor-pointer whitespace-nowrap shrink-0"
                >
                  {copiedKey === 'prompt_preview' ? (
                    <Check className="w-3.5 h-3.5 text-emerald-600" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                  {copiedKey === 'prompt_preview' ? 'Copied Prompt' : 'Copy Prompt'}
                </button>
              </div>
              <pre className="border border-slate-200 bg-slate-950 text-slate-100 rounded-lg p-3.5 font-mono text-xs leading-relaxed overflow-x-auto max-h-56 whitespace-pre-wrap">
                {promptPreview}
              </pre>
            </div>
          </div>

          <div className="lg:col-span-4 space-y-3">
            <div className="space-y-1.5">
              <label htmlFor="af-title" className="block text-xs font-medium text-slate-700">
                Problem Title
              </label>
              <input
                id="af-title"
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Concise mathematical title"
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="af-library" className="block text-xs font-medium text-slate-700">
                Target Lean 4 Library
              </label>
              <select
                id="af-library"
                value={libraryMode}
                onChange={(e) => setLibraryMode(e.target.value as 'auto' | 'core' | 'mathlib')}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
              >
                <option value="mathlib">Mathlib (import Mathlib / minimal Mathlib modules)</option>
                <option value="auto">Auto (Core Lean when elementary, Mathlib when needed)</option>
                <option value="core">Core Lean 4 only (no Mathlib imports)</option>
              </select>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label htmlFor="af-level" className="block text-xs font-medium text-slate-700">
                  Level
                </label>
                <input
                  id="af-level"
                  type="text"
                  value={level}
                  onChange={(e) => setLevel(e.target.value)}
                  placeholder="A-level, PhD..."
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="af-field" className="block text-xs font-medium text-slate-700">
                  Field
                </label>
                <input
                  id="af-field"
                  type="text"
                  value={field}
                  onChange={(e) => setField(e.target.value)}
                  placeholder="Algebra, Analysis..."
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="af-source" className="block text-xs font-medium text-slate-700">
                Source / Citation
              </label>
              <input
                id="af-source"
                type="text"
                value={source}
                onChange={(e) => setSource(e.target.value)}
                placeholder="Textbook, paper, or exercise reference"
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
              />
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4 pt-2 border-t border-slate-100">
          <div className="text-xs text-slate-500">
            Zero-trust policy: Gemini formalises the statement only (ending with{' '}
            <span className="font-mono">:= by sorry</span>) and every statement starts unreviewed until a human verifies semantic fidelity.
          </div>
          <button
            type="button"
            disabled={translating || !informal.trim()}
            onClick={handleTranslate}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:bg-slate-300 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Languages className="w-4 h-4" />
            {translating ? 'Translating to Lean 4...' : 'Translate to Lean 4'}
          </button>
        </div>

        {errorMsg && (
          <div className="border border-red-200 bg-red-50/60 rounded-lg p-4 flex items-start gap-2.5 text-sm text-red-800">
            <XCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
            <div>{errorMsg}</div>
          </div>
        )}
      </section>

      {/* Output & Review Workbench */}
      {translating && !response ? (
        <section className="border border-slate-200 bg-white rounded-lg p-8 space-y-4 animate-pulse">
          <div className="h-5 w-64 bg-slate-200 rounded" />
          <div className="h-44 bg-slate-100 rounded-lg" />
          <div className="h-32 bg-slate-100 rounded-lg" />
        </section>
      ) : response && draft && derived ? (
        <section className="border border-slate-200 bg-white rounded-lg p-6 space-y-6">
          {/* Result Header & Tabs */}
          <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4 pb-4 border-b border-slate-200">
            <div className="space-y-1 min-w-0">
              <div className="flex flex-wrap items-baseline gap-2">
                <h3 className="text-base font-semibold text-slate-900">{draft.title || draft.problem_id}</h3>
                <span className="font-mono text-xs text-slate-500">
                  {draft.problem_id}/{draft.step_id}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 font-mono">
                <span>Model: {response.model}</span>
                <span aria-hidden="true">·</span>
                <span>Prompt {response.prompt_version}: {response.prompt_sha256.slice(0, 12)}</span>
                <span aria-hidden="true">·</span>
                <span>Statement SHA: {derived.statement_sha256.slice(0, 12)}</span>
                {response.usage && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">
                      Tokens: {response.usage.total_tokens.toLocaleString()}
                    </span>
                  </>
                )}
                <span aria-hidden="true">·</span>
                <span className={errorCount > 0 ? 'text-red-700 font-medium' : warningCount > 0 ? 'text-amber-700 font-medium' : 'text-emerald-700 font-medium'}>
                  Audit: {errorCount} error{errorCount === 1 ? '' : 's'}, {warningCount} warning{warningCount === 1 ? '' : 's'}
                </span>
              </div>
            </div>

            <div className="inline-flex items-center p-1 bg-slate-100 rounded-lg self-start shrink-0">
              {[
                { id: 'annotated' as OutputTab, label: 'Annotated Lean 4 & Clauses' },
                { id: 'audit' as OutputTab, label: 'Audit, Caveats & Checklist' },
                { id: 'artifacts' as OutputTab, label: 'Edit & Pin Files' },
              ].map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setOutputTab(tab.id)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                    outputTab === tab.id ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          {/* Tab 1: Annotated Lean 4, Back-Translation & Clause Breakdown */}
          {outputTab === 'annotated' && (
            <div className="space-y-6">
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
                {/* Heavily Commented Lean 4 File */}
                <div className="lg:col-span-7 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-xs font-medium text-slate-700">
                      Annotated Lean 4 Translation (<span className="font-mono">{draft.theorem_name}</span>)
                    </div>
                    <button
                      type="button"
                      onClick={() => handleCopy('annotated', draft.annotated_lean)}
                      className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-slate-900 cursor-pointer whitespace-nowrap"
                    >
                      {copiedKey === 'annotated' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                      {copiedKey === 'annotated' ? 'Copied' : 'Copy Lean 4'}
                    </button>
                  </div>
                  <pre className="border border-slate-200 bg-slate-950 text-slate-100 rounded-lg p-4 font-mono text-xs leading-relaxed overflow-x-auto max-h-[28rem] whitespace-pre-wrap">
                    {draft.annotated_lean}
                  </pre>
                </div>

                {/* Literal Back-Translation & Quick Metadata */}
                <div className="lg:col-span-5 space-y-4">
                  <div className="border border-slate-200 bg-slate-50/70 rounded-lg p-4 space-y-2.5">
                    <div className="text-xs font-semibold text-slate-900">
                      Literal Back-Translation of the Lean 4 Type
                    </div>
                    <p className="text-sm text-slate-700 leading-relaxed">
                      {draft.back_translation}
                    </p>
                    <div className="pt-2 border-t border-slate-200 text-xs text-slate-500">
                      Compare this literal reading against your informal claim to catch dropped conditions, swapped quantifiers, or vacuous hypotheses.
                    </div>
                  </div>

                  <div className="border border-slate-200 rounded-lg p-4 space-y-2.5">
                    <div className="text-xs font-semibold text-slate-900">Pinned Theorem Signature</div>
                    <pre className="font-mono text-xs text-slate-800 whitespace-pre-wrap leading-relaxed bg-slate-50 border border-slate-200 rounded-md p-3">
                      {`theorem ${draft.theorem_name} ${draft.signature}`}
                    </pre>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                      <span>Imports: {draft.imports.length ? draft.imports.join(', ') : 'Core Lean only'}</span>
                      <span aria-hidden="true">·</span>
                      <span>Level: {draft.level || 'Unspecified'}</span>
                      <span aria-hidden="true">·</span>
                      <span>Field: {draft.field || 'Mathematics'}</span>
                    </div>
                  </div>

                  {draft.assumptions.length > 0 && (
                    <div className="border border-slate-200 rounded-lg p-4 space-y-2">
                      <div className="text-xs font-semibold text-slate-900">
                        Named Assumptions (Passed as Hypotheses, Never Axioms)
                      </div>
                      <div className="space-y-2">
                        {draft.assumptions.map((a) => (
                          <div key={a.name} className="text-xs text-slate-600 space-y-0.5">
                            <div className="font-mono font-semibold text-slate-900">{a.name}</div>
                            <div>{a.stands_for}</div>
                            <div className="text-slate-500">Usage: {a.how_to_use}</div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* Clause-by-Clause Alignment Table */}
              <div className="space-y-2.5">
                <div className="flex items-baseline justify-between">
                  <h4 className="text-xs font-semibold text-slate-900">
                    Clause-by-Clause Translation &amp; Rationale ({draft.translation_breakdown.length})
                  </h4>
                  <span className="text-xs text-slate-500">
                    Maps every informal phrase to its Lean 4 representation
                  </span>
                </div>
                <div className="overflow-x-auto border border-slate-200 rounded-lg">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50 text-slate-500 font-medium">
                        <th className="py-2.5 pl-4 pr-3">Informal Clause</th>
                        <th className="py-2.5 px-3">Lean 4 Expression</th>
                        <th className="py-2.5 px-3">Role</th>
                        <th className="py-2.5 pl-3 pr-4">Design Comment</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200">
                      {draft.translation_breakdown.map((row, idx) => (
                        <tr key={idx} className="align-top hover:bg-slate-50/60">
                          <td className="py-3 pl-4 pr-3 text-slate-800 max-w-xs">{row.informal_clause}</td>
                          <td className="py-3 px-3 font-mono text-slate-900 whitespace-pre-wrap max-w-xs">
                            {row.lean_expression}
                          </td>
                          <td className="py-3 px-3 text-slate-500 whitespace-nowrap capitalize">{row.role}</td>
                          <td className="py-3 pl-3 pr-4 text-slate-600 leading-relaxed">{row.comment}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* Tab 2: Zero-Trust Audit, Semantic Caveats & Human Review Checklist */}
          {outputTab === 'audit' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
              <div className="lg:col-span-6 space-y-5">
                <div className="space-y-3">
                  <h4 className="text-xs font-semibold text-slate-900">
                    Deterministic Zero-Trust Static Audit
                  </h4>
                  <div className="border border-slate-200 rounded-lg divide-y divide-slate-200">
                    {derived.audit_findings.map((f, idx) => (
                      <div key={idx} className="p-3.5 flex items-start gap-2.5 text-xs">
                        {f.severity === 'pass' ? (
                          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                        ) : f.severity === 'warning' ? (
                          <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                        ) : (
                          <XCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                        )}
                        <div className="space-y-0.5 min-w-0">
                          <div className="font-mono font-medium text-slate-800">
                            {f.severity.toUpperCase()} · {f.code}
                          </div>
                          <div className="text-slate-600 leading-relaxed">{f.message}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="space-y-3">
                  <h4 className="text-xs font-semibold text-slate-900">
                    Lean 4 Semantic Caveats &amp; Pitfalls ({draft.semantic_caveats.length})
                  </h4>
                  {draft.semantic_caveats.length === 0 ? (
                    <div className="text-xs text-slate-500 border border-slate-200 rounded-lg p-4">
                      No additional semantic caveats noted.
                    </div>
                  ) : (
                    <div className="border border-slate-200 rounded-lg divide-y divide-slate-200">
                      {draft.semantic_caveats.map((c, idx) => (
                        <div key={idx} className="p-3.5 space-y-1 text-xs">
                          <div className="flex items-center gap-2 font-medium text-slate-900">
                            {c.severity === 'warning' ? (
                              <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                            ) : (
                              <FileCode2 className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                            )}
                            <span>{c.title}</span>
                          </div>
                          <p className="text-slate-600 leading-relaxed pl-5.5">{c.detail}</p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              <div className="lg:col-span-6 space-y-5">
                <div className="space-y-3">
                  <div className="flex items-baseline justify-between">
                    <h4 className="text-xs font-semibold text-slate-900">Human Mathematician Review Checklist</h4>
                    <span className="text-xs text-slate-500 tabular-nums">
                      {completedChecks} of {draft.review_checklist.length} verified
                    </span>
                  </div>
                  <div className="border border-slate-200 rounded-lg divide-y divide-slate-200">
                    {draft.review_checklist.map((item, idx) => (
                      <label
                        key={idx}
                        className="flex items-start gap-3 p-3.5 text-xs text-slate-700 hover:bg-slate-50/70 cursor-pointer"
                      >
                        <input
                          type="checkbox"
                          checked={Boolean(checkedItems[idx])}
                          onChange={(e) =>
                            setCheckedItems((prev) => ({ ...prev, [idx]: e.target.checked }))
                          }
                          className="mt-0.5 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                        />
                        <span className="leading-relaxed">{item}</span>
                      </label>
                    ))}
                  </div>
                </div>

                {draft.conventions.length > 0 && (
                  <div className="space-y-2">
                    <h4 className="text-xs font-semibold text-slate-900">Context Pack Conventions</h4>
                    <ul className="border border-slate-200 rounded-lg p-4 space-y-1.5 text-xs text-slate-700 list-disc pl-8">
                      {draft.conventions.map((c, idx) => (
                        <li key={idx} className="leading-relaxed">{c}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {draft.not_in_mathlib.length > 0 && (
                  <div className="space-y-2">
                    <h4 className="text-xs font-semibold text-slate-900">Not in Mathlib</h4>
                    <ul className="border border-slate-200 rounded-lg p-4 space-y-1.5 text-xs text-slate-700 list-disc pl-8">
                      {draft.not_in_mathlib.map((n, idx) => (
                        <li key={idx} className="leading-relaxed">{n}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Tab 3: Edit & Pin problem.toml / context.yaml */}
          {outputTab === 'artifacts' && (
            <div className="space-y-6">
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="space-y-1.5">
                  <label htmlFor="edit-pid" className="block text-xs font-medium text-slate-700">
                    Problem Slug (<span className="font-mono">problems/&lt;id&gt;</span>)
                  </label>
                  <input
                    id="edit-pid"
                    type="text"
                    disabled={sourceMode === 'existing'}
                    value={draft.problem_id}
                    onChange={(e) => updateDraftField('problem_id', e.target.value)}
                    className="w-full rounded-lg border border-slate-300 bg-white disabled:bg-slate-100 px-3 py-2 font-mono text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                  />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="edit-sid" className="block text-xs font-medium text-slate-700">
                    Step ID
                  </label>
                  <input
                    id="edit-sid"
                    type="text"
                    disabled={sourceMode === 'existing'}
                    value={draft.step_id}
                    onChange={(e) => updateDraftField('step_id', e.target.value)}
                    className="w-full rounded-lg border border-slate-300 bg-white disabled:bg-slate-100 px-3 py-2 font-mono text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                  />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="edit-thm" className="block text-xs font-medium text-slate-700">
                    Theorem Name
                  </label>
                  <input
                    id="edit-thm"
                    type="text"
                    value={draft.theorem_name}
                    onChange={(e) => updateDraftField('theorem_name', e.target.value)}
                    className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                  />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="edit-reviewer" className="block text-xs font-medium text-slate-700">
                    Reviewed By (Leave blank if unreviewed)
                  </label>
                  <input
                    id="edit-reviewer"
                    type="text"
                    value={draft.reviewed_by}
                    onChange={(e) => updateDraftField('reviewed_by', e.target.value)}
                    placeholder="Jane Doe <jane@org.edu>, 2026-12-05"
                    className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label htmlFor="edit-imports" className="block text-xs font-medium text-slate-700">
                    Imports (comma-separated, empty for Core Lean only)
                  </label>
                  <input
                    id="edit-imports"
                    type="text"
                    value={importsText}
                    onChange={(e) => handleImportsChange(e.target.value)}
                    placeholder="Mathlib.Data.Real.Irrational, Mathlib.Tactic"
                    className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                  />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="edit-status" className="block text-xs font-medium text-slate-700">
                    Problem Status
                  </label>
                  <select
                    id="edit-status"
                    value={draft.status}
                    onChange={(e) => updateDraftField('status', e.target.value as 'known' | 'open' | 'control')}
                    className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                  >
                    <option value="known">known (known theorem / textbook exercise)</option>
                    <option value="open">open (open conjecture / preprint claim)</option>
                    <option value="control">control (calibration control statement)</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label htmlFor="edit-sig" className="block text-xs font-medium text-slate-700">
                    Pinned Lean 4 Signature (binders &amp; return type only)
                  </label>
                  <textarea
                    id="edit-sig"
                    rows={4}
                    value={draft.signature}
                    onChange={(e) => updateDraftField('signature', e.target.value)}
                    spellCheck={false}
                    className="w-full rounded-lg border border-slate-300 bg-slate-50/50 p-3 font-mono text-xs text-slate-900 focus:bg-white focus:border-blue-600 focus:outline-none"
                  />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="edit-preamble" className="block text-xs font-medium text-slate-700">
                    Trusted Preamble Definitions (axiom-free)
                  </label>
                  <textarea
                    id="edit-preamble"
                    rows={4}
                    value={draft.preamble}
                    onChange={(e) => updateDraftField('preamble', e.target.value)}
                    spellCheck={false}
                    className="w-full rounded-lg border border-slate-300 bg-slate-50/50 p-3 font-mono text-xs text-slate-900 focus:bg-white focus:border-blue-600 focus:outline-none"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-4 pt-2 border-t border-slate-100">
                <div className="flex items-center gap-4">
                  <button
                    type="button"
                    disabled={auditing}
                    onClick={() => handleReaudit()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${auditing ? 'animate-spin' : ''}`} />
                    Re-run Static Audit &amp; Refresh Files
                  </button>
                  {sourceMode === 'new' && (
                    <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={includeContext}
                        onChange={(e) => setIncludeContext(e.target.checked)}
                        className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                      />
                      Also write <span className="font-mono">context.yaml</span>
                    </label>
                  )}
                </div>

                <button
                  type="button"
                  disabled={saving || errorCount > 0}
                  onClick={handleSaveToRepo}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:bg-slate-300 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Save className="w-4 h-4" />
                  {saving
                    ? 'Pinning...'
                    : sourceMode === 'existing'
                      ? `Pin to ${draft.problem_id}/${draft.step_id}`
                      : `Pin problems/${draft.problem_id}/`}
                </button>
              </div>

              {saveFeedback && (
                <div
                  className={`rounded-lg border p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 text-sm ${
                    saveFeedback.ok
                      ? 'border-emerald-200 bg-emerald-50/60 text-emerald-900'
                      : 'border-red-200 bg-red-50/60 text-red-800'
                  }`}
                >
                  <div className="flex items-start gap-2">
                    {saveFeedback.ok ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                    ) : (
                      <XCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                    )}
                    <span>{saveFeedback.message}</span>
                  </div>
                  {saveFeedback.ok && saveFeedback.problemId && saveFeedback.stepId && (
                    <button
                      type="button"
                      onClick={() =>
                        onOpenInGate(
                          saveFeedback.problemId!,
                          saveFeedback.stepId!,
                          `theorem ${draft.theorem_name} ${draft.signature} := by\n  sorry\n`,
                        )
                      }
                      className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      Open in Verification Gate
                      <ArrowUpRight className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              )}

              {/* Live Generated Artifacts */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 pt-2">
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-slate-700 font-mono">
                      problems/{draft.problem_id}/problem.toml
                    </span>
                    <button
                      type="button"
                      onClick={() => handleCopy('toml', derived.problem_toml)}
                      className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-slate-900 cursor-pointer"
                    >
                      {copiedKey === 'toml' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                      {copiedKey === 'toml' ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                  <pre className="border border-slate-200 bg-slate-50 rounded-lg p-3.5 font-mono text-xs text-slate-800 overflow-x-auto max-h-72 whitespace-pre-wrap leading-relaxed">
                    {derived.problem_toml}
                  </pre>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-slate-700 font-mono">
                      problems/{draft.problem_id}/context.yaml
                    </span>
                    <button
                      type="button"
                      onClick={() => handleCopy('yaml', derived.context_yaml)}
                      className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-slate-900 cursor-pointer"
                    >
                      {copiedKey === 'yaml' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                      {copiedKey === 'yaml' ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                  <pre className="border border-slate-200 bg-slate-50 rounded-lg p-3.5 font-mono text-xs text-slate-800 overflow-x-auto max-h-72 whitespace-pre-wrap leading-relaxed">
                    {derived.context_yaml}
                  </pre>
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="text-xs font-medium text-slate-700 font-mono">
                  Exact Gate Input Preview (ZtPreamble.lean + ZtStatement.lean)
                </div>
                <pre className="border border-slate-200 bg-slate-50 rounded-lg p-3.5 font-mono text-xs text-slate-800 overflow-x-auto whitespace-pre-wrap leading-relaxed">
                  {`-- ZtPreamble.lean\n${derived.zt_preamble_lean || '-- (empty preamble: Core Lean only)\n'}\n-- ZtStatement.lean\n${derived.zt_statement_lean}`}
                </pre>
              </div>
            </div>
          )}

          {/* Footer Quick Navigation between Tabs */}
          <div className="pt-4 border-t border-slate-100 flex flex-wrap items-center justify-between gap-3">
            <div className="text-xs text-slate-500">
              {outputTab === 'annotated' && 'Next: review the static audit findings, Lean 4 caveats, and human verification checklist.'}
              {outputTab === 'audit' && 'Next: refine the theorem signature or reviewer attribution and pin the files into problems/.'}
              {outputTab === 'artifacts' && 'Once pinned, open the claim in Verification & Gate or run ztproof check locally.'}
            </div>
            {outputTab === 'annotated' && (
              <button
                type="button"
                onClick={() => setOutputTab('audit')}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-600 hover:text-blue-700 cursor-pointer whitespace-nowrap"
              >
                Review Audit &amp; Caveats
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            )}
            {outputTab === 'audit' && (
              <button
                type="button"
                onClick={() => setOutputTab('artifacts')}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-600 hover:text-blue-700 cursor-pointer whitespace-nowrap"
              >
                Edit &amp; Pin Files
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </section>
      ) : (
        <section className="border border-dashed border-slate-200 bg-white rounded-lg p-8 text-center space-y-2">
          <div className="text-sm font-medium text-slate-800">
            Ready to autoformalise a mathematical problem into Lean 4
          </div>
          <p className="text-xs text-slate-500 max-w-xl mx-auto leading-relaxed">
            Enter an informal theorem above, choose a preset, or pick an unformalised step from the repository. The screen produces an annotated Lean 4 file, a clause-by-clause mapping, a literal back-translation, semantic caveats, a human review checklist, and ready-to-pin{' '}
            <span className="font-mono">problem.toml</span> and <span className="font-mono">context.yaml</span> files.
          </p>
        </section>
      )}
    </div>
  );
}
