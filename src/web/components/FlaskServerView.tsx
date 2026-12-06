import { useState } from 'react';
import { Copy, Check, Play } from 'lucide-react';
import type { FlaskSourceResponse } from '../types';

interface Props {
  flaskSource: FlaskSourceResponse | null;
  onRunJob: (action: string) => Promise<void>;
}

const ENDPOINTS = [
  { method: 'GET', path: '/', desc: 'Standalone HTML management dashboard served directly by Flask' },
  { method: 'GET', path: '/healthz', desc: 'Container health probe returning Flask and lean-worker execution mode' },
  { method: 'GET', path: '/metrics', desc: 'Prometheus OpenMetrics scrape endpoint (tokens, latency, RSS, security events)' },
  { method: 'GET', path: '/api/metrics/summary', desc: 'Aggregated JSON telemetry summary including remote lean-worker status' },
  { method: 'GET', path: '/api/traces', desc: 'Merged performance & security trace spans correlated via X-Trace-Id' },
  { method: 'GET', path: '/api/overview', desc: 'Toolchain binaries, pinned version, and repository counts' },
  { method: 'GET / POST', path: '/api/lake/config', desc: 'Read or save validated lakefile.toml and lean-toolchain' },
  { method: 'GET / POST', path: '/api/jobs', desc: 'List background runs or delegate Lake/ztproof jobs to lean-worker' },
  { method: 'GET', path: '/api/jobs/<id>', desc: 'Poll status, duration, exit code, and live stdout/stderr' },
  { method: 'POST', path: '/api/jobs/<id>/cancel', desc: 'Terminate running process group with SIGKILL' },
  { method: 'GET', path: '/api/problems', desc: 'List all pinned problems, steps, context packs, and assumptions' },
  { method: 'GET', path: '/api/batches', desc: 'List configured problem batches and Stage 0 thresholds' },
  { method: 'GET', path: '/api/canaries', desc: 'List cheat canaries and verify coverage of required moves' },
  { method: 'GET', path: '/api/solutions', desc: 'List hand-written reference solutions and review metadata' },
  { method: 'POST', path: '/api/prompt', desc: 'Build fingerprinted v2 system + user prompt for any step' },
  { method: 'POST', path: '/api/gate/check', desc: 'Run the 5-stage Lean 4 gate (delegated to lean-worker in Docker)' },
];

export function FlaskServerView({ flaskSource, onRunJob }: Props) {
  const [selectedFile, setSelectedFile] = useState<'web_py' | 'flask_app_py' | 'pyproject_toml' | 'gate_lean'>('web_py');
  const [copied, setCopied] = useState(false);

  const fileContent =
    selectedFile === 'web_py'
      ? flaskSource?.web_py ?? ''
      : selectedFile === 'flask_app_py'
        ? flaskSource?.flask_app_py ?? ''
        : selectedFile === 'pyproject_toml'
          ? flaskSource?.pyproject_toml ?? ''
          : flaskSource?.gate_lean ?? '';

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(fileContent);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard unavailable in iframe fallback
    }
  };

  return (
    <div className="space-y-8">
      {/* Launch Instructions */}
      <section className="border border-slate-200 bg-white rounded-lg p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Python Flask Interface</h2>
            <p className="text-sm text-slate-600 mt-0.5">
              Implemented in <code className="font-mono text-xs text-slate-800">src/ztproof/web.py</code> and wired via{' '}
              <code className="font-mono text-xs text-slate-800">flask_app.py</code> and the{' '}
              <code className="font-mono text-xs text-slate-800">ztproof-web</code> CLI script.
            </p>
          </div>
          <button
            type="button"
            onClick={() => onRunJob('flask_syntax_check')}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Play className="w-3.5 h-3.5" />
            Verify Python Syntax
          </button>
        </div>

        <pre className="bg-slate-950 text-slate-100 rounded-lg p-4 text-xs font-mono leading-relaxed overflow-x-auto">
{`# Install ztproof with the optional Flask dependency
pip install -e '.[dev,web]'

# Option 1: Launch via root entrypoint
python3 flask_app.py

# Option 2: Launch via console script or Flask CLI
ztproof-web --host 0.0.0.0 --port 5000
flask --app ztproof.web run --host 0.0.0.0 --port 5000`}
        </pre>
      </section>

      {/* Endpoint Reference */}
      <section className="border border-slate-200 bg-white rounded-lg overflow-hidden">
        <div className="p-6 pb-4">
          <h2 className="text-base font-semibold text-slate-900">Flask REST API Routes</h2>
          <p className="text-sm text-slate-600 mt-0.5">
            Both the Python Flask server and this live Node.js workspace mirror the exact same API contract.
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-y border-slate-200 bg-slate-50 text-slate-500 font-medium">
                <th className="py-2.5 pl-6 pr-4">Method</th>
                <th className="py-2.5 px-4">Endpoint</th>
                <th className="py-2.5 pl-4 pr-6">Responsibility</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {ENDPOINTS.map((ep) => (
                <tr key={ep.path} className="hover:bg-slate-50/80">
                  <td className="py-2.5 pl-6 pr-4 font-mono font-medium text-slate-700 whitespace-nowrap">{ep.method}</td>
                  <td className="py-2.5 px-4 font-mono text-slate-900 whitespace-nowrap">{ep.path}</td>
                  <td className="py-2.5 pl-4 pr-6 text-slate-600">{ep.desc}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Source Inspector */}
      <section className="border border-slate-200 bg-white rounded-lg overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
          <div className="inline-flex items-center p-1 bg-slate-100 rounded-lg">
            {[
              { id: 'web_py', label: 'src/ztproof/web.py' },
              { id: 'flask_app_py', label: 'flask_app.py' },
              { id: 'pyproject_toml', label: 'pyproject.toml' },
              { id: 'gate_lean', label: 'lean/Gate.lean' },
            ].map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setSelectedFile(item.id as typeof selectedFile)}
                className={`px-3 py-1.5 text-xs font-mono rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                  selectedFile === item.id ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 rounded-md whitespace-nowrap cursor-pointer"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
            {copied ? 'Copied' : 'Copy File'}
          </button>
        </div>

        <pre className="bg-slate-950 text-slate-100 p-5 text-xs font-mono leading-relaxed overflow-auto max-h-[540px]">
          {fileContent || 'Loading source...'}
        </pre>
      </section>
    </div>
  );
}
