"""Tests for Prometheus telemetry, performance/security traces, lean-worker auth, and Docker/Grafana configs."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
import yaml

from ztproof.lean import REPO_ROOT
from ztproof.telemetry import TelemetryRegistry, estimate_cost_usd


def test_telemetry_tokens_prometheus_and_redaction():
    obs = TelemetryRegistry(service="test-service")
    cost = obs.record_llm_usage(
        provider="google",
        model="gemini-4-hydrogen",
        operation="autoformalise",
        input_tokens=1000,
        output_tokens=500,
        thinking_tokens=200,
        duration_seconds=3.4,
        status="ok",
        extra={"api_key": "secret-should-redact", "problem": "demo"},
    )
    assert cost > 0
    assert cost == estimate_cost_usd("gemini-4-hydrogen", 1000, 500, 200)

    obs.record_gate_verdict(
        problem="golden-core",
        step="sum_odds",
        outcome="forbidden_axiom",
        stages=[{"name": "compile", "passed": True, "seconds": 1.2, "max_rss_mb": 180.5}],
    )

    summary = obs.summary()
    assert summary["tokens"]["input"] == 1000
    assert summary["tokens"]["output"] == 500
    assert summary["tokens"]["thinking"] == 200
    assert summary["tokens"]["total"] == 1700
    assert summary["security_events_total"] >= 1
    assert summary["gate_verdicts"]["forbidden_axiom"] == 1

    traces = obs.list_traces(limit=10)
    llm_span = next(t for t in traces if t["category"] == "llm")
    assert llm_span["attributes"]["api_key"] == "[redacted]"
    assert llm_span["attributes"]["problem"] == "demo"

    prom_bytes, content_type = obs.render_prometheus()
    prom_text = prom_bytes.decode("utf-8")
    assert "text/plain" in content_type
    assert "ztproof_llm_tokens_total" in prom_text
    assert "ztproof_gate_verdicts_total" in prom_text
    assert "ztproof_security_events_total" in prom_text


def test_lean_worker_bearer_auth_and_path_confinement():
    flask = pytest.importorskip("flask")
    assert flask is not None
    from ztproof.lean_worker import create_worker_app

    obs = TelemetryRegistry(service="lean-worker-test")
    app = create_worker_app(REPO_ROOT, worker_token="super-secret-worker-token", telemetry=obs)
    client = app.test_client()

    # Health and metrics do not require worker bearer auth
    assert client.get("/healthz").status_code == 200
    assert client.get("/metrics").status_code == 200

    # Control endpoints reject missing or invalid bearer tokens
    r_missing = client.get("/v1/status")
    assert r_missing.status_code == 401
    r_wrong = client.get("/v1/status", headers={"Authorization": "Bearer wrong"})
    assert r_wrong.status_code == 401

    # Valid token succeeds and propagates X-Trace-Id
    r_ok = client.get(
        "/v1/status",
        headers={"Authorization": "Bearer super-secret-worker-token", "X-Trace-Id": "trace-abc-12345"},
    )
    assert r_ok.status_code == 200
    assert r_ok.headers.get("X-Trace-Id") == "trace-abc-12345"

    # Path traversal is blocked and recorded as a security event
    r_trav = client.post(
        "/v1/gate/check",
        headers={"Authorization": "Bearer super-secret-worker-token"},
        json={"problem": "../etc", "step": "main", "code": "theorem x : True := trivial"},
    )
    assert r_trav.status_code == 400
    assert obs.summary()["security_events_total"] >= 3  # 2 auth rejects + 1 traversal block


def test_flask_metrics_and_path_confinement():
    pytest.importorskip("flask")
    from ztproof.web import create_app

    obs = TelemetryRegistry(service="flask-test")
    app = create_app(REPO_ROOT, worker_url="", telemetry=obs)
    client = app.test_client()

    assert client.get("/healthz").status_code == 200
    m = client.get("/metrics")
    assert m.status_code == 200
    assert b"ztproof_service_info" in m.data

    r_trav = client.post("/api/prompt", json={"problem": "../../etc", "step": "main"})
    assert r_trav.status_code == 400
    assert obs.summary()["security_events_total"] >= 1


def test_docker_and_observability_configs_are_valid():
    compose = yaml.safe_load((REPO_ROOT / "docker-compose.yml").read_text(encoding="utf-8"))
    assert compose["networks"]["ztproof-internal"]["internal"] is True
    worker_svc = compose["services"]["lean-worker"]
    assert worker_svc["networks"] == ["ztproof-internal"]
    assert worker_svc["read_only"] is True
    assert "ALL" in worker_svc["cap_drop"]
    assert "GEMINI_API_KEY" not in worker_svc["environment"]
    assert "ANTHROPIC_API_KEY" not in worker_svc["environment"]

    prom = yaml.safe_load((REPO_ROOT / "observability/prometheus/prometheus.yml").read_text(encoding="utf-8"))
    job_names = {j["job_name"] for j in prom["scrape_configs"]}
    assert {"ztproof-flask-web", "ztproof-lean-worker", "ztproof-web-ui"}.issubset(job_names)

    alerts = yaml.safe_load((REPO_ROOT / "observability/prometheus/alerts.yml").read_text(encoding="utf-8"))
    assert len(alerts["groups"]) >= 2

    dashboard = json.loads(
        (REPO_ROOT / "observability/grafana/dashboards/ztproof-overview.json").read_text(encoding="utf-8")
    )
    assert dashboard["uid"] == "ztproof-observability-overview"
    assert len(dashboard["panels"]) >= 8
