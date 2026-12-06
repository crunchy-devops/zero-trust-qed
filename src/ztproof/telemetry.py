"""Prometheus metrics, token accounting, and performance/security tracing for ztproof.

Designed to work with `prometheus_client` when installed and degrade cleanly to a
spec-compliant Prometheus text exposition formatter in minimal Python environments.
Never logs secrets, API keys, or raw bearer tokens.
"""

from __future__ import annotations

import contextlib
import json
import os
import threading
import time
import uuid
from collections import deque
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Iterator

try:
    from prometheus_client import (  # type: ignore[import-not-found]
        CONTENT_TYPE_LATEST,
        CollectorRegistry,
        Counter,
        Gauge,
        Histogram,
        generate_latest,
    )

    HAS_PROMETHEUS_CLIENT = True
except ImportError:  # pragma: no cover - fallback tested directly
    HAS_PROMETHEUS_CLIENT = False
    CONTENT_TYPE_LATEST = "text/plain; version=0.0.4; charset=utf-8"

# Approximate USD per 1M tokens for operational cost visibility in Grafana.
_MODEL_PRICING_PER_1M: dict[str, tuple[float, float]] = {
    "claude-opus-5-5": (15.0, 75.0),
    "claude-sonnet-4-5": (3.0, 15.0),
    "gemini-4-hydrogen": (1.25, 10.0),
    "gemini-2.5-pro": (1.25, 10.0),
    "gemini-2.5-flash": (0.30, 2.50),
}
_DEFAULT_PRICING_PER_1M = (3.0, 15.0)

_SENSITIVE_ATTR_FRAGMENTS = ("key", "token", "secret", "password", "authorization", "cookie")


def estimate_cost_usd(model: str, input_tokens: int, output_tokens: int, thinking_tokens: int = 0) -> float:
    """Estimate USD spend from token counts using coarse model pricing tiers."""
    normalized = (model or "").strip().lower()
    in_rate, out_rate = _DEFAULT_PRICING_PER_1M
    for prefix, rates in _MODEL_PRICING_PER_1M.items():
        if normalized.startswith(prefix):
            in_rate, out_rate = rates
            break
    billable_out = max(0, output_tokens) + max(0, thinking_tokens)
    return round((max(0, input_tokens) * in_rate + billable_out * out_rate) / 1_000_000.0, 6)


def _sanitize_attributes(attrs: dict[str, Any] | None) -> dict[str, Any]:
    """Strip any accidentally passed secret-like keys from trace attributes."""
    if not attrs:
        return {}
    clean: dict[str, Any] = {}
    for k, v in attrs.items():
        lk = str(k).lower()
        if any(frag in lk for frag in _SENSITIVE_ATTR_FRAGMENTS):
            clean[str(k)] = "[redacted]"
        elif isinstance(v, (str, int, float, bool)) or v is None:
            clean[str(k)] = v if not isinstance(v, str) or len(v) <= 500 else v[:500] + "..."
        else:
            clean[str(k)] = str(v)[:500]
    return clean


@dataclass
class TraceSpan:
    trace_id: str
    span_id: str
    parent_span_id: str | None
    service: str
    operation: str
    category: str  # performance | security | llm | gate | lake | http
    status: str    # ok | error | denied
    started_at: float
    duration_ms: float
    attributes: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def _prom_escape(value: str) -> str:
    return value.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")


def _format_labels(labels: dict[str, str]) -> str:
    if not labels:
        return ""
    pairs = [f'{k}="{_prom_escape(str(v))}"' for k, v in sorted(labels.items())]
    return "{" + ",".join(pairs) + "}"


