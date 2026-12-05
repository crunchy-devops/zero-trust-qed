import { useState } from 'react';
import {
  Play,
  Download,
  RefreshCw,
  Trash2,
  Terminal,
  Square,
  Save,
  CheckCircle2,
  AlertCircle,
  FileCode2,
} from 'lucide-react';
import type { JobRecord, LakeConfigResponse, OverviewResponse } from '../types';

interface Props {
  overview: OverviewResponse | null;
  lakeConfig: LakeConfigResponse | null;
  jobs: JobRecord[];
  activeJobId: string | null;
  onSelectJob: (id: string) => void;
  onRunJob: (action: string, opts?: { target?: string; only?: string }) => Promise<void>;
  onCancelJob: (id: string) => Promise<void>;
  onSaveConfig: (lakefileToml: string, leanToolchain: string) => Promise<{ ok: boolean; message: string }>;
}

function formatStatusLabel(status: JobRecord['status']): { text: string; cls: string } {
  switch (status) {
    case 'running':
      return { text: 'Running', cls: 'text-blue-700' };
    case 'succeeded':
      return { text: 'Succeeded', cls: 'text-emerald-700' };
    case 'cancelled':
      return { text: 'Cancelled', cls: 'text-amber-700' };
    case 'failed':
      return { text: 'Failed', cls: 'text-red-700' };
  }
}

