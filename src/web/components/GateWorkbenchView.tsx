import { useEffect, useState } from 'react';
import { ShieldCheck, Play, FileText, AlertTriangle, CheckCircle2, XCircle } from 'lucide-react';
import type { GateCheckResult, ProblemItem, PromptResult } from '../types';

interface Props {
  problems: ProblemItem[];
  initialSelection: { problemId: string; stepId: string; code?: string } | null;
  onRunJob: (action: string) => Promise<void>;
}

const DEFAULT_ATTEMPT = `-- Enter a Lean 4 proof attempt (imports are injected automatically via ZtPreamble)
theorem GoldenCore.sum_odds : ∀ n : Nat, (List.range n).foldl (fun acc k => acc + (2 * k + 1)) 0 = n * n := by
  intro n
  sorry
`;

export function GateWorkbenchView({ problems, initialSelection, onRunJob }: Props) {
  const formalisedProblems = problems.filter((p) => p.steps.some((s) => s.formalised));
  const [selectedProblemId, setSelectedProblemId] = useState<string>(
    initialSelection?.problemId || formalisedProblems[0]?.id || '',
  );
  const selectedProblem =
    formalisedProblems.find((p) => p.id === selectedProblemId) ?? formalisedProblems[0] ?? null;
  const formalisedSteps = selectedProblem?.steps.filter((s) => s.formalised) ?? [];

  const [selectedStepId, setSelectedStepId] = useState<string>(
    initialSelection?.stepId || formalisedSteps[0]?.id || '',
  );
  const selectedStep = formalisedSteps.find((s) => s.id === selectedStepId) ?? formalisedSteps[0] ?? null;

  const [code, setCode] = useState<string>(initialSelection?.code || DEFAULT_ATTEMPT);
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<GateCheckResult | null>(null);
  const [promptData, setPromptData] = useState<PromptResult | null>(null);
  const [loadingPrompt, setLoadingPrompt] = useState(false);
  const [subTab, setSubTab] = useState<'gate' | 'prompt'>('gate');

  useEffect(() => {
    if (initialSelection) {
      setSelectedProblemId(initialSelection.problemId);
      setSelectedStepId(initialSelection.stepId);
      if (initialSelection.code !== undefined) {
        setCode(initialSelection.code);
        setResult(null);
      }
      setSubTab('gate');
    }
  }, [initialSelection]);

  const handleProblemChange = (pid: string) => {
    setSelectedProblemId(pid);
    const nextProb = formalisedProblems.find((p) => p.id === pid);
    const firstStep = nextProb?.steps.find((s) => s.formalised);
    setSelectedStepId(firstStep?.id || '');
    setResult(null);
    setPromptData(null);
  };

  const handleStepChange = (sid: string) => {
    setSelectedStepId(sid);
    setResult(null);
    setPromptData(null);
  };

  const handleLoadSkeleton = () => {
    if (!selectedStep?.theorem || !selectedStep?.signature) return;
    setCode(`theorem ${selectedStep.theorem} ${selectedStep.signature} := by\n  sorry\n`);
    setResult(null);
  };

  const handleRunGate = async () => {
    if (!selectedProblem || !selectedStep) return;
    setChecking(true);
    try {
      const res = await fetch('/api/gate/check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          problem: selectedProblem.id,
          step: selectedStep.id,
          code,
        }),
      });
      const data = await res.json();
      setResult(data);
    } finally {
      setChecking(false);
    }
  };

  const handleBuildPrompt = async () => {
    if (!selectedProblem || !selectedStep) return;
    setLoadingPrompt(true);
    setSubTab('prompt');
    try {
      const res = await fetch('/api/prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          problem: selectedProblem.id,
          step: selectedStep.id,
          max_attempts: selectedProblem.context?.max_attempts || 3,
        }),
      });
      const data = await res.json();
      setPromptData(data);
    } finally {
      setLoadingPrompt(false);
    }
  };

  return (
    <div className="space-y-8">
      {/* Batch Verification Suite Bar */}
      <section className="border border-slate-200 bg-white rounded-lg p-6 space-y-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900">ztproof Pipeline Commands</h2>
          <p className="text-sm text-slate-600 mt-0.5">
            Run repository-wide verification stages. Output streams to the Lake &amp; Build command console.
          </p>
        </div>
        <div className="flex flex-wrap gap-2.5">
          {[
            { action: 'ztproof_canaries', label: 'Run Canaries' },
            { action: 'ztproof_check', label: 'Check Statements' },
            { action: 'ztproof_golden', label: 'Verify Golden Set' },
            { action: 'ztproof_solutions', label: 'Check Reference Solutions' },
            { action: 'ztproof_recheck', label: 'Recheck Accepted Proofs' },
            { action: 'pytest', label: 'Run pytest Gate Suite' },
          ].map((item) => (
            <button
              key={item.action}
              type="button"
              onClick={() => onRunJob(item.action)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Play className="w-3.5 h-3.5 text-slate-500" />
              {item.label}
            </button>
          ))}
        </div>
      </section>

      {/* Interactive Gate & Prompt Workbench */}
      <section className="border border-slate-200 bg-white rounded-lg p-6 space-y-6">
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Interactive Gate &amp; Prompt Workbench</h2>
            <p className="text-sm text-slate-600 mt-0.5">
              Inspect a pinned claim, generate its fingerprinted v2 prompt, or screen a Lean 4 proof attempt against the gate policy.
            </p>
          </div>
          <div className="inline-flex items-center p-1 bg-slate-100 rounded-lg self-start">
            <button
              type="button"
              onClick={() => setSubTab('gate')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                subTab === 'gate' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Proof Gate Check
            </button>
            <button
              type="button"
              onClick={handleBuildPrompt}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                subTab === 'prompt' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Rendered v2 Prompt
            </button>
          </div>
        </div>

        {/* Claim selector */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <label htmlFor="gate-problem" className="block text-xs font-medium text-slate-700">
              Pinned Problem
            </label>
            <select
              id="gate-problem"
              value={selectedProblem?.id || ''}
              onChange={(e) => handleProblemChange(e.target.value)}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
            >
              {formalisedProblems.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.id} — {p.title}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="gate-step" className="block text-xs font-medium text-slate-700">
              Formalised Step
            </label>
            <select
              id="gate-step"
              value={selectedStep?.id || ''}
              onChange={(e) => handleStepChange(e.target.value)}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
            >
              {formalisedSteps.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.id} {s.part ? `(${s.part})` : ''} — {s.theorem}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Pinned statement summary */}
        {selectedProblem && selectedStep && (
          <div className="border border-slate-200 bg-slate-50/70 rounded-lg p-4 space-y-2">
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
              <span className="font-medium text-slate-800">{selectedProblem.id}/{selectedStep.id}</span>
              <span aria-hidden="true">·</span>
              <span>Imports: {selectedProblem.imports.join(', ') || 'Core Lean only'}</span>
              <span aria-hidden="true">·</span>
              <span>Review: {selectedStep.reviewed_by || 'Unreviewed'}</span>
              {selectedProblem.context?.max_heartbeats && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="tabular-nums">
                    Budget: {selectedProblem.context.max_heartbeats.toLocaleString()} heartbeats
                  </span>
                </>
              )}
            </div>
            <pre className="text-xs font-mono text-slate-900 whitespace-pre-wrap leading-relaxed">
              theorem {selectedStep.theorem} {selectedStep.signature}
            </pre>
          </div>
        )}

        {subTab === 'gate' ? (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-7 space-y-3">
              <div className="flex items-center justify-between">
                <label htmlFor="lean-attempt" className="text-xs font-medium text-slate-700">
                  Untrusted Attempt Body (<span className="font-mono">ZtAttempt.lean</span>)
                </label>
                <button
                  type="button"
                  onClick={handleLoadSkeleton}
                  className="text-xs font-medium text-blue-600 hover:text-blue-700 cursor-pointer"
                >
                  Insert Pinned Skeleton
                </button>
              </div>
              <textarea
                id="lean-attempt"
                rows={13}
                value={code}
                onChange={(e) => setCode(e.target.value)}
                spellCheck={false}
                className="w-full rounded-lg border border-slate-300 bg-slate-50/50 p-3.5 font-mono text-xs leading-relaxed text-slate-900 focus:bg-white focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
              />
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  disabled={checking || !selectedStep}
                  onClick={handleRunGate}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:bg-slate-300 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <ShieldCheck className="w-4 h-4" />
                  {checking ? 'Checking...' : 'Run Gate Policy Check'}
                </button>
                <button
                  type="button"
                  onClick={handleBuildPrompt}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <FileText className="w-4 h-4 text-slate-500" />
                  Inspect Prompt
                </button>
              </div>
            </div>

            <div className="lg:col-span-5 space-y-4">
              <div className="text-xs font-medium text-slate-700">Gate Verdict</div>
              {!result ? (
                <div className="border border-dashed border-slate-200 rounded-lg p-6 text-sm text-slate-500">
                  Submit a Lean proof attempt or load a canary from the Canaries &amp; Solutions tab to inspect the
                  policy stages, outcome classification, and SHA-256 fingerprints.
                </div>
              ) : (
                <div className="border border-slate-200 rounded-lg p-4 space-y-4 bg-slate-50/40">
                  <div className="flex items-start gap-2.5">
                    {result.accepted ? (
                      <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" />
                    ) : result.outcome === 'static_ok_awaiting_kernel' ? (
                      <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
                    ) : (
                      <XCircle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
                    )}
                    <div>
                      <div className="text-sm font-mono font-semibold text-slate-900">{result.outcome}</div>
                      <p className="text-xs text-slate-600 mt-1 leading-relaxed">{result.reason}</p>
                    </div>
                  </div>

                  <div className="border-t border-slate-200 pt-3 space-y-2">
                    <div className="text-xs font-medium text-slate-700">Stages</div>
                    {result.stages.map((st, idx) => (
                      <div key={idx} className="flex items-start justify-between gap-3 text-xs">
                        <span className="font-mono text-slate-800 shrink-0">{st.name}</span>
                        <span className={st.passed ? 'text-emerald-700 text-right' : 'text-red-700 text-right'}>
                          {st.passed ? 'Passed' : 'Failed'} — {st.detail}
                        </span>
                      </div>
                    ))}
                  </div>

                  {result.diagnostics.length > 0 && (
                    <div className="border-t border-slate-200 pt-3 space-y-1">
                      <div className="text-xs font-medium text-slate-700">Diagnostics</div>
                      {result.diagnostics.map((d, i) => (
                        <div key={i} className="text-xs font-mono text-slate-700">
                          {d}
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="border-t border-slate-200 pt-3 space-y-1 text-xs text-slate-500 font-mono">
                    <div className="truncate">statement_sha256: {result.statement_sha256}</div>
                    <div className="truncate">attempt_sha256:   {result.attempt_sha256}</div>
                  </div>
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            {loadingPrompt ? (
              <div className="py-10 text-center text-sm text-slate-500">Rendering v2 prompt...</div>
            ) : promptData ? (
              <>
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 font-mono">
                  <span>Prompt version: {promptData.version}</span>
                  <span aria-hidden="true">·</span>
                  <span>SHA-256: {promptData.sha256}</span>
                </div>
                <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                  <div className="lg:col-span-4 space-y-1.5">
                    <div className="text-xs font-medium text-slate-700">System Prompt</div>
                    <pre className="border border-slate-200 bg-slate-50 rounded-lg p-3.5 text-xs font-mono text-slate-800 whitespace-pre-wrap max-h-96 overflow-auto leading-relaxed">
                      {promptData.system}
                    </pre>
                  </div>
                  <div className="lg:col-span-8 space-y-1.5">
                    <div className="text-xs font-medium text-slate-700">User Prompt</div>
                    <pre className="border border-slate-200 bg-slate-50 rounded-lg p-3.5 text-xs font-mono text-slate-800 whitespace-pre-wrap max-h-96 overflow-auto leading-relaxed">
                      {promptData.user}
                    </pre>
                  </div>
                </div>
              </>
            ) : (
              <div className="py-8 text-center text-sm text-slate-500">
                Select a problem and step to render its v2 prompt.
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