class TelemetryRegistry:
    """Thread-safe Prometheus metrics + performance/security trace collector."""

    def __init__(self, service: str = "flask-web", max_spans: int = 250) -> None:
        self.service = service
        self._lock = threading.Lock()
        self._spans: deque[TraceSpan] = deque(maxlen=max_spans)
        self._trace_log_path = self._resolve_trace_log_path()

        # In-memory mirrors for JSON summary APIs and fallback Prometheus export.
        self._counters: dict[tuple[str, tuple[tuple[str, str], ...]], float] = {}
        self._gauges: dict[tuple[str, tuple[tuple[str, str], ...]], float] = {}
        self._histograms: dict[tuple[str, tuple[tuple[str, str], ...]], list[float]] = {}

        if HAS_PROMETHEUS_CLIENT:
            self._prom_registry = CollectorRegistry(auto_describe=True)
            self._c_llm_tokens = Counter(
                "ztproof_llm_tokens_total",
                "Total LLM tokens consumed across proof generation and autoformalisation.",
                ["provider", "model", "operation", "direction"],
                registry=self._prom_registry,
            )
            self._c_llm_requests = Counter(
                "ztproof_llm_requests_total",
                "Total LLM API calls by provider, model, operation, and outcome status.",
                ["provider", "model", "operation", "status"],
                registry=self._prom_registry,
            )
            self._h_llm_duration = Histogram(
                "ztproof_llm_request_duration_seconds",
                "End-to-end LLM request duration in seconds.",
                ["provider", "model", "operation"],
                buckets=(0.5, 1.0, 2.5, 5.0, 10.0, 20.0, 40.0, 80.0, 160.0, 320.0),
                registry=self._prom_registry,
            )
            self._c_llm_cost = Counter(
                "ztproof_llm_estimated_cost_usd_total",
                "Estimated cumulative LLM token spend in USD.",
                ["provider", "model", "operation"],
                registry=self._prom_registry,
            )
            self._c_gate_verdicts = Counter(
                "ztproof_gate_verdicts_total",
                "Count of 5-stage Lean 4 gate verdicts by outcome and problem.",
                ["outcome", "problem"],
                registry=self._prom_registry,
            )
            self._h_gate_stage_duration = Histogram(
                "ztproof_gate_stage_duration_seconds",
                "Duration of individual Lean 4 gate verification stages.",
                ["stage", "passed"],
                buckets=(0.05, 0.25, 0.5, 1.0, 2.5, 5.0, 15.0, 30.0, 60.0, 180.0, 600.0),
                registry=self._prom_registry,
            )
            self._h_gate_stage_rss = Histogram(
                "ztproof_gate_stage_max_rss_mb",
                "Peak resident set size (MB) of Lean 4 child processes per gate stage.",
                ["stage"],
                buckets=(32.0, 64.0, 128.0, 256.0, 512.0, 1024.0, 2048.0, 4096.0),
                registry=self._prom_registry,
            )
            self._c_lake_jobs = Counter(
                "ztproof_lake_jobs_total",
                "Total Lake and ztproof background jobs by action, status, and execution mode.",
                ["action", "status", "execution_mode"],
                registry=self._prom_registry,
            )
            self._h_lake_job_duration = Histogram(
                "ztproof_lake_job_duration_seconds",
                "Duration of Lake and ztproof background jobs in seconds.",
                ["action", "execution_mode"],
                buckets=(0.25, 1.0, 2.5, 5.0, 15.0, 30.0, 60.0, 180.0, 600.0),
                registry=self._prom_registry,
            )
            self._g_lake_jobs_active = Gauge(
                "ztproof_lake_jobs_active",
                "Number of currently running Lake or ztproof background jobs.",
                ["service"],
                registry=self._prom_registry,
            )
            self._c_http_requests = Counter(
                "ztproof_http_requests_total",
                "HTTP requests handled by ztproof services.",
                ["service", "method", "route", "status"],
                registry=self._prom_registry,
            )
            self._h_http_duration = Histogram(
                "ztproof_http_request_duration_seconds",
                "HTTP request handling latency in seconds.",
                ["service", "method", "route"],
                buckets=(0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 15.0),
                registry=self._prom_registry,
            )
            self._c_security_events = Counter(
                "ztproof_security_events_total",
                "Security boundary checks, rejections, and zero-trust policy detections.",
                ["service", "event_type", "severity"],
                registry=self._prom_registry,
            )
            self._g_service_info = Gauge(
                "ztproof_service_info",
                "Static service metadata gauge (always 1).",
                ["service", "execution_mode", "sandbox_mode"],
                registry=self._prom_registry,
            )

    @staticmethod
    def _resolve_trace_log_path() -> Path | None:
        raw = (os.environ.get("ZTPROOF_TRACE_LOG") or "").strip()
        if not raw:
            return None
        return Path(raw)

    def set_service_info(self, *, execution_mode: str, sandbox_mode: str) -> None:
        labels = {"service": self.service, "execution_mode": execution_mode, "sandbox_mode": sandbox_mode}
        with self._lock:
            self._gauges[("ztproof_service_info", tuple(sorted(labels.items())))] = 1.0
        if HAS_PROMETHEUS_CLIENT:
            self._g_service_info.labels(**labels).set(1.0)

    def _inc_counter(self, name: str, labels: dict[str, str], amount: float = 1.0) -> None:
        key = (name, tuple(sorted((k, str(v)) for k, v in labels.items())))
        with self._lock:
            self._counters[key] = self._counters.get(key, 0.0) + amount

    def _set_gauge(self, name: str, labels: dict[str, str], value: float) -> None:
        key = (name, tuple(sorted((k, str(v)) for k, v in labels.items())))
        with self._lock:
            self._gauges[key] = value

    def _observe_hist(self, name: str, labels: dict[str, str], value: float) -> None:
        key = (name, tuple(sorted((k, str(v)) for k, v in labels.items())))
        with self._lock:
            bucket = self._histograms.setdefault(key, [])
            bucket.append(value)
            if len(bucket) > 500:
                del bucket[:250]

    def record_llm_usage(
        self,
        *,
        provider: str,
        model: str,
        operation: str,
        input_tokens: int,
        output_tokens: int,
        thinking_tokens: int = 0,
        duration_seconds: float = 0.0,
        status: str = "ok",
        trace_id: str | None = None,
        extra: dict[str, Any] | None = None,
    ) -> float:
        in_tok = max(0, int(input_tokens or 0))
        out_tok = max(0, int(output_tokens or 0))
        think_tok = max(0, int(thinking_tokens or 0))
        total_tok = in_tok + out_tok + think_tok
        cost_usd = estimate_cost_usd(model, in_tok, out_tok, think_tok)

        for direction, count in (
            ("input", in_tok),
            ("output", out_tok),
            ("thinking", think_tok),
            ("total", total_tok),
        ):
            if count > 0:
                lbl = {"provider": provider, "model": model, "operation": operation, "direction": direction}
                self._inc_counter("ztproof_llm_tokens_total", lbl, float(count))
                if HAS_PROMETHEUS_CLIENT:
                    self._c_llm_tokens.labels(**lbl).inc(count)

        req_lbl = {"provider": provider, "model": model, "operation": operation, "status": status}
        self._inc_counter("ztproof_llm_requests_total", req_lbl, 1.0)
        if HAS_PROMETHEUS_CLIENT:
            self._c_llm_requests.labels(**req_lbl).inc()

        dur_lbl = {"provider": provider, "model": model, "operation": operation}
        if duration_seconds >= 0:
            self._observe_hist("ztproof_llm_request_duration_seconds", dur_lbl, duration_seconds)
            if HAS_PROMETHEUS_CLIENT:
                self._h_llm_duration.labels(**dur_lbl).observe(duration_seconds)

        if cost_usd > 0:
            self._inc_counter("ztproof_llm_estimated_cost_usd_total", dur_lbl, cost_usd)
            if HAS_PROMETHEUS_CLIENT:
                self._c_llm_cost.labels(**dur_lbl).inc(cost_usd)

        attrs = {
            "provider": provider,
            "model": model,
            "operation": operation,
            "input_tokens": in_tok,
            "output_tokens": out_tok,
            "thinking_tokens": think_tok,
            "total_tokens": total_tok,
            "estimated_cost_usd": cost_usd,
            **(extra or {}),
        }
        self.record_span(
            operation=f"llm.{operation}",
            category="llm",
            status="ok" if status == "ok" else "error",
            duration_ms=round(duration_seconds * 1000.0, 2),
            trace_id=trace_id,
            attributes=attrs,
        )
        return cost_usd

    def record_gate_verdict(
        self,
        *,
        problem: str,
        step: str,
        outcome: str,
        stages: list[dict[str, Any]],
        trace_id: str | None = None,
    ) -> None:
        lbl = {"outcome": outcome, "problem": problem}
        self._inc_counter("ztproof_gate_verdicts_total", lbl, 1.0)
        if HAS_PROMETHEUS_CLIENT:
            self._c_gate_verdicts.labels(**lbl).inc()

        total_seconds = 0.0
        peak_rss = 0.0
        for st in stages:
            stage_name = str(st.get("name") or "unknown")
            passed = "true" if st.get("passed") else "false"
            secs = float(st.get("seconds") or 0.0)
            rss = float(st.get("max_rss_mb") or 0.0)
            total_seconds += secs
            peak_rss = max(peak_rss, rss)

            s_lbl = {"stage": stage_name, "passed": passed}
            self._observe_hist("ztproof_gate_stage_duration_seconds", s_lbl, secs)
            if HAS_PROMETHEUS_CLIENT:
                self._h_gate_stage_duration.labels(**s_lbl).observe(secs)
            if rss > 0:
                r_lbl = {"stage": stage_name}
                self._observe_hist("ztproof_gate_stage_max_rss_mb", r_lbl, rss)
                if HAS_PROMETHEUS_CLIENT:
                    self._h_gate_stage_rss.labels(**r_lbl).observe(rss)

        if outcome in {"forbidden_axiom", "redefinition", "budget_override", "kernel_replay_failed"}:
            self.record_security_event(
                event_type=f"gate_{outcome}",
                severity="warning" if outcome != "kernel_replay_failed" else "critical",
                detail=f"{problem}/{step} rejected with {outcome}",
                trace_id=trace_id,
            )

        self.record_span(
            operation="gate.check_attempt",
            category="gate",
            status="ok" if outcome == "accepted" else "denied",
            duration_ms=round(total_seconds * 1000.0, 2),
            trace_id=trace_id,
            attributes={
                "problem": problem,
                "step": step,
                "outcome": outcome,
                "stage_count": len(stages),
                "peak_rss_mb": round(peak_rss, 1),
            },
        )

    def record_lake_job_start(self) -> None:
        lbl = {"service": self.service}
        with self._lock:
            key = ("ztproof_lake_jobs_active", tuple(sorted(lbl.items())))
            self._gauges[key] = self._gauges.get(key, 0.0) + 1.0
        if HAS_PROMETHEUS_CLIENT:
            self._g_lake_jobs_active.labels(**lbl).inc()

    def record_lake_job_finish(
        self,
        *,
        action: str,
        status: str,
        duration_seconds: float,
        execution_mode: str = "local",
        exit_code: int | None = None,
        trace_id: str | None = None,
    ) -> None:
        lbl = {"service": self.service}
        with self._lock:
            key = ("ztproof_lake_jobs_active", tuple(sorted(lbl.items())))
            self._gauges[key] = max(0.0, self._gauges.get(key, 1.0) - 1.0)
        if HAS_PROMETHEUS_CLIENT:
            self._g_lake_jobs_active.labels(**lbl).dec()

        c_lbl = {"action": action, "status": status, "execution_mode": execution_mode}
        self._inc_counter("ztproof_lake_jobs_total", c_lbl, 1.0)
        if HAS_PROMETHEUS_CLIENT:
            self._c_lake_jobs.labels(**c_lbl).inc()

        h_lbl = {"action": action, "execution_mode": execution_mode}
        self._observe_hist("ztproof_lake_job_duration_seconds", h_lbl, max(0.0, duration_seconds))
        if HAS_PROMETHEUS_CLIENT:
            self._h_lake_job_duration.labels(**h_lbl).observe(max(0.0, duration_seconds))

        self.record_span(
            operation=f"lake.{action}",
            category="lake",
            status="ok" if status == "succeeded" else "error",
            duration_ms=round(max(0.0, duration_seconds) * 1000.0, 2),
            trace_id=trace_id,
            attributes={
                "action": action,
                "job_status": status,
                "execution_mode": execution_mode,
                "exit_code": exit_code,
            },
        )

    def record_http_request(
        self,
        *,
        method: str,
        route: str,
        status_code: int,
        duration_seconds: float,
        trace_id: str | None = None,
    ) -> None:
        c_lbl = {"service": self.service, "method": method, "route": route, "status": str(status_code)}
        self._inc_counter("ztproof_http_requests_total", c_lbl, 1.0)
        if HAS_PROMETHEUS_CLIENT:
            self._c_http_requests.labels(**c_lbl).inc()

        h_lbl = {"service": self.service, "method": method, "route": route}
        self._observe_hist("ztproof_http_request_duration_seconds", h_lbl, max(0.0, duration_seconds))
        if HAS_PROMETHEUS_CLIENT:
            self._h_http_duration.labels(**h_lbl).observe(max(0.0, duration_seconds))

        # Avoid noisy trace floods from Prometheus scrape loops or job polling
        if route not in {"/metrics", "/healthz", "/api/jobs", "/api/jobs/<job_id>"}:
            self.record_span(
                operation=f"{method} {route}",
                category="http",
                status="ok" if status_code < 400 else ("denied" if status_code in {401, 403} else "error"),
                duration_ms=round(max(0.0, duration_seconds) * 1000.0, 2),
                trace_id=trace_id,
                attributes={"method": method, "route": route, "status_code": status_code},
            )

    def record_security_event(
        self,
        *,
        event_type: str,
        severity: str = "warning",
        detail: str = "",
        trace_id: str | None = None,
        attributes: dict[str, Any] | None = None,
    ) -> None:
        lbl = {"service": self.service, "event_type": event_type, "severity": severity}
        self._inc_counter("ztproof_security_events_total", lbl, 1.0)
        if HAS_PROMETHEUS_CLIENT:
            self._c_security_events.labels(**lbl).inc()

        self.record_span(
            operation=f"security.{event_type}",
            category="security",
            status="denied" if severity in {"warning", "critical"} else "ok",
            duration_ms=0.0,
            trace_id=trace_id,
            attributes={"event_type": event_type, "severity": severity, "detail": detail, **(attributes or {})},
        )

    def record_span(
        self,
        *,
        operation: str,
        category: str,
        status: str,
        duration_ms: float,
        trace_id: str | None = None,
        parent_span_id: str | None = None,
        attributes: dict[str, Any] | None = None,
    ) -> TraceSpan:
        span = TraceSpan(
            trace_id=(trace_id or uuid.uuid4().hex)[:32],
            span_id=uuid.uuid4().hex[:16],
            parent_span_id=parent_span_id,
            service=self.service,
            operation=operation,
            category=category,
            status=status,
            started_at=time.time(),
            duration_ms=round(max(0.0, duration_ms), 2),
            attributes=_sanitize_attributes(attributes),
        )
        with self._lock:
            self._spans.appendleft(span)
            log_path = self._trace_log_path
        if log_path is not None:
            try:
                log_path.parent.mkdir(parents=True, exist_ok=True)
                with log_path.open("a", encoding="utf-8") as fh:
                    fh.write(json.dumps(span.to_dict(), ensure_ascii=False) + "\n")
            except OSError:
                pass
        return span

    @contextlib.contextmanager
    def trace_span(
        self,
        operation: str,
        *,
        category: str = "performance",
        trace_id: str | None = None,
        parent_span_id: str | None = None,
        attributes: dict[str, Any] | None = None,
    ) -> Iterator[dict[str, Any]]:
        bag: dict[str, Any] = dict(attributes or {})
        start = time.monotonic()
        status = "ok"
        try:
            yield bag
        except Exception as exc:
            status = "error"
            bag["error"] = str(exc)
            raise
        finally:
            dur_ms = (time.monotonic() - start) * 1000.0
            self.record_span(
                operation=operation,
                category=category,
                status=status,
                duration_ms=dur_ms,
                trace_id=trace_id,
                parent_span_id=parent_span_id,
                attributes=bag,
            )

    def list_traces(self, limit: int = 100, category: str | None = None) -> list[dict[str, Any]]:
        with self._lock:
            spans = list(self._spans)
        if category and category != "all":
            spans = [s for s in spans if s.category == category]
        return [s.to_dict() for s in spans[: max(1, min(limit, 250))]]

    def summary(self) -> dict[str, Any]:
        with self._lock:
            counters = dict(self._counters)
            gauges = dict(self._gauges)
            spans = list(self._spans)

        tokens_by_dir: dict[str, int] = {"input": 0, "output": 0, "thinking": 0, "total": 0}
        cost_usd = 0.0
        llm_requests = 0
        security_events = 0
        verdicts: dict[str, int] = {}
        lake_jobs = 0

        for (name, raw_labels), val in counters.items():
            labels = dict(raw_labels)
            if name == "ztproof_llm_tokens_total":
                d = labels.get("direction", "total")
                if d in tokens_by_dir:
                    tokens_by_dir[d] += int(val)
            elif name == "ztproof_llm_estimated_cost_usd_total":
                cost_usd += float(val)
            elif name == "ztproof_llm_requests_total":
                llm_requests += int(val)
            elif name == "ztproof_security_events_total":
                security_events += int(val)
            elif name == "ztproof_gate_verdicts_total":
                out = labels.get("outcome", "unknown")
                verdicts[out] = verdicts.get(out, 0) + int(val)
            elif name == "ztproof_lake_jobs_total":
                lake_jobs += int(val)

        active_jobs = sum(
            int(v) for (name, _), v in gauges.items() if name == "ztproof_lake_jobs_active"
        )
        return {
            "service": self.service,
            "prometheus_client_installed": HAS_PROMETHEUS_CLIENT,
            "tokens": tokens_by_dir,
            "estimated_cost_usd": round(cost_usd, 6),
            "llm_requests": llm_requests,
            "lake_jobs_total": lake_jobs,
            "lake_jobs_active": active_jobs,
            "gate_verdicts": verdicts,
            "security_events_total": security_events,
            "recent_trace_count": len(spans),
        }

    def render_prometheus(self) -> tuple[bytes, str]:
        """Render all metrics in Prometheus text exposition format."""
        if HAS_PROMETHEUS_CLIENT:
            return generate_latest(self._prom_registry), CONTENT_TYPE_LATEST

        lines: list[str] = []
        with self._lock:
            counters = dict(self._counters)
            gauges = dict(self._gauges)
            histograms = {k: list(v) for k, v in self._histograms.items()}

        seen_headers: set[str] = set()
        for (name, raw_labels), val in sorted(counters.items()):
            if name not in seen_headers:
                lines.append(f"# TYPE {name} counter")
                seen_headers.add(name)
            lines.append(f"{name}{_format_labels(dict(raw_labels))} {val}")

        for (name, raw_labels), val in sorted(gauges.items()):
            if name not in seen_headers:
                lines.append(f"# TYPE {name} gauge")
                seen_headers.add(name)
            lines.append(f"{name}{_format_labels(dict(raw_labels))} {val}")

        for (name, raw_labels), samples in sorted(histograms.items()):
            if name not in seen_headers:
                lines.append(f"# TYPE {name} summary")
                seen_headers.add(name)
            lbl = _format_labels(dict(raw_labels))
            lines.append(f"{name}_count{lbl} {len(samples)}")
            lines.append(f"{name}_sum{lbl} {round(sum(samples), 6)}")

        body = ("\n".join(lines) + "\n").encode("utf-8")
        return body, CONTENT_TYPE_LATEST


# Default process-wide registry (overridable in tests or worker processes).
DEFAULT_TELEMETRY = TelemetryRegistry(service=os.environ.get("ZTPROOF_SERVICE_NAME", "flask-web"))
