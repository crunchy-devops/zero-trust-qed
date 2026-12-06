import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  RefreshCw,
  Search,
  ShieldCheck,
} from 'lucide-react';
import type { ObservabilitySummary, StackConfigFile, TraceSpanRecord } from '../types';

type SubTab = 'topology' | 'traces' | 'prometheus' | 'configs';
type TraceFilter = 'all' | 'llm' | 'performance' | 'security' | 'gate' | 'lake' | 'http';

const CONTAINER_TOPOLOGY = [
  {
    service: 'lean-worker',
    image: 'docker/Dockerfile.lean-worker',
    network: 'ztproof-internal only (air-gapped, no egress)',
    ports: '5100 internal only',
    hardening: 'UID 10001 · read_only · cap_drop: ALL · pids_limit: 256 · 6 GB RAM',
    secrets: 'ZTPROOF_WORKER_TOKEN only (zero LLM API keys)',
  },
  {
    service: 'lake-cache-init',
    image: 'docker/Dockerfile.lean-worker (profile: cache)',
    network: 'ztproof-cache-egress (manual one-shot)',
    ports: 'None',
    hardening: 'UID 10001 · cap_drop: ALL · no-new-privileges · shared lake-cache volume',
    secrets: 'None (fetches Mathlib .olean cache only)',
  },
  {
    service: 'flask-web',
    image: 'docker/Dockerfile.flask',
    network: 'ztproof-edge + ztproof-internal',
    ports: '127.0.0.1:5000',
    hardening: 'UID 10002 · read_only · cap_drop: ALL · pids_limit: 128 · no Lean binaries',
    secrets: 'ZTPROOF_WORKER_TOKEN + optional ANTHROPIC/GEMINI keys',
  },
  {
    service: 'web-ui',
    image: 'docker/Dockerfile.web',
    network: 'ztproof-edge + ztproof-internal',
    ports: '127.0.0.1:3000',
    hardening: 'node user · read_only · cap_drop: ALL · pids_limit: 128 · 1 GB RAM',
    secrets: 'GEMINI_API_KEY (server-side only)',
  },
  {
    service: 'prometheus',
    image: 'prom/prometheus:v2.55.1',
    network: 'ztproof-edge + ztproof-internal',
    ports: '127.0.0.1:9090',
    hardening: 'read_only · cap_drop: ALL · 15d retention · scrapes /metrics every 10s',
    secrets: 'None',
  },
  {
    service: 'grafana',
    image: 'grafana/grafana:11.3.0',
    network: 'ztproof-edge + ztproof-internal',
    ports: '127.0.0.1:3001',
    hardening: 'cap_drop: ALL · signup disabled · anonymous auth disabled',
    secrets: 'GRAFANA_ADMIN_USER / GRAFANA_ADMIN_PASSWORD from .env',
  },
];

const METRIC_FAMILIES = [
  {
    name: 'ztproof_llm_tokens_total',
    type: 'counter',
    labels: 'provider, model, operation, direction',
    purpose: 'Tracks input, output, thinking, and total tokens across Gemini & Anthropic.',
  },
  {
    name: 'ztproof_llm_estimated_cost_usd_total',
    type: 'counter',
    labels: 'provider, model, operation',
    purpose: 'Cumulative estimated token spend in USD by model and workflow step.',
  },
  {
    name: 'ztproof_llm_request_duration_seconds',
    type: 'histogram',
    labels: 'provider, model, operation',
    purpose: 'Latency distribution (p50/p95/p99) for autoformalisation and proof generation.',
  },
  {
    name: 'ztproof_gate_stage_duration_seconds',
    type: 'histogram',
    labels: 'stage, passed',
    purpose: 'Per-stage Lean 4 verification timings (statement, compile, facts, policy, replay).',
  },
  {
    name: 'ztproof_gate_stage_max_rss_mb',
    type: 'histogram',
    labels: 'stage',
    purpose: 'Kernel-reported peak resident memory (MB) of Lean/leanchecker child processes.',
  },
  {
    name: 'ztproof_gate_verdicts_total',
    type: 'counter',
    labels: 'outcome, problem',
    purpose: 'Breakdown of accepted proofs vs sorry, forbidden_axiom, timeout, or replay failures.',
  },
  {
    name: 'ztproof_lake_jobs_total / _active',
    type: 'counter / gauge',
    labels: 'action, status, execution_mode',
    purpose: 'Lake build and ztproof command counts, concurrency, and local vs container execution.',
  },
  {
    name: 'ztproof_security_events_total',
    type: 'counter',
    labels: 'service, event_type, severity',
    purpose: 'Worker auth rejections, path traversal blocks, invalid targets, and artifact tamper alerts.',
  },
];

