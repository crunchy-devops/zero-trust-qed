import { useCallback, useEffect, useState } from 'react';
import {
  Hammer,
  Languages,
  ShieldCheck,
  BookOpen,
  FileWarning,
  Server,
  Container,
  Play,
  Menu,
  X,
} from 'lucide-react';
import type {
  BatchItem,
  CanaryItem,
  FlaskSourceResponse,
  GoldenItem,
  JobRecord,
  LakeConfigResponse,
  OverviewResponse,
  ProblemItem,
  SolutionItem,
} from './types';
import { LakeBuildView } from './components/LakeBuildView';
import { AutoformaliseView } from './components/AutoformaliseView';
import { GateWorkbenchView } from './components/GateWorkbenchView';
import { ProblemsBatchesView } from './components/ProblemsBatchesView';
import { CanariesSolutionsView } from './components/CanariesSolutionsView';
import { FlaskServerView } from './components/FlaskServerView';
import { DockerObservabilityView } from './components/DockerObservabilityView';

type NavId = 'lake' | 'autoformalise' | 'gate' | 'problems' | 'canaries' | 'observability' | 'flask';

const NAV_ITEMS: Array<{ id: NavId; label: string; icon: typeof Hammer }> = [
  { id: 'lake', label: 'Lake & Build', icon: Hammer },
  { id: 'autoformalise', label: 'Autoformalise', icon: Languages },
  { id: 'gate', label: 'Verification & Gate', icon: ShieldCheck },
  { id: 'problems', label: 'Problems & Batches', icon: BookOpen },
  { id: 'canaries', label: 'Canaries & Solutions', icon: FileWarning },
  { id: 'observability', label: 'Docker & Metrics', icon: Container },
  { id: 'flask', label: 'Flask Server', icon: Server },
];

