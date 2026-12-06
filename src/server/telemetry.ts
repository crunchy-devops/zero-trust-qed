import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type TraceCategory = 'performance' | 'security' | 'llm' | 'gate' | 'lake' | 'http';
export type TraceStatus = 'ok' | 'error' | 'denied';

export interface TraceSpanRecord {
  trace_id: string;
  span_id: string;
  service: string;
  operation: string;
  category: TraceCategory;
  status: TraceStatus;
  started_at: number;
  duration_ms: number;
  attributes: Record<string, string | number | boolean | null>;
}

const PRICING_PER_1M: Record<string, [number, number]> = {
  'gemini-4-hydrogen': [1.25, 10.0],
  'gemini-2.5-pro': [1.25, 10.0],
  'gemini-2.5-flash': [0.3, 2.5],
  'claude-opus-5-5': [15.0, 75.0],
  'claude-sonnet-4-5': [3.0, 15.0],
};

const SENSITIVE_FRAGMENTS = ['key', 'token', 'secret', 'password', 'authorization', 'cookie'];

export function estimateCostUsd(
  model: string,
  inputTokens: number,
  outputTokens: number,
  thinkingTokens = 0,
): number {
  const norm = (model || '').toLowerCase();
  let [inRate, outRate] = [2.0, 10.0];
  for (const [prefix, rates] of Object.entries(PRICING_PER_1M)) {
    if (norm.startsWith(prefix)) {
      [inRate, outRate] = rates;
      break;
    }
  }
  const billableOut = Math.max(0, outputTokens) + Math.max(0, thinkingTokens);
  return Number(((Math.max(0, inputTokens) * inRate + billableOut * outRate) / 1_000_000).toFixed(6));
}

function sanitizeAttributes(
  attrs?: Record<string, unknown>,
): Record<string, string | number | boolean | null> {
  if (!attrs) return {};
  const clean: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(attrs)) {
    const lk = k.toLowerCase();
    if (SENSITIVE_FRAGMENTS.some((f) => lk.includes(f))) {
      clean[k] = '[redacted]';
    } else if (typeof v === 'string') {
      clean[k] = v.length > 400 ? `${v.slice(0, 400)}...` : v;
    } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
      clean[k] = v;
    } else if (v !== undefined) {
      clean[k] = String(v).slice(0, 400);
    }
  }
  return clean;
}