const DOCKER_COMMANDS = `# 1. Configure secrets (generate a 64-char worker bearer token & Grafana password)
cp .env.example .env
python3 -c "import secrets; print('ZTPROOF_WORKER_TOKEN=' + secrets.token_hex(32))"

# 2. (Optional, for Mathlib problems) Populate Mathlib .olean cache via opt-in egress container
docker compose --profile cache run --rm lake-cache-init

# 3. Start air-gapped elan/lake worker, Flask gateway, Web UI, Prometheus, and Grafana
docker compose up --build -d

# 4. Endpoints (loopback-only by default):
#    Flask Lake Manager : http://127.0.0.1:5000  (metrics at /metrics)
#    Web Workbench      : http://127.0.0.1:3000  (metrics at /metrics)
#    Prometheus         : http://127.0.0.1:9090
#    Grafana Dashboard  : http://127.0.0.1:3001`;

function formatTimestamp(ts: number): string {
  const d = new Date(ts * 1000);
  return d.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function DockerObservabilityView() {
  const [subTab, setSubTab] = useState<SubTab>('topology');
  const [summary, setSummary] = useState<ObservabilitySummary | null>(null);
  const [promText, setPromText] = useState('');
  const [stackFiles, setStackFiles] = useState<StackConfigFile[]>([]);
  const [selectedFileId, setSelectedFileId] = useState('compose');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [traceFilter, setTraceFilter] = useState<TraceFilter>('all');
  const [traceQuery, setTraceQuery] = useState('');
  const [expandedSpanId, setExpandedSpanId] = useState<string | null>(null);

  const [probing, setProbing] = useState(false);
  const [probeMessage, setProbeMessage] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const loadTelemetry = useCallback(async () => {
    setError(null);
    try {
      const [sumRes, promRes, stackRes] = await Promise.all([
        fetch('/api/observability/summary'),
        fetch('/api/observability/metrics-preview'),
        fetch('/api/observability/stack'),
      ]);
      if (!sumRes.ok || !promRes.ok || !stackRes.ok) {
        throw new Error('Failed to load observability endpoints.');
      }
      const [sumData, promData, stackData] = await Promise.all([
        sumRes.json(),
        promRes.json(),
        stackRes.json(),
      ]);
      setSummary(sumData);
      setPromText(promData.prometheus_text || '');
      setStackFiles(stackData.files || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load observability data.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadTelemetry();
  }, [loadTelemetry]);

  const handleRunProbe = async () => {
    setProbing(true);
    setProbeMessage(null);
    try {
      const res = await fetch('/api/observability/probe', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        setProbeMessage(data.error || 'Probe failed.');
      } else {
        setSummary(data.summary);
        const promRes = await fetch('/api/observability/metrics-preview');
        if (promRes.ok) {
          const promData = await promRes.json();
          setPromText(promData.prometheus_text || '');
        }
        setProbeMessage(
          data.ok
            ? `Recorded live performance & security trace (${data.trace_id.slice(0, 12)}): all 3 checks passed.`
            : `Trace recorded (${data.trace_id.slice(0, 12)}), one or more checks reported issues.`,
        );
      }
    } catch (err) {
      setProbeMessage(err instanceof Error ? err.message : 'Probe request failed.');
    } finally {
      setProbing(false);
    }
  };

  const handleCopy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1800);
    } catch {
      // Clipboard unavailable in iframe fallback
    }
  };

  const filteredTraces = useMemo(() => {
    const list = summary?.traces || [];
    const q = traceQuery.trim().toLowerCase();
    return list.filter((span: TraceSpanRecord) => {
      if (traceFilter !== 'all' && span.category !== traceFilter) return false;
      if (!q) return true;
      return (
        span.operation.toLowerCase().includes(q) ||
        span.trace_id.toLowerCase().includes(q) ||
        span.category.toLowerCase().includes(q) ||
        JSON.stringify(span.attributes).toLowerCase().includes(q)
      );
    });
  }, [summary, traceFilter, traceQuery]);

  const activeConfigFile = stackFiles.find((f) => f.id === selectedFileId) || stackFiles[0] || null;

  const combinedInputTokens = (summary?.tokens.input || 0) + (summary?.audit_history.audit_input_tokens || 0);
  const combinedOutputTokens = (summary?.tokens.output || 0) + (summary?.audit_history.audit_output_tokens || 0);
  const combinedThinkingTokens = summary?.tokens.thinking || 0;
  const combinedTotalTokens = combinedInputTokens + combinedOutputTokens + combinedThinkingTokens;

  if (loading) {
    return (
      <div className="space-y-6 animate-pulse">
        <div className="h-24 bg-white border border-slate-200 rounded-lg" />
        <div className="h-72 bg-white border border-slate-200 rounded-lg" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="border border-red-200 bg-white rounded-lg p-6 space-y-3">
        <div className="text-sm font-semibold text-red-700">Observability load error</div>
        <p className="text-sm text-slate-600">{error}</p>
        <button
          type="button"
          onClick={loadTelemetry}
          className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-lg whitespace-nowrap cursor-pointer"
        >
          Retry
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* KPI Summary Strip */}
      <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="border border-slate-200 bg-white rounded-lg p-5">
          <div className="text-xs font-medium text-slate-500">Tracked LLM Tokens</div>
          <div className="mt-1.5 text-2xl font-semibold text-slate-900 font-mono tabular-nums">
            {combinedTotalTokens.toLocaleString()}
          </div>
          <div className="mt-1 text-xs text-slate-500 font-mono tabular-nums">
            {combinedInputTokens.toLocaleString()} in · {combinedOutputTokens.toLocaleString()} out
            {combinedThinkingTokens > 0 ? ` · ${combinedThinkingTokens.toLocaleString()} think` : ''}
          </div>
        </div>

        <div className="border border-slate-200 bg-white rounded-lg p-5">
          <div className="text-xs font-medium text-slate-500">Estimated Token Spend</div>
          <div className="mt-1.5 text-2xl font-semibold text-slate-900 font-mono tabular-nums">
            ${(summary?.estimated_cost_usd || 0).toFixed(4)}
          </div>
          <div className="mt-1 text-xs text-slate-500 font-mono tabular-nums">
            {summary?.llm_requests || 0} live LLM calls · {summary?.audit_history.runs_scanned || 0} audit runs
          </div>
        </div>

        <div className="border border-slate-200 bg-white rounded-lg p-5">
          <div className="text-xs font-medium text-slate-500">Performance Traces</div>
          <div className="mt-1.5 text-2xl font-semibold text-slate-900 font-mono tabular-nums">
            {summary?.traces.length || 0}
          </div>
          <div className="mt-1 text-xs text-slate-500 font-mono tabular-nums">
            {summary?.http_requests || 0} HTTP reqs · {summary?.memory_rss_mb || 0} MB RSS
          </div>
        </div>

        <div className="border border-slate-200 bg-white rounded-lg p-5">
          <div className="text-xs font-medium text-slate-500">Security Boundary Events</div>
          <div className="mt-1.5 text-2xl font-semibold text-slate-900 font-mono tabular-nums">
            {summary?.security_events_total || 0}
          </div>
          <div className="mt-1 text-xs text-slate-500">
            Air-gapped worker · Bearer HMAC · Read-only rootfs
          </div>
        </div>
      </section>

      {/* Toolbar: Segmented Sub-Navigation + Probe Action */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="inline-flex items-center p-1 bg-slate-200/70 rounded-lg self-start overflow-x-auto max-w-full">
          {[
            { id: 'topology', label: 'Containers & Security' },
            { id: 'traces', label: 'Tokens & Traces' },
            { id: 'prometheus', label: 'Prometheus & Grafana' },
            { id: 'configs', label: 'Stack Config Files' },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setSubTab(tab.id as SubTab)}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                subTab === tab.id ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={loadTelemetry}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Refresh
          </button>
          <button
            type="button"
            onClick={handleRunProbe}
            disabled={probing}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-60 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Activity className="w-3.5 h-3.5" />
            {probing ? 'Running Probe...' : 'Run Trace & Hardening Probe'}
          </button>
        </div>
      </div>

      {probeMessage && (
        <div className="border border-slate-200 bg-white rounded-lg px-4 py-3 text-xs text-slate-700 flex items-center justify-between gap-4">
          <span>{probeMessage}</span>
          <button
            type="button"
            onClick={() => setSubTab('traces')}
            className="text-blue-600 hover:text-blue-700 font-medium whitespace-nowrap shrink-0 cursor-pointer"
          >
            Inspect Traces
          </button>
        </div>
      )}

      {/* TAB 1: Containers & Security Topology */}
      {subTab === 'topology' && (
        <div className="space-y-6">
          <section className="border border-slate-200 bg-white rounded-lg overflow-hidden">
            <div className="p-6 pb-4">
              <h2 className="text-base font-semibold text-slate-900">
                Multi-Container Isolation &amp; Secret Boundaries
              </h2>
              <p className="text-sm text-slate-600 mt-0.5">
                Flask connects to the dedicated <code className="font-mono text-xs text-slate-800">elan</code> /{' '}
                <code className="font-mono text-xs text-slate-800">lake</code> container over an internal-only Docker
                network with bearer token authentication and zero Docker socket mounting.
              </p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-y border-slate-200 bg-slate-50 text-slate-500 font-medium">
                    <th className="py-2.5 pl-6 pr-4">Service</th>
                    <th className="py-2.5 px-4">Network Isolation</th>
                    <th className="py-2.5 px-4">Published Port</th>
                    <th className="py-2.5 px-4">Container Hardening</th>
                    <th className="py-2.5 pl-4 pr-6">Secret Boundary</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {CONTAINER_TOPOLOGY.map((row) => (
                    <tr key={row.service} className="hover:bg-slate-50/80">
                      <td className="py-3 pl-6 pr-4 font-mono font-semibold text-slate-900 whitespace-nowrap">
                        {row.service}
                      </td>
                      <td className="py-3 px-4 text-slate-700">{row.network}</td>
                      <td className="py-3 px-4 font-mono text-slate-700 whitespace-nowrap tabular-nums">{row.ports}</td>
                      <td className="py-3 px-4 text-slate-600">{row.hardening}</td>
                      <td className="py-3 pl-4 pr-6 text-slate-600">{row.secrets}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="border border-slate-200 bg-white rounded-lg p-6 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-slate-900">Docker Compose Quick Start</h2>
                <p className="text-sm text-slate-600 mt-0.5">
                  Build the pinned Lean 4 toolchain once inside <code className="font-mono text-xs">lean-worker</code>,
                  optionally warm the Mathlib cache, and launch Flask + Prometheus + Grafana.
                </p>
              </div>
              <button
                type="button"
                onClick={() => handleCopy('docker-cmds', DOCKER_COMMANDS)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 rounded-md whitespace-nowrap shrink-0 cursor-pointer"
              >
                {copiedId === 'docker-cmds' ? (
                  <Check className="w-3.5 h-3.5 text-emerald-600" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
                {copiedId === 'docker-cmds' ? 'Copied' : 'Copy Commands'}
              </button>
            </div>
            <pre className="bg-slate-950 text-slate-100 rounded-lg p-4 text-xs font-mono leading-relaxed overflow-x-auto">
              {DOCKER_COMMANDS}
            </pre>
          </section>
        </div>
      )}

      {/* TAB 2: Token Usage & Live Performance/Security Traces */}
      {subTab === 'traces' && (
        <div className="space-y-6">
          <section className="border border-slate-200 bg-white rounded-lg overflow-hidden">
            <div className="p-6 pb-4">
              <h2 className="text-base font-semibold text-slate-900">LLM Token Accounting by Model</h2>
              <p className="text-sm text-slate-600 mt-0.5">
                Real token counts captured from Gemini <code className="font-mono text-xs">usageMetadata</code> and
                Anthropic <code className="font-mono text-xs">message.usage</code>, exported directly to Prometheus.
              </p>
            </div>
            {summary && summary.models.length > 0 ? (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-y border-slate-200 bg-slate-50 text-slate-500 font-medium">
                      <th className="py-2.5 pl-6 pr-4">Provider</th>
                      <th className="py-2.5 px-4">Model</th>
                      <th className="py-2.5 px-4 text-right">Requests</th>
                      <th className="py-2.5 px-4 text-right">Input</th>
                      <th className="py-2.5 px-4 text-right">Output</th>
                      <th className="py-2.5 px-4 text-right">Thinking</th>
                      <th className="py-2.5 px-4 text-right">Total</th>
                      <th className="py-2.5 pl-4 pr-6 text-right">Est. USD</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 font-mono tabular-nums">
                    {summary.models.map((m) => (
                      <tr key={`${m.provider}:${m.model}`} className="hover:bg-slate-50/80">
                        <td className="py-2.5 pl-6 pr-4 font-sans text-slate-700">{m.provider}</td>
                        <td className="py-2.5 px-4 text-slate-900">{m.model}</td>
                        <td className="py-2.5 px-4 text-right text-slate-700">{m.requests}</td>
                        <td className="py-2.5 px-4 text-right text-slate-700">{m.input.toLocaleString()}</td>
                        <td className="py-2.5 px-4 text-right text-slate-700">{m.output.toLocaleString()}</td>
                        <td className="py-2.5 px-4 text-right text-slate-700">{m.thinking.toLocaleString()}</td>
                        <td className="py-2.5 px-4 text-right font-semibold text-slate-900">
                          {m.total.toLocaleString()}
                        </td>
                        <td className="py-2.5 pl-4 pr-6 text-right text-slate-900">${m.cost_usd.toFixed(4)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="px-6 py-8 border-t border-slate-200 text-sm text-slate-500">
                No live LLM calls recorded in this server session yet. Run a translation in the{' '}
                <strong className="text-slate-700 font-medium">Autoformalise</strong> tab or execute a{' '}
                <code className="font-mono text-xs text-slate-700">ztproof run</code> batch to populate model token
                counters.
              </div>
            )}
          </section>

          <section className="border border-slate-200 bg-white rounded-lg overflow-hidden">
            <div className="p-6 pb-4 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
              <div>
                <h2 className="text-base font-semibold text-slate-900">Performance &amp; Security Trace Spans</h2>
                <p className="text-sm text-slate-600 mt-0.5">
                  Correlated via <code className="font-mono text-xs">X-Trace-Id</code> across Web UI, Flask, and the
                  isolated Lean worker. Secrets are automatically redacted.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={traceQuery}
                    onChange={(e) => setTraceQuery(e.target.value)}
                    placeholder="Filter operation or trace ID..."
                    className="pl-8 pr-3 py-1.5 text-xs border border-slate-300 rounded-md bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500/30 w-52"
                  />
                </div>
                <div className="inline-flex items-center p-0.5 bg-slate-100 rounded-md">
                  {(['all', 'llm', 'performance', 'security', 'gate', 'lake', 'http'] as TraceFilter[]).map((cat) => (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => setTraceFilter(cat)}
                      className={`px-2.5 py-1 text-xs rounded transition-colors whitespace-nowrap cursor-pointer ${
                        traceFilter === cat ? 'bg-white text-slate-900 font-medium shadow-xs' : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      {cat === 'all' ? 'All' : cat === 'llm' ? 'LLM' : cat === 'http' ? 'HTTP' : cat[0].toUpperCase() + cat.slice(1)}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {filteredTraces.length === 0 ? (
              <div className="px-6 py-8 border-t border-slate-200 text-sm text-slate-500 flex items-center justify-between gap-4">
                <span>No trace spans match the current filter.</span>
                <button
                  type="button"
                  onClick={handleRunProbe}
                  className="px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 rounded-md hover:bg-slate-50 whitespace-nowrap cursor-pointer"
                >
                  Run Trace Probe
                </button>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-y border-slate-200 bg-slate-50 text-slate-500 font-medium">
                      <th className="py-2.5 pl-6 pr-2 w-8" />
                      <th className="py-2.5 px-3">Time</th>
                      <th className="py-2.5 px-3">Operation</th>
                      <th className="py-2.5 px-3">Category</th>
                      <th className="py-2.5 px-3">Status</th>
                      <th className="py-2.5 px-3 text-right">Duration</th>
                      <th className="py-2.5 pl-3 pr-6">Trace ID</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {filteredTraces.map((span) => {
                      const expanded = expandedSpanId === span.span_id;
                      const statusColor =
                        span.status === 'ok'
                          ? 'text-emerald-700'
                          : span.status === 'denied'
                            ? 'text-amber-700'
                            : 'text-red-700';
                      return (
                        <tr
                          key={span.span_id}
                          className="hover:bg-slate-50/80 align-top"
                        >
                          <td className="py-2.5 pl-6 pr-2">
                            <button
                              type="button"
                              onClick={() => setExpandedSpanId(expanded ? null : span.span_id)}
                              className="text-slate-400 hover:text-slate-700 cursor-pointer"
                              aria-label="Toggle span attributes"
                            >
                              {expanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                            </button>
                          </td>
                          <td className="py-2.5 px-3 font-mono text-slate-500 whitespace-nowrap tabular-nums">
                            {formatTimestamp(span.started_at)}
                          </td>
                          <td className="py-2.5 px-3 font-mono text-slate-900">
                            <div>{span.operation}</div>
                            {expanded && (
                              <pre className="mt-2 bg-slate-950 text-slate-100 rounded p-3 text-[11px] leading-relaxed overflow-x-auto max-w-2xl">
                                {JSON.stringify(span.attributes, null, 2)}
                              </pre>
                            )}
                          </td>
                          <td className="py-2.5 px-3 text-slate-600 whitespace-nowrap">{span.category}</td>
                          <td className={`py-2.5 px-3 font-medium whitespace-nowrap ${statusColor}`}>
                            {span.status}
                          </td>
                          <td className="py-2.5 px-3 font-mono text-right text-slate-700 whitespace-nowrap tabular-nums">
                            {span.duration_ms.toFixed(1)} ms
                          </td>
                          <td className="py-2.5 pl-3 pr-6 font-mono text-slate-500 whitespace-nowrap">
                            {span.trace_id.slice(0, 12)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}

      {/* TAB 3: Prometheus & Grafana */}
      {subTab === 'prometheus' && (
        <div className="space-y-6">
          <section className="border border-slate-200 bg-white rounded-lg overflow-hidden">
            <div className="p-6 pb-4">
              <h2 className="text-base font-semibold text-slate-900">Instrumented Prometheus Metric Families</h2>
              <p className="text-sm text-slate-600 mt-0.5">
                Unified schema exposed by <code className="font-mono text-xs">flask-web:5000/metrics</code>,{' '}
                <code className="font-mono text-xs">lean-worker:5100/metrics</code>, and{' '}
                <code className="font-mono text-xs">web-ui:3000/metrics</code>, pre-wired to the Grafana dashboard.
              </p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-y border-slate-200 bg-slate-50 text-slate-500 font-medium">
                    <th className="py-2.5 pl-6 pr-4">Metric Name</th>
                    <th className="py-2.5 px-4">Type</th>
                    <th className="py-2.5 px-4">Labels</th>
                    <th className="py-2.5 pl-4 pr-6">Purpose</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {METRIC_FAMILIES.map((m) => (
                    <tr key={m.name} className="hover:bg-slate-50/80">
                      <td className="py-2.5 pl-6 pr-4 font-mono font-medium text-slate-900 whitespace-nowrap">
                        {m.name}
                      </td>
                      <td className="py-2.5 px-4 font-mono text-slate-600 whitespace-nowrap">{m.type}</td>
                      <td className="py-2.5 px-4 font-mono text-slate-600">{m.labels}</td>
                      <td className="py-2.5 pl-4 pr-6 text-slate-600">{m.purpose}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="border border-slate-200 bg-white rounded-lg overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-slate-900">Live `/metrics` Exposition Output</h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Direct scrape output from this running server in OpenMetrics / Prometheus text format.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleCopy('prom-raw', promText)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 rounded-md whitespace-nowrap cursor-pointer"
                >
                  {copiedId === 'prom-raw' ? (
                    <Check className="w-3.5 h-3.5 text-emerald-600" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                  {copiedId === 'prom-raw' ? 'Copied' : 'Copy Metrics'}
                </button>
              </div>
            </div>
            <pre className="bg-slate-950 text-slate-100 p-5 text-xs font-mono leading-relaxed overflow-auto max-h-[460px]">
              {promText || '# No metrics recorded yet'}
            </pre>
          </section>
        </div>
      )}

      {/* TAB 4: Stack Config Files */}
      {subTab === 'configs' && (
        <section className="border border-slate-200 bg-white rounded-lg overflow-hidden">
          <div className="px-6 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1.5">
              {stackFiles.map((file) => (
                <button
                  key={file.id}
                  type="button"
                  onClick={() => setSelectedFileId(file.id)}
                  className={`px-3 py-1.5 text-xs font-mono rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                    activeConfigFile?.id === file.id
                      ? 'bg-slate-900 text-white'
                      : 'bg-slate-100 text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {file.label}
                </button>
              ))}
            </div>
            {activeConfigFile && (
              <button
                type="button"
                onClick={() => handleCopy(activeConfigFile.id, activeConfigFile.content)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 rounded-md whitespace-nowrap shrink-0 cursor-pointer"
              >
                {copiedId === activeConfigFile.id ? (
                  <Check className="w-3.5 h-3.5 text-emerald-600" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
                {copiedId === activeConfigFile.id ? 'Copied' : 'Copy File'}
              </button>
            )}
          </div>
          <div className="px-6 py-2.5 bg-slate-50 border-b border-slate-200 text-xs text-slate-600 flex items-center gap-2">
            <ShieldCheck className="w-3.5 h-3.5 text-slate-500 shrink-0" />
            <span>
              {activeConfigFile?.category} · <code className="font-mono text-slate-800">{activeConfigFile?.label}</code>
            </span>
          </div>
          <pre className="bg-slate-950 text-slate-100 p-5 text-xs font-mono leading-relaxed overflow-auto max-h-[560px]">
            {activeConfigFile?.content || 'Loading configuration...'}
          </pre>
        </section>
      )}
    </div>
  );
}