export function LakeBuildView({
  overview,
  lakeConfig,
  jobs,
  activeJobId,
  onSelectJob,
  onRunJob,
  onCancelJob,
  onSaveConfig,
}: Props) {
  const [target, setTarget] = useState('');
  const [lakefileDraft, setLakefileDraft] = useState<string | null>(null);
  const [toolchainDraft, setToolchainDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState<{ ok: boolean; message: string } | null>(null);
  const [pkgFilter, setPkgFilter] = useState('');

  const effectiveLakefile = lakefileDraft ?? lakeConfig?.lakefile_toml ?? '';
  const effectiveToolchain = toolchainDraft ?? lakeConfig?.lean_toolchain ?? '';
  const activeJob = jobs.find((j) => j.id === activeJobId) ?? jobs[0] ?? null;

  const isDirty =
    (lakefileDraft !== null && lakefileDraft !== (lakeConfig?.lakefile_toml ?? '')) ||
    (toolchainDraft !== null && toolchainDraft !== (lakeConfig?.lean_toolchain ?? ''));

  const handleSave = async () => {
    setSaving(true);
    setSaveFeedback(null);
    const res = await onSaveConfig(effectiveLakefile, effectiveToolchain);
    setSaveFeedback(res);
    if (res.ok) {
      setLakefileDraft(null);
      setToolchainDraft(null);
    }
    setSaving(false);
  };

  const packages = lakeConfig?.manifest?.packages ?? [];
  const filteredPackages = packages.filter((pkg) => {
    const q = pkgFilter.trim().toLowerCase();
    if (!q) return true;
    return pkg.name.toLowerCase().includes(q) || pkg.url.toLowerCase().includes(q) || pkg.rev.toLowerCase().includes(q);
  });

  const tc = overview?.toolchain;

  return (
    <div className="space-y-8">
      {/* Summary metrics strip */}
      <section className="grid grid-cols-2 lg:grid-cols-4 border border-slate-200 bg-white rounded-lg divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
        <div className="p-5">
          <div className="text-xs font-medium text-slate-500">Pinned Lean Toolchain</div>
          <div className="mt-1.5 text-sm font-mono font-medium text-slate-900 truncate">
            {tc?.pinned_toolchain || 'Not configured'}
          </div>
          <div className="mt-1 text-xs text-slate-500">
            {tc?.lake_bin ? 'lake binary detected on PATH' : 'lake not installed in container'}
          </div>
        </div>
        <div className="p-5">
          <div className="text-xs font-medium text-slate-500">Lake Manifest Packages</div>
          <div className="mt-1.5 text-2xl font-semibold text-slate-900 tabular-nums">
            {overview?.counts.lake_packages ?? 0}
          </div>
          <div className="mt-1 text-xs text-slate-500">
            {tc?.lake_cache_present ? '.lake/packages cache present' : 'Run lake exe cache get locally'}
          </div>
        </div>
        <div className="p-5">
          <div className="text-xs font-medium text-slate-500">Pinned Claims</div>
          <div className="mt-1.5 text-2xl font-semibold text-slate-900 tabular-nums">
            {overview?.counts.formalised_steps ?? 0}
            <span className="text-sm font-normal text-slate-400"> / {overview?.counts.steps ?? 0}</span>
          </div>
          <div className="mt-1 text-xs text-slate-500">
            Across {overview?.counts.problems ?? 0} problems · {overview?.counts.batches ?? 0} batches
          </div>
        </div>
        <div className="p-5">
          <div className="text-xs font-medium text-slate-500">Python Runtime</div>
          <div className="mt-1.5 text-2xl font-semibold text-slate-900 tabular-nums">
            {tc?.python_version || '—'}
          </div>
          <div className="mt-1 text-xs text-slate-500">ztproof {tc?.ztproof_version || '0.7.1'} · Flask ready</div>
        </div>
      </section>

      {/* Command runner */}
      <section className="border border-slate-200 bg-white rounded-lg p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Lake &amp; Toolchain Actions</h2>
            <p className="text-sm text-slate-600 mt-0.5">
              Execute allowlisted Lake build, Mathlib cache, and Python configuration checks in a stripped environment.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center border border-slate-300 rounded-lg bg-white focus-within:border-blue-600 focus-within:ring-2 focus-within:ring-blue-600/15">
            <span className="pl-3 pr-1.5 text-xs font-mono text-slate-400 select-none">lake build</span>
            <input
              type="text"
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              placeholder="optional target (e.g. Mathlib)"
              className="py-2 pr-3 text-sm font-mono text-slate-900 placeholder:text-slate-400 focus:outline-none w-56"
            />
          </div>
          <button
            type="button"
            onClick={() => onRunJob('lake_build', { target })}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Play className="w-3.5 h-3.5" />
            Run Build
          </button>
          <button
            type="button"
            onClick={() => onRunJob('lake_cache_get')}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            Fetch Mathlib Cache
          </button>
          <button
            type="button"
            onClick={() => onRunJob('lake_update')}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Lake Update
          </button>
          <button
            type="button"
            onClick={() => onRunJob('lake_clean')}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5" />
            Lake Clean
          </button>
          <button
            type="button"
            onClick={() => onRunJob('lake_env')}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Terminal className="w-3.5 h-3.5" />
            Print LEAN_PATH
          </button>
          <button
            type="button"
            onClick={() => onRunJob('python_validate_toml')}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <FileCode2 className="w-3.5 h-3.5" />
            Validate TOML via Python
          </button>
        </div>

        {/* Live output console + recent job list */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 pt-2 border-t border-slate-200">
          <div className="lg:col-span-4 space-y-2">
            <div className="flex items-center justify-between text-xs font-medium text-slate-500">
              <span>Command History</span>
              <span className="tabular-nums">{jobs.length} runs</span>
            </div>
            {jobs.length === 0 ? (
              <div className="py-8 px-4 text-center text-sm text-slate-500 border border-dashed border-slate-200 rounded-lg">
                No commands executed yet. Trigger a Lake build or Python TOML validation above.
              </div>
            ) : (
              <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg max-h-80 overflow-y-auto">
                {jobs.map((job) => {
                  const st = formatStatusLabel(job.status);
                  const selected = activeJob?.id === job.id;
                  return (
                    <button
                      key={job.id}
                      type="button"
                      onClick={() => onSelectJob(job.id)}
                      className={`w-full text-left px-3.5 py-2.5 transition-colors cursor-pointer ${
                        selected ? 'bg-slate-100' : 'bg-white hover:bg-slate-50'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-mono font-medium text-slate-900 truncate">{job.label}</span>
                        <span className={`text-xs font-medium shrink-0 ${st.cls}`}>{st.text}</span>
                      </div>
                      <div className="mt-1 flex items-center gap-2 text-xs text-slate-500 tabular-nums">
                        <span>{job.duration_seconds.toFixed(2)}s</span>
                        <span aria-hidden="true">·</span>
                        <span>exit {job.exit_code ?? '—'}</span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono">{job.id}</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="lg:col-span-8 flex flex-col">
            <div className="flex items-center justify-between gap-4 mb-2">
              <div className="text-xs text-slate-600 flex items-center gap-2 min-w-0">
                <span className="font-medium text-slate-900 shrink-0">Process Output</span>
                {activeJob && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono truncate">{activeJob.command}</span>
                    <span aria-hidden="true">·</span>
                    <span className={`font-medium shrink-0 ${formatStatusLabel(activeJob.status).cls}`}>
                      {formatStatusLabel(activeJob.status).text}
                    </span>
                  </>
                )}
              </div>
              {activeJob?.status === 'running' && (
                <button
                  type="button"
                  onClick={() => onCancelJob(activeJob.id)}
                  className="inline-flex items-center gap-1.5 px-3 py-1 text-xs font-medium text-red-700 bg-white hover:bg-red-50 border border-red-200 rounded-md whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Square className="w-3 h-3" />
                  Cancel Process
                </button>
              )}
            </div>
            <pre className="flex-1 min-h-64 max-h-80 overflow-auto bg-slate-950 text-slate-100 rounded-lg p-4 text-xs leading-relaxed font-mono whitespace-pre-wrap">
              {activeJob
                ? activeJob.output || (activeJob.status === 'running' ? 'Running command...' : '(no output)')
                : 'Select an action above to inspect live stdout/stderr output from Lake, Lean, or Python.'}
            </pre>
          </div>
        </div>
      </section>

      {/* Lakefile & Toolchain Editor */}
      <section className="border border-slate-200 bg-white rounded-lg p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Workspace Configuration</h2>
            <p className="text-sm text-slate-600 mt-0.5">
              Edit <code className="font-mono text-xs text-slate-800">lakefile.toml</code> and{' '}
              <code className="font-mono text-xs text-slate-800">lean-toolchain</code> directly. TOML syntax is
              validated before writing to disk.
            </p>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            {saveFeedback && (
              <span
                className={`inline-flex items-center gap-1.5 text-xs font-medium ${
                  saveFeedback.ok ? 'text-emerald-700' : 'text-red-700'
                }`}
              >
                {saveFeedback.ok ? <CheckCircle2 className="w-3.5 h-3.5" /> : <AlertCircle className="w-3.5 h-3.5" />}
                {saveFeedback.message}
              </span>
            )}
            <button
              type="button"
              disabled={!isDirty || saving}
              onClick={handleSave}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:bg-slate-300 disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Save className="w-3.5 h-3.5" />
              {saving ? 'Saving...' : 'Save Configuration'}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-8 space-y-1.5">
            <label htmlFor="lakefile-editor" className="block text-xs font-medium text-slate-700 font-mono">
              lakefile.toml
            </label>
            <textarea
              id="lakefile-editor"
              rows={11}
              value={effectiveLakefile}
              onChange={(e) => setLakefileDraft(e.target.value)}
              spellCheck={false}
              className="w-full rounded-lg border border-slate-300 bg-slate-50/60 p-3.5 font-mono text-xs leading-relaxed text-slate-900 focus:bg-white focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
            />
          </div>

          <div className="lg:col-span-4 space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="toolchain-editor" className="block text-xs font-medium text-slate-700 font-mono">
                lean-toolchain
              </label>
              <input
                id="toolchain-editor"
                type="text"
                value={effectiveToolchain}
                onChange={(e) => setToolchainDraft(e.target.value)}
                spellCheck={false}
                className="w-full rounded-lg border border-slate-300 bg-slate-50/60 px-3.5 py-2.5 font-mono text-xs text-slate-900 focus:bg-white focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
              />
            </div>

            <div className="pt-3 border-t border-slate-200 space-y-2 text-xs text-slate-600">
              <div className="flex justify-between">
                <span className="text-slate-500">Manifest Schema</span>
                <span className="font-mono text-slate-900 tabular-nums">
                  v{lakeConfig?.manifest?.version || '1.3.0'}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500">Package Name</span>
                <span className="font-mono text-slate-900">{lakeConfig?.manifest?.name || 'zerotrust'}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500">Packages Directory</span>
                <span className="font-mono text-slate-900">{lakeConfig?.manifest?.packagesDir || '.lake/packages'}</span>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Pinned Lake Manifest Dependencies */}
      <section className="border border-slate-200 bg-white rounded-lg overflow-hidden">
        <div className="p-6 pb-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Pinned Lake Dependencies</h2>
            <p className="text-sm text-slate-600 mt-0.5">
              Exact git revisions locked in <code className="font-mono text-xs text-slate-800">lake-manifest.json</code>.
            </p>
          </div>
          <input
            type="search"
            value={pkgFilter}
            onChange={(e) => setPkgFilter(e.target.value)}
            placeholder="Filter packages..."
            className="w-full sm:w-60 rounded-lg border border-slate-300 px-3 py-1.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
          />
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-y border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                <th className="py-2.5 pl-6 pr-4">Package</th>
                <th className="py-2.5 px-4">Dependency Type</th>
                <th className="py-2.5 px-4">Requested Rev</th>
                <th className="py-2.5 px-4">Locked Commit</th>
                <th className="py-2.5 pl-4 pr-6">Repository</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 text-sm">
              {filteredPackages.map((pkg) => (
                <tr key={pkg.name} className="hover:bg-slate-50/80 transition-colors">
                  <td className="py-3 pl-6 pr-4 font-mono font-medium text-slate-900">{pkg.name}</td>
                  <td className="py-3 px-4 text-xs text-slate-600">
                    {pkg.inherited ? 'Transitive' : 'Direct require'}
                  </td>
                  <td className="py-3 px-4 font-mono text-xs text-slate-700">{pkg.inputRev}</td>
                  <td className="py-3 px-4 font-mono text-xs text-slate-500 tabular-nums">{pkg.rev.slice(0, 12)}</td>
                  <td className="py-3 pl-4 pr-6 text-xs text-slate-600 font-mono truncate max-w-xs">{pkg.url}</td>
                </tr>
              ))}
              {filteredPackages.length === 0 && (
                <tr>
                  <td colSpan={5} className="py-8 text-center text-sm text-slate-500">
                    No packages match &ldquo;{pkgFilter}&rdquo;.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