export function App() {
  const [activeNav, setActiveNav] = useState<NavId>('lake');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [lakeConfig, setLakeConfig] = useState<LakeConfigResponse | null>(null);
  const [jobs, setJobs] = useState<JobRecord[]>([]);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [problems, setProblems] = useState<ProblemItem[]>([]);
  const [batches, setBatches] = useState<BatchItem[]>([]);
  const [canaries, setCanaries] = useState<CanaryItem[]>([]);
  const [missingMoves, setMissingMoves] = useState<string[]>([]);
  const [solutions, setSolutions] = useState<SolutionItem[]>([]);
  const [golden, setGolden] = useState<GoldenItem[]>([]);
  const [flaskSource, setFlaskSource] = useState<FlaskSourceResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [gateSelection, setGateSelection] = useState<{
    problemId: string;
    stepId: string;
    code?: string;
  } | null>(null);

  const [autoformaliseTarget, setAutoformaliseTarget] = useState<{
    problemId: string;
    stepId: string;
  } | null>(null);

  const refreshJobs = useCallback(async () => {
    try {
      const res = await fetch('/api/jobs');
      if (!res.ok) return;
      const data = await res.json();
      setJobs(data.jobs || []);
    } catch {
      // Transient polling error ignored
    }
  }, []);

  const loadAllData = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [ov, cfg, jb, pr, bt, cn, sl, gl, fl] = await Promise.all([
        fetch('/api/overview').then((r) => r.json()),
        fetch('/api/lake/config').then((r) => r.json()),
        fetch('/api/jobs').then((r) => r.json()),
        fetch('/api/problems').then((r) => r.json()),
        fetch('/api/batches').then((r) => r.json()),
        fetch('/api/canaries').then((r) => r.json()),
        fetch('/api/solutions').then((r) => r.json()),
        fetch('/api/golden').then((r) => r.json()),
        fetch('/api/flask/source').then((r) => r.json()),
      ]);
      setOverview(ov);
      setLakeConfig(cfg);
      setJobs(jb.jobs || []);
      setProblems(pr.problems || []);
      setBatches(bt.batches || []);
      setCanaries(cn.canaries || []);
      setMissingMoves(cn.missing_moves || []);
      setSolutions(sl.solutions || []);
      setGolden(gl.golden || []);
      setFlaskSource(fl);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Failed to load workspace data.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAllData();
  }, [loadAllData]);

  const hasRunningJob = jobs.some((j) => j.status === 'running');

  useEffect(() => {
    if (!hasRunningJob) return;
    const timer = setInterval(refreshJobs, 500);
    return () => clearInterval(timer);
  }, [hasRunningJob, refreshJobs]);

  const handleRunJob = async (action: string, opts?: { target?: string; only?: string }) => {
    const res = await fetch('/api/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, target: opts?.target || '', only: opts?.only || '' }),
    });
    const data = await res.json();
    if (res.ok && data.id) {
      setActiveJobId(data.id);
      setActiveNav('lake');
      await refreshJobs();
    }
  };

  const handleCancelJob = async (id: string) => {
    await fetch(`/api/jobs/${id}/cancel`, { method: 'POST' });
    await refreshJobs();
  };

  const handleSaveConfig = async (
    lakefileToml: string,
    leanToolchain: string,
  ): Promise<{ ok: boolean; message: string }> => {
    const res = await fetch('/api/lake/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lakefile_toml: lakefileToml, lean_toolchain: leanToolchain }),
    });
    const data = await res.json();
    if (!res.ok) {
      return { ok: false, message: data.error || 'Failed to save configuration' };
    }
    const [ov, cfg] = await Promise.all([
      fetch('/api/overview').then((r) => r.json()),
      fetch('/api/lake/config').then((r) => r.json()),
    ]);
    setOverview(ov);
    setLakeConfig(cfg);
    return { ok: true, message: 'Saved to disk' };
  };

  const handleOpenInGate = (problemId: string, stepId: string, code?: string) => {
    setGateSelection({ problemId, stepId, code });
    setActiveNav('gate');
  };

  const handleOpenInAutoformalise = (problemId: string, stepId: string) => {
    setAutoformaliseTarget({ problemId, stepId });
    setActiveNav('autoformalise');
  };

  const handleProblemsRefresh = async () => {
    const [ov, pr] = await Promise.all([
      fetch('/api/overview').then((r) => r.json()),
      fetch('/api/problems').then((r) => r.json()),
    ]);
    setOverview(ov);
    setProblems(pr.problems || []);
  };

  const activeNavMeta = NAV_ITEMS.find((n) => n.id === activeNav) ?? NAV_ITEMS[0];

  return (
    <div className="min-h-screen flex bg-slate-50 text-slate-900">
      {/* Sidebar — Desktop */}
      <aside className="hidden lg:flex lg:flex-col w-64 shrink-0 border-r border-slate-200 bg-white">
        <div className="h-16 px-6 flex items-center border-b border-slate-200">
          <span className="text-base font-bold tracking-tight text-slate-900 whitespace-nowrap">
            ztproof
          </span>
        </div>

        <nav className="flex-1 px-3 py-4 space-y-1">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeNav === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveNav(item.id)}
                className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors whitespace-nowrap cursor-pointer ${
                  active
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-slate-200 text-xs text-slate-500 space-y-1">
          <div className="font-mono text-slate-700 truncate">
            {overview?.toolchain.pinned_toolchain || 'leanprover/lean4'}
          </div>
          <div>Flask module: src/ztproof/web.py</div>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-40 lg:hidden flex">
          <div className="fixed inset-0 bg-slate-900/40" onClick={() => setMobileMenuOpen(false)} />
          <aside className="relative z-50 w-64 bg-white h-full flex flex-col border-r border-slate-200">
            <div className="h-16 px-5 flex items-center justify-between border-b border-slate-200">
              <span className="text-base font-bold tracking-tight text-slate-900">ztproof</span>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                className="p-1.5 text-slate-500 hover:text-slate-900 cursor-pointer"
                aria-label="Close navigation"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <nav className="flex-1 px-3 py-4 space-y-1">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const active = activeNav === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setActiveNav(item.id);
                      setMobileMenuOpen(false);
                    }}
                    className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors whitespace-nowrap cursor-pointer ${
                      active
                        ? 'bg-slate-900 text-white'
                        : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                    }`}
                  >
                    <Icon className="w-4 h-4 shrink-0" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
          </aside>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Bar Contract: Breadcrumb on left, 1 primary action on right */}
        <header className="h-16 bg-white border-b border-slate-200 px-6 flex items-center justify-between gap-6 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden p-1.5 text-slate-600 hover:text-slate-900 cursor-pointer"
              aria-label="Open navigation"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 text-sm min-w-0">
              <span className="text-slate-500 whitespace-nowrap">Zero-Trust Proof</span>
              <span className="text-slate-300" aria-hidden="true">/</span>
              <h1 className="font-semibold text-slate-900 truncate">{activeNavMeta.label}</h1>
            </div>
          </div>

          <button
            type="button"
            onClick={() => handleRunJob('lake_build')}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Play className="w-3.5 h-3.5" />
            Run Lake Build
          </button>
        </header>

        <main className="flex-1 max-w-7xl w-full mx-auto px-6 py-8">
          {loading ? (
            <div className="space-y-6 animate-pulse">
              <div className="h-24 bg-white border border-slate-200 rounded-lg" />
              <div className="h-72 bg-white border border-slate-200 rounded-lg" />
            </div>
          ) : loadError ? (
            <div className="border border-red-200 bg-white rounded-lg p-6 space-y-3">
              <div className="text-sm font-semibold text-red-700">Failed to load repository data</div>
              <p className="text-sm text-slate-600">{loadError}</p>
              <button
                type="button"
                onClick={loadAllData}
                className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-lg cursor-pointer"
              >
                Retry
              </button>
            </div>
          ) : (
            <>
              {activeNav === 'lake' && (
                <LakeBuildView
                  overview={overview}
                  lakeConfig={lakeConfig}
                  jobs={jobs}
                  activeJobId={activeJobId}
                  onSelectJob={setActiveJobId}
                  onRunJob={handleRunJob}
                  onCancelJob={handleCancelJob}
                  onSaveConfig={handleSaveConfig}
                />
              )}

              {activeNav === 'autoformalise' && (
                <AutoformaliseView
                  problems={problems}
                  initialTarget={autoformaliseTarget}
                  leanToolchain={overview?.toolchain.pinned_toolchain}
                  onProblemSaved={handleProblemsRefresh}
                  onOpenInGate={handleOpenInGate}
                />
              )}

              {activeNav === 'gate' && (
                <GateWorkbenchView
                  problems={problems}
                  initialSelection={gateSelection}
                  onRunJob={handleRunJob}
                />
              )}

              {activeNav === 'problems' && (
                <ProblemsBatchesView
                  problems={problems}
                  batches={batches}
                  onOpenInGate={(pid, sid) => handleOpenInGate(pid, sid)}
                  onAutoformalise={(pid, sid) => handleOpenInAutoformalise(pid, sid)}
                />
              )}

              {activeNav === 'canaries' && (
                <CanariesSolutionsView
                  canaries={canaries}
                  missingMoves={missingMoves}
                  solutions={solutions}
                  golden={golden}
                  onTestInGate={(pid, sid, body) => handleOpenInGate(pid, sid, body)}
                />
              )}

              {activeNav === 'observability' && <DockerObservabilityView />}

              {activeNav === 'flask' && (
                <FlaskServerView flaskSource={flaskSource} onRunJob={handleRunJob} />
              )}
            </>
          )}
        </main>
      </div>
    </div>
  );
}
