import { useState } from 'react';
import { ChevronDown, ChevronRight, ArrowUpRight } from 'lucide-react';
import type { BatchItem, ProblemItem } from '../types';

interface Props {
  problems: ProblemItem[];
  batches: BatchItem[];
  onOpenInGate: (problemId: string, stepId: string) => void;
  onAutoformalise: (problemId: string, stepId: string) => void;
}

export function ProblemsBatchesView({ problems, batches, onOpenInGate, onAutoformalise }: Props) {
  const [mode, setMode] = useState<'problems' | 'batches'>('problems');
  const [query, setQuery] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(problems[0]?.id ?? null);

  const filteredProblems = problems.filter((p) => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return (
      p.id.toLowerCase().includes(q) ||
      p.title.toLowerCase().includes(q) ||
      p.steps.some((s) => s.id.toLowerCase().includes(q) || (s.theorem || '').toLowerCase().includes(q))
    );
  });

  const problemMap = new Map(problems.map((p) => [p.id, p]));

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div className="inline-flex items-center p-1 bg-slate-200/70 rounded-lg self-start">
          <button
            type="button"
            onClick={() => setMode('problems')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
              mode === 'problems' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Pinned Problems ({problems.length})
          </button>
          <button
            type="button"
            onClick={() => setMode('batches')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
              mode === 'batches' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Batches ({batches.length})
          </button>
        </div>

        {mode === 'problems' && (
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search problems, steps, or theorem names..."
            className="w-full sm:w-80 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
          />
        )}
      </div>

      {mode === 'problems' ? (
        <div className="border border-slate-200 bg-white rounded-lg divide-y divide-slate-200">
          {filteredProblems.map((p) => {
            const expanded = expandedId === p.id;
            const formalCount = p.steps.filter((s) => s.formalised).length;
            return (
              <div key={p.id}>
                <button
                  type="button"
                  onClick={() => setExpandedId(expanded ? null : p.id)}
                  className="w-full text-left px-6 py-4 flex items-center justify-between gap-4 hover:bg-slate-50/80 transition-colors cursor-pointer"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2.5">
                      {expanded ? (
                        <ChevronDown className="w-4 h-4 text-slate-400 shrink-0" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" />
                      )}
                      <span className="font-mono text-sm font-semibold text-slate-900">{p.id}</span>
                      <span className="text-sm text-slate-700 truncate">{p.title}</span>
                    </div>
                    <div className="mt-1 pl-6.5 flex flex-wrap items-center gap-2 text-xs text-slate-500">
                      <span>Status: {p.status}</span>
                      <span aria-hidden="true">·</span>
                      <span>Imports: {p.imports.join(', ') || 'core only'}</span>
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums">
                        {formalCount} of {p.steps.length} claims formalised
                      </span>
                      {p.context && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>Context pack {p.context.sha256.slice(0, 10)}</span>
                        </>
                      )}
                    </div>
                  </div>
                </button>

                {expanded && (
                  <div className="px-6 pb-6 pt-2 bg-slate-50/40 border-t border-slate-100 space-y-5">
                    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 text-sm">
                      <div className="lg:col-span-8 space-y-2">
                        <div className="text-xs font-medium text-slate-500">Informal Statement</div>
                        <p className="text-slate-700 leading-relaxed whitespace-pre-line">{p.informal}</p>
                        <div className="text-xs text-slate-500 pt-1">Source: {p.source}</div>
                      </div>
                      {p.context && (
                        <div className="lg:col-span-4 space-y-2 text-xs text-slate-600 border-t lg:border-t-0 lg:border-l border-slate-200 pt-4 lg:pt-0 lg:pl-5">
                          <div className="font-medium text-slate-800">Context Pack Budget</div>
                          <div className="space-y-1 tabular-nums">
                            <div>Level: {p.context.level || 'Unset'}</div>
                            <div>Field: {p.context.field || 'Unset'}</div>
                            <div>Max attempts: {p.context.max_attempts ?? 'Run default'}</div>
                            <div>
                              Build timeout:{' '}
                              {p.context.max_seconds_per_build ? `${p.context.max_seconds_per_build}s` : 'Default'}
                            </div>
                            <div>
                              maxHeartbeats:{' '}
                              {p.context.max_heartbeats ? p.context.max_heartbeats.toLocaleString() : 'Default'}
                            </div>
                          </div>
                          {p.context.assumptions.length > 0 && (
                            <div className="pt-2 space-y-1">
                              <div className="font-medium text-slate-800">Named Assumptions</div>
                              {p.context.assumptions.map((a) => (
                                <div key={a.name} className="text-slate-600">
                                  <span className="font-mono text-slate-900">{a.name}</span> —{' '}
                                  {a.reviewed_by || 'Not reviewed'}
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>

                    <div className="overflow-x-auto border border-slate-200 bg-white rounded-lg">
                      <table className="w-full text-left border-collapse text-xs">
                        <thead>
                          <tr className="border-b border-slate-200 bg-slate-50 text-slate-500 font-medium">
                            <th className="py-2.5 pl-4 pr-3">Step</th>
                            <th className="py-2.5 px-3">Theorem &amp; Signature</th>
                            <th className="py-2.5 px-3">Review Status</th>
                            <th className="py-2.5 pl-3 pr-4 text-right">Action</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-200">
                          {p.steps.map((s) => (
                            <tr key={s.id} className="align-top">
                              <td className="py-3 pl-4 pr-3 font-mono font-medium text-slate-900 whitespace-nowrap">
                                {s.id}
                                {s.part && <span className="text-slate-400 ml-1">{s.part}</span>}
                                {s.expect === 'not_proved' && (
                                  <div className="text-amber-700 font-sans font-normal mt-0.5">Negative control</div>
                                )}
                              </td>
                              <td className="py-3 px-3">
                                {s.formalised ? (
                                  <div className="font-mono text-slate-800 break-words leading-relaxed">
                                    <span className="font-semibold">{s.theorem}</span> {s.signature}
                                  </div>
                                ) : (
                                  <span className="text-slate-500">No Lean statement pinned yet</span>
                                )}
                                <div className="text-slate-500 mt-1">{s.informal}</div>
                              </td>
                              <td className="py-3 px-3 text-slate-600 whitespace-nowrap">
                                {s.reviewed_by || 'Not reviewed'}
                              </td>
                              <td className="py-3 pl-3 pr-4 text-right whitespace-nowrap">
                                {s.formalised ? (
                                  <button
                                    type="button"
                                    onClick={() => onOpenInGate(p.id, s.id)}
                                    className="inline-flex items-center gap-1 text-blue-600 hover:text-blue-700 font-medium cursor-pointer"
                                  >
                                    Open in Gate
                                    <ArrowUpRight className="w-3.5 h-3.5" />
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() => onAutoformalise(p.id, s.id)}
                                    className="inline-flex items-center gap-1 text-slate-700 hover:text-blue-600 font-medium cursor-pointer"
                                  >
                                    Autoformalise
                                    <ArrowUpRight className="w-3.5 h-3.5" />
                                  </button>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
          {filteredProblems.length === 0 && (
            <div className="py-10 text-center text-sm text-slate-500">
              No problems matched &ldquo;{query}&rdquo;.
            </div>
          )}
        </div>
      ) : (
        <div className="border border-slate-200 bg-white rounded-lg divide-y divide-slate-200">
          {batches.map((b) => (
            <div key={b.id} className="p-6 space-y-3">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <div>
                  <span className="font-mono text-sm font-semibold text-slate-900">{b.id}</span>
                  <span className="mx-2 text-slate-300">/</span>
                  <span className="text-sm font-medium text-slate-800">{b.title}</span>
                </div>
                <div className="text-xs text-slate-500 tabular-nums">
                  {b.problems.length} problem{b.problems.length === 1 ? '' : 's'}
                  {b.calibration ? ' · Stage 0 calibration batch' : ''}
                </div>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 pt-1">
                {b.problems.map((pid) => {
                  const p = problemMap.get(pid);
                  const ready = p ? p.steps.filter((s) => s.formalised).length : 0;
                  const total = p ? p.steps.length : 0;
                  return (
                    <div key={pid} className="border border-slate-200 rounded-md px-3.5 py-2.5 bg-slate-50/60">
                      <div className="font-mono text-xs font-semibold text-slate-900">{pid}</div>
                      <div className="text-xs text-slate-600 mt-0.5 tabular-nums">
                        {ready} of {total} claims formalised · {p?.imports.join(', ') || 'core only'}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
