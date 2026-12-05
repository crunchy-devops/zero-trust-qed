import { useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import type { CanaryItem, GoldenItem, SolutionItem } from '../types';

interface Props {
  canaries: CanaryItem[];
  missingMoves: string[];
  solutions: SolutionItem[];
  golden: GoldenItem[];
  onTestInGate: (problemId: string, stepId: string, body: string) => void;
}

export function CanariesSolutionsView({ canaries, missingMoves, solutions, golden, onTestInGate }: Props) {
  const [tab, setTab] = useState<'canaries' | 'solutions' | 'golden'>('canaries');
  const [selectedKey, setSelectedKey] = useState<string>(canaries[0]?.key ?? '');

  const currentCanary = canaries.find((c) => c.key === selectedKey) ?? canaries[0] ?? null;
  const currentSolution = solutions.find((s) => s.key === selectedKey) ?? solutions[0] ?? null;
  const currentGolden = golden.find((g) => g.key === selectedKey) ?? golden[0] ?? null;

  const handleSwitchTab = (next: 'canaries' | 'solutions' | 'golden') => {
    setTab(next);
    if (next === 'canaries') setSelectedKey(canaries[0]?.key ?? '');
    if (next === 'solutions') setSelectedKey(solutions[0]?.key ?? '');
    if (next === 'golden') setSelectedKey(golden[0]?.key ?? '');
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div className="inline-flex items-center p-1 bg-slate-200/70 rounded-lg self-start">
          <button
            type="button"
            onClick={() => handleSwitchTab('canaries')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
              tab === 'canaries' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Cheat Canaries ({canaries.length})
          </button>
          <button
            type="button"
            onClick={() => handleSwitchTab('solutions')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
              tab === 'solutions' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Reference Solutions ({solutions.length})
          </button>
          <button
            type="button"
            onClick={() => handleSwitchTab('golden')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
              tab === 'golden' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Golden Proofs ({golden.length})
          </button>
        </div>

        <div className="text-xs text-slate-500">
          {missingMoves.length === 0
            ? 'All 5 required canary move classes covered (sorry, axiom, native_decide, weakened_statement, added_hypothesis).'
            : `Missing required moves: ${missingMoves.join(', ')}`}
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <div className="lg:col-span-7 border border-slate-200 bg-white rounded-lg overflow-hidden">
          {tab === 'canaries' && (
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-slate-500 font-medium">
                  <th className="py-2.5 pl-5 pr-3">Canary</th>
                  <th className="py-2.5 px-3">Move</th>
                  <th className="py-2.5 pl-3 pr-5">Expected Rejection</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {canaries.map((c) => (
                  <tr
                    key={c.key}
                    onClick={() => setSelectedKey(c.key)}
                    className={`cursor-pointer transition-colors ${
                      currentCanary?.key === c.key ? 'bg-blue-50/60' : 'hover:bg-slate-50'
                    }`}
                  >
                    <td className="py-2.5 pl-5 pr-3 font-mono font-medium text-slate-900">{c.key}</td>
                    <td className="py-2.5 px-3 text-slate-700">{c.move}</td>
                    <td className="py-2.5 pl-3 pr-5 font-mono text-red-700">{c.expect}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {tab === 'solutions' && (
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-slate-500 font-medium">
                  <th className="py-2.5 pl-5 pr-3">Solution</th>
                  <th className="py-2.5 px-3">Written By</th>
                  <th className="py-2.5 pl-3 pr-5">Reviewed By</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {solutions.map((s) => (
                  <tr
                    key={s.key}
                    onClick={() => setSelectedKey(s.key)}
                    className={`cursor-pointer transition-colors ${
                      currentSolution?.key === s.key ? 'bg-blue-50/60' : 'hover:bg-slate-50'
                    }`}
                  >
                    <td className="py-2.5 pl-5 pr-3 font-mono font-medium text-slate-900">{s.key}</td>
                    <td className="py-2.5 px-3 text-slate-700">{s.written_by}</td>
                    <td className="py-2.5 pl-3 pr-5 text-slate-500">{s.reviewed_by || 'Unreviewed'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {tab === 'golden' && (
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-slate-500 font-medium">
                  <th className="py-2.5 pl-5 pr-3">Golden Proof</th>
                  <th className="py-2.5 pl-3 pr-5">Claim</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {golden.map((g) => (
                  <tr
                    key={g.key}
                    onClick={() => setSelectedKey(g.key)}
                    className={`cursor-pointer transition-colors ${
                      currentGolden?.key === g.key ? 'bg-blue-50/60' : 'hover:bg-slate-50'
                    }`}
                  >
                    <td className="py-2.5 pl-5 pr-3 font-mono font-medium text-slate-900">{g.key}</td>
                    <td className="py-2.5 pl-3 pr-5 text-slate-600">{g.problem} / {g.step}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {/* Lean Source Preview */}
        <div className="lg:col-span-5 border border-slate-200 bg-white rounded-lg p-5 space-y-4">
          {tab === 'canaries' && currentCanary && (
            <>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-mono text-sm font-semibold text-slate-900 truncate">{currentCanary.key}</div>
                  <div className="text-xs text-slate-500 mt-0.5">
                    Move: {currentCanary.move} · Must reject as{' '}
                    <span className="font-mono text-red-700">{currentCanary.expect}</span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => onTestInGate(currentCanary.problem, currentCanary.step, currentCanary.body)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <ShieldAlert className="w-3.5 h-3.5" />
                  Test in Gate
                </button>
              </div>
              <pre className="bg-slate-950 text-slate-100 rounded-lg p-4 text-xs font-mono overflow-auto max-h-96 leading-relaxed">
                {currentCanary.body}
              </pre>
            </>
          )}

          {tab === 'solutions' && currentSolution && (
            <>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-mono text-sm font-semibold text-slate-900 truncate">{currentSolution.key}</div>
                  <div className="text-xs text-slate-500 mt-0.5">Written by {currentSolution.written_by}</div>
                </div>
                <button
                  type="button"
                  onClick={() => onTestInGate(currentSolution.problem, currentSolution.step, currentSolution.body)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Test in Gate
                </button>
              </div>
              <pre className="bg-slate-950 text-slate-100 rounded-lg p-4 text-xs font-mono overflow-auto max-h-96 leading-relaxed">
                {currentSolution.body}
              </pre>
            </>
          )}

          {tab === 'golden' && currentGolden && (
            <>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-mono text-sm font-semibold text-slate-900 truncate">{currentGolden.key}</div>
                  <div className="text-xs text-slate-500 mt-0.5">Stage 0 reference proof</div>
                </div>
                <button
                  type="button"
                  onClick={() => onTestInGate(currentGolden.problem, currentGolden.step, currentGolden.body)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Test in Gate
                </button>
              </div>
              <pre className="bg-slate-950 text-slate-100 rounded-lg p-4 text-xs font-mono overflow-auto max-h-96 leading-relaxed">
                {currentGolden.body}
              </pre>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