function promEscape(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function labelKey(name: string, labels: Record<string, string>): string {
  const sorted = Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}="${promEscape(v)}"`)
    .join(',');
  return sorted ? `${name}{${sorted}}` : name;
}

interface HistBucket {
  bounds: number[];
  counts: number[];
  sum: number;
  total: number;
  labels: Record<string, string>;
}

const HTTP_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 15];
const LLM_BUCKETS = [0.5, 1, 2.5, 5, 10, 20, 40, 80, 160];
const JOB_BUCKETS = [0.25, 1, 2.5, 5, 15, 30, 60, 180, 600];

export class ServerTelemetry {
  readonly service = 'web-ui';
  private counters = new Map<string, { name: string; help: string; labels: Record<string, string>; value: number }>();
  private gauges = new Map<string, { name: string; help: string; labels: Record<string, string>; value: number }>();
  private histograms = new Map<string, { name: string; help: string; bucket: HistBucket }>();
  private spans: TraceSpanRecord[] = [];
  private maxSpans = 250;

  constructor() {
    this.setGauge(
      'ztproof_service_info',
      'Static service metadata gauge (always 1).',
      { service: this.service, execution_mode: process.env.ZTPROOF_FLASK_URL ? 'docker_compose' : 'standalone' },
      1,
    );
    this.setGauge(
      'ztproof_lake_jobs_active',
      'Number of currently running Lake or ztproof background jobs.',
      { service: this.service },
      0,
    );
  }

  private incCounter(name: string, help: string, labels: Record<string, string>, delta = 1): void {
    const key = labelKey(name, labels);
    const cur = this.counters.get(key);
    if (cur) {
      cur.value += delta;
    } else {
      this.counters.set(key, { name, help, labels, value: delta });
    }
  }

  private setGauge(name: string, help: string, labels: Record<string, string>, value: number): void {
    const key = labelKey(name, labels);
    this.gauges.set(key, { name, help, labels, value });
  }

  private observeHistogram(
    name: string,
    help: string,
    labels: Record<string, string>,
    value: number,
    bounds: number[],
  ): void {
    const key = labelKey(name, labels);
    let entry = this.histograms.get(key);
    if (!entry) {
      entry = {
        name,
        help,
        bucket: {
          bounds,
          counts: new Array(bounds.length).fill(0),
          sum: 0,
          total: 0,
          labels,
        },
      };
      this.histograms.set(key, entry);
    }
    const safeVal = Math.max(0, value);
    entry.bucket.sum += safeVal;
    entry.bucket.total += 1;
    for (let i = 0; i < entry.bucket.bounds.length; i++) {
      if (safeVal <= entry.bucket.bounds[i]) {
        entry.bucket.counts[i] += 1;
      }
    }
  }

  recordSpan(span: Omit<TraceSpanRecord, 'trace_id' | 'span_id' | 'service' | 'started_at' | 'attributes'> & {
    trace_id?: string;
    attributes?: Record<string, unknown>;
  }): TraceSpanRecord {
    const rec: TraceSpanRecord = {
      trace_id: (span.trace_id || crypto.randomBytes(16).toString('hex')).slice(0, 32),
      span_id: crypto.randomBytes(8).toString('hex'),
      service: this.service,
      operation: span.operation,
      category: span.category,
      status: span.status,
      started_at: Date.now() / 1000,
      duration_ms: Number(Math.max(0, span.duration_ms).toFixed(2)),
      attributes: sanitizeAttributes(span.attributes),
    };
    this.spans.unshift(rec);
    if (this.spans.length > this.maxSpans) {
      this.spans.length = this.maxSpans;
    }
    return rec;
  }

  recordHttpRequest(params: {
    method: string;
    route: string;
    status: number;
    durationSeconds: number;
    traceId?: string;
  }): void {
    this.incCounter(
      'ztproof_http_requests_total',
      'HTTP requests handled by ztproof services.',
      { service: this.service, method: params.method, route: params.route, status: String(params.status) },
      1,
    );
    this.observeHistogram(
      'ztproof_http_request_duration_seconds',
      'HTTP request handling latency in seconds.',
      { service: this.service, method: params.method, route: params.route },
      params.durationSeconds,
      HTTP_BUCKETS,
    );
    if (
      params.route.startsWith('/api/') &&
      params.route !== '/api/jobs' &&
      params.route !== '/api/observability/summary' &&
      params.route !== '/api/observability/metrics-preview'
    ) {
      this.recordSpan({
        trace_id: params.traceId,
        operation: `${params.method} ${params.route}`,
        category: 'http',
        status: params.status >= 400 ? (params.status === 401 || params.status === 403 ? 'denied' : 'error') : 'ok',
        duration_ms: params.durationSeconds * 1000,
        attributes: { method: params.method, route: params.route, status_code: params.status },
      });
    }
  }

  recordLlmUsage(params: {
    provider: string;
    model: string;
    operation: string;
    inputTokens: number;
    outputTokens: number;
    thinkingTokens?: number;
    durationSeconds: number;
    status: 'ok' | 'error';
    traceId?: string;
    extra?: Record<string, unknown>;
  }): number {
    const inTok = Math.max(0, Math.round(params.inputTokens || 0));
    const outTok = Math.max(0, Math.round(params.outputTokens || 0));
    const thinkTok = Math.max(0, Math.round(params.thinkingTokens || 0));
    const totalTok = inTok + outTok + thinkTok;
    const cost = estimateCostUsd(params.model, inTok, outTok, thinkTok);

    const dirs: Array<[string, number]> = [
      ['input', inTok],
      ['output', outTok],
      ['thinking', thinkTok],
      ['total', totalTok],
    ];
    for (const [direction, count] of dirs) {
      if (count > 0) {
        this.incCounter(
          'ztproof_llm_tokens_total',
          'Total LLM tokens consumed across proof generation and autoformalisation.',
          { provider: params.provider, model: params.model, operation: params.operation, direction },
          count,
        );
      }
    }

    this.incCounter(
      'ztproof_llm_requests_total',
      'Total LLM API calls by provider, model, operation, and outcome status.',
      { provider: params.provider, model: params.model, operation: params.operation, status: params.status },
      1,
    );
    this.observeHistogram(
      'ztproof_llm_request_duration_seconds',
      'End-to-end LLM request duration in seconds.',
      { provider: params.provider, model: params.model, operation: params.operation },
      params.durationSeconds,
      LLM_BUCKETS,
    );
    if (cost > 0) {
      this.incCounter(
        'ztproof_llm_estimated_cost_usd_total',
        'Estimated cumulative LLM token spend in USD.',
        { provider: params.provider, model: params.model, operation: params.operation },
        cost,
      );
    }

    this.recordSpan({
      trace_id: params.traceId,
      operation: `llm.${params.operation}`,
      category: 'llm',
      status: params.status,
      duration_ms: params.durationSeconds * 1000,
      attributes: {
        provider: params.provider,
        model: params.model,
        input_tokens: inTok,
        output_tokens: outTok,
        thinking_tokens: thinkTok,
        total_tokens: totalTok,
        estimated_cost_usd: cost,
        ...(params.extra || {}),
      },
    });
    return cost;
  }

  recordLakeJobStart(): void {
    const key = labelKey('ztproof_lake_jobs_active', { service: this.service });
    const cur = this.gauges.get(key)?.value ?? 0;
    this.setGauge(
      'ztproof_lake_jobs_active',
      'Number of currently running Lake or ztproof background jobs.',
      { service: this.service },
      cur + 1,
    );
  }

  recordLakeJobFinish(params: {
    action: string;
    status: string;
    durationSeconds: number;
    exitCode: number | null;
    traceId?: string;
  }): void {
    const key = labelKey('ztproof_lake_jobs_active', { service: this.service });
    const cur = this.gauges.get(key)?.value ?? 1;
    this.setGauge(
      'ztproof_lake_jobs_active',
      'Number of currently running Lake or ztproof background jobs.',
      { service: this.service },
      Math.max(0, cur - 1),
    );
    this.incCounter(
      'ztproof_lake_jobs_total',
      'Total Lake and ztproof background jobs by action, status, and execution mode.',
      { action: params.action, status: params.status, execution_mode: 'local' },
      1,
    );
    this.observeHistogram(
      'ztproof_lake_job_duration_seconds',
      'Duration of Lake and ztproof background jobs in seconds.',
      { action: params.action, execution_mode: 'local' },
      params.durationSeconds,
      JOB_BUCKETS,
    );
    this.recordSpan({
      trace_id: params.traceId,
      operation: `lake.${params.action}`,
      category: 'lake',
      status: params.status === 'succeeded' ? 'ok' : 'error',
      duration_ms: params.durationSeconds * 1000,
      attributes: { action: params.action, job_status: params.status, exit_code: params.exitCode },
    });
  }

  recordGateCheck(params: {
    problem: string;
    step: string;
    outcome: string;
    durationMs: number;
    traceId?: string;
  }): void {
    this.incCounter(
      'ztproof_gate_verdicts_total',
      'Count of Lean 4 gate verdicts by outcome and problem.',
      { outcome: params.outcome, problem: params.problem },
      1,
    );
    if (['forbidden_axiom', 'budget_override', 'not_a_theorem', 'sorry'].includes(params.outcome)) {
      this.recordSecurityEvent({
        eventType: `gate_${params.outcome}`,
        severity: params.outcome === 'forbidden_axiom' ? 'warning' : 'info',
        detail: `${params.problem}/${params.step} flagged as ${params.outcome}`,
        traceId: params.traceId,
      });
    }
    this.recordSpan({
      trace_id: params.traceId,
      operation: 'gate.static_precheck',
      category: 'gate',
      status: params.outcome === 'static_ok_awaiting_kernel' || params.outcome === 'accepted' ? 'ok' : 'denied',
      duration_ms: params.durationMs,
      attributes: { problem: params.problem, step: params.step, outcome: params.outcome },
    });
  }

  recordSecurityEvent(params: {
    eventType: string;
    severity: 'info' | 'warning' | 'critical';
    detail: string;
    traceId?: string;
    attributes?: Record<string, unknown>;
  }): void {
    this.incCounter(
      'ztproof_security_events_total',
      'Security boundary checks, rejections, and zero-trust policy detections.',
      { service: this.service, event_type: params.eventType, severity: params.severity },
      1,
    );
    this.recordSpan({
      trace_id: params.traceId,
      operation: `security.${params.eventType}`,
      category: 'security',
      status: params.severity === 'info' ? 'ok' : 'denied',
      duration_ms: 0,
      attributes: {
        event_type: params.eventType,
        severity: params.severity,
        detail: params.detail,
        ...(params.attributes || {}),
      },
    });
  }

  renderPrometheus(): string {
    const lines: string[] = [];
    const emittedHeader = new Set<string>();

    const sortedCounters = Array.from(this.counters.entries()).sort(([a], [b]) => a.localeCompare(b));
    for (const [key, item] of sortedCounters) {
      if (!emittedHeader.has(item.name)) {
        lines.push(`# HELP ${item.name} ${item.help}`);
        lines.push(`# TYPE ${item.name} counter`);
        emittedHeader.add(item.name);
      }
      lines.push(`${key} ${item.value}`);
    }

    const sortedGauges = Array.from(this.gauges.entries()).sort(([a], [b]) => a.localeCompare(b));
    for (const [key, item] of sortedGauges) {
      if (!emittedHeader.has(item.name)) {
        lines.push(`# HELP ${item.name} ${item.help}`);
        lines.push(`# TYPE ${item.name} gauge`);
        emittedHeader.add(item.name);
      }
      lines.push(`${key} ${item.value}`);
    }

    const sortedHists = Array.from(this.histograms.entries()).sort(([a], [b]) => a.localeCompare(b));
    for (const [, item] of sortedHists) {
      if (!emittedHeader.has(item.name)) {
        lines.push(`# HELP ${item.name} ${item.help}`);
        lines.push(`# TYPE ${item.name} histogram`);
        emittedHeader.add(item.name);
      }
      const { bounds, counts, sum, total, labels } = item.bucket;
      for (let i = 0; i < bounds.length; i++) {
        lines.push(`${labelKey(`${item.name}_bucket`, { ...labels, le: String(bounds[i]) })} ${counts[i]}`);
      }
      lines.push(`${labelKey(`${item.name}_bucket`, { ...labels, le: '+Inf' })} ${total}`);
      lines.push(`${labelKey(`${item.name}_sum`, labels)} ${Number(sum.toFixed(6))}`);
      lines.push(`${labelKey(`${item.name}_count`, labels)} ${total}`);
    }

    return `${lines.join('\n')}\n`;
  }

  private scanAuditRuns(repoRoot: string): {
    runs_scanned: number;
    audit_attempts: number;
    audit_input_tokens: number;
    audit_output_tokens: number;
    audit_outcomes: Record<string, number>;
  } {
    const runsDir = path.join(repoRoot, 'audit', 'runs');
    const result = {
      runs_scanned: 0,
      audit_attempts: 0,
      audit_input_tokens: 0,
      audit_output_tokens: 0,
      audit_outcomes: {} as Record<string, number>,
    };
    if (!fs.existsSync(runsDir)) return result;
    for (const entry of fs.readdirSync(runsDir)) {
      const jsonl = path.join(runsDir, entry, 'attempts.jsonl');
      if (!fs.existsSync(jsonl)) continue;
      result.runs_scanned += 1;
      const lines = fs.readFileSync(jsonl, 'utf-8').split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const row = JSON.parse(line);
          result.audit_attempts += 1;
          const usage = row.usage || {};
          result.audit_input_tokens += Number(usage.input_tokens || 0);
          result.audit_output_tokens += Number(usage.output_tokens || 0);
          const out = String(row.outcome || 'unknown');
          result.audit_outcomes[out] = (result.audit_outcomes[out] || 0) + 1;
        } catch {
          // Skip malformed line
        }
      }
    }
    return result;
  }

  getSummary(repoRoot: string) {
    const tokens = { input: 0, output: 0, thinking: 0, total: 0 };
    const byModel: Record<string, { provider: string; model: string; input: number; output: number; thinking: number; total: number; requests: number; cost_usd: number }> = {};
    let totalCost = 0;
    let llmRequests = 0;
    let httpRequests = 0;
    let lakeJobs = 0;
    let securityEvents = 0;
    const gateVerdicts: Record<string, number> = {};
    const securityByType: Record<string, number> = {};

    for (const item of this.counters.values()) {
      if (item.name === 'ztproof_llm_tokens_total') {
        const dir = item.labels.direction as keyof typeof tokens;
        if (dir in tokens) tokens[dir] += item.value;
        const mKey = `${item.labels.provider}:${item.labels.model}`;
        if (!byModel[mKey]) {
          byModel[mKey] = {
            provider: item.labels.provider,
            model: item.labels.model,
            input: 0,
            output: 0,
            thinking: 0,
            total: 0,
            requests: 0,
            cost_usd: 0,
          };
        }
        if (dir in tokens) byModel[mKey][dir] += item.value;
      } else if (item.name === 'ztproof_llm_estimated_cost_usd_total') {
        totalCost += item.value;
        const mKey = `${item.labels.provider}:${item.labels.model}`;
        if (byModel[mKey]) byModel[mKey].cost_usd = Number((byModel[mKey].cost_usd + item.value).toFixed(6));
      } else if (item.name === 'ztproof_llm_requests_total') {
        llmRequests += item.value;
        const mKey = `${item.labels.provider}:${item.labels.model}`;
        if (!byModel[mKey]) {
          byModel[mKey] = {
            provider: item.labels.provider,
            model: item.labels.model,
            input: 0,
            output: 0,
            thinking: 0,
            total: 0,
            requests: 0,
            cost_usd: 0,
          };
        }
        byModel[mKey].requests += item.value;
      } else if (item.name === 'ztproof_http_requests_total') {
        httpRequests += item.value;
      } else if (item.name === 'ztproof_lake_jobs_total') {
        lakeJobs += item.value;
      } else if (item.name === 'ztproof_gate_verdicts_total') {
        const out = item.labels.outcome || 'unknown';
        gateVerdicts[out] = (gateVerdicts[out] || 0) + item.value;
      } else if (item.name === 'ztproof_security_events_total') {
        securityEvents += item.value;
        const et = item.labels.event_type || 'unknown';
        securityByType[et] = (securityByType[et] || 0) + item.value;
      }
    }

    const activeJobs =
      this.gauges.get(labelKey('ztproof_lake_jobs_active', { service: this.service }))?.value ?? 0;

    return {
      service: this.service,
      uptime_seconds: Math.round(process.uptime()),
      memory_rss_mb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1)),
      tokens,
      estimated_cost_usd: Number(totalCost.toFixed(6)),
      models: Object.values(byModel),
      llm_requests: llmRequests,
      http_requests: httpRequests,
      lake_jobs_total: lakeJobs,
      lake_jobs_active: activeJobs,
      gate_verdicts: gateVerdicts,
      security_events_total: securityEvents,
      security_events_by_type: securityByType,
      audit_history: this.scanAuditRuns(repoRoot),
      traces: this.spans.slice(0, 120),
    };
  }
}

export const telemetry = new ServerTelemetry();
