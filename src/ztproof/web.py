"""Flask web interface for managing Lean 4 Lake builds and ztproof workflows.

Supports two execution topologies seamlessly:
1. Containerized multi-service mode (`ZTPROOF_LEAN_WORKER_URL` set, e.g.
   `http://lean-worker:5100` in Docker Compose): Flask stays lightweight with
   no local Lean binaries and delegates all `lake`, `lean`, and 5-stage gate
   work over the internal Docker network to the air-gapped `elan`/`lake`
   worker container authenticated via `ZTPROOF_WORKER_TOKEN`.
2. Local standalone mode (default when `ZTPROOF_LEAN_WORKER_URL` is unset):
   runs allowlisted Lake and ztproof subprocesses locally with a stripped
   environment free of LLM API keys.

Also exposes Prometheus `/metrics`, `/healthz`, `/api/metrics/summary`, and
`/api/traces` with W3C-style `X-Trace-Id` propagation.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import tomllib
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from flask import Flask, Response, g, jsonify, render_template_string, request

from . import __version__, autoformalise, canary, gate, lean, solutions
from .lean import REPO_ROOT
from .lean_worker import REMOTE_WORKER_ACTIONS, RemoteLeanWorkerClient
from .pipeline import BATCHES_DIR, PROBLEMS_DIR
from .problem import ProblemError, load_all, load_batches, load_problem
from .prompt import build_prompt
from .telemetry import DEFAULT_TELEMETRY, TelemetryRegistry

_TARGET_RE = re.compile(r"^[A-Za-z0-9_./:-]{1,120}$")
_TRACE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
_SAFE_ENV_KEYS = ("PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "USER", "ELAN_HOME")


def _sanitized_env() -> dict[str, str]:
    """Subprocess environment stripped of secrets (no ANTHROPIC_API_KEY, GEMINI_API_KEY, etc.)."""
    return {k: os.environ[k] for k in _SAFE_ENV_KEYS if k in os.environ}


def _resolve_problem_dir(repo_root: Path, pid: str) -> Path | None:
    """Strictly confine problem directory lookups inside `<repo_root>/problems`."""
    if not pid or "/" in pid or "\\" in pid or ".." in pid:
        return None
    base = (repo_root / "problems").resolve()
    candidate = (base / pid).resolve()
    if candidate.parent != base:
        return None
    return candidate


@dataclass
class Job:
    id: str
    action: str
    label: str
    command: list[str]
    trace_id: str = field(default_factory=lambda: uuid.uuid4().hex)
    status: str = "running"  # running | succeeded | failed | cancelled
    started_at: float = field(default_factory=time.time)
    finished_at: float | None = None
    exit_code: int | None = None
    lines: list[str] = field(default_factory=list)
    _proc: subprocess.Popen[str] | None = field(default=None, repr=False)

    def to_dict(self) -> dict[str, Any]:
        end = self.finished_at if self.finished_at is not None else time.time()
        return {
            "id": self.id,
            "action": self.action,
            "label": self.label,
            "command": " ".join(self.command),
            "status": self.status,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "duration_seconds": round(max(0.0, end - self.started_at), 2),
            "exit_code": self.exit_code,
            "output": "".join(self.lines),
            "execution_mode": "local",
            "trace_id": self.trace_id,
        }


class JobManager:
    """Thread-safe manager for allowlisted background Lake / ztproof commands."""

    def __init__(
        self,
        repo_root: Path = REPO_ROOT,
        max_jobs: int = 40,
        telemetry: TelemetryRegistry | None = None,
    ) -> None:
        self.repo_root = repo_root
        self.max_jobs = max_jobs
        self.telemetry = telemetry or DEFAULT_TELEMETRY
        self._lock = threading.Lock()
        self._jobs: dict[str, Job] = {}
        self._order: list[str] = []

    def build_command(self, action: str, target: str = "", only: str = "") -> tuple[str, list[str]]:
        if target and not _TARGET_RE.match(target):
            self.telemetry.record_security_event(
                event_type="invalid_target",
                severity="warning",
                detail=f"Rejected target argument for action={action}",
            )
            raise ValueError("Invalid target name; use alphanumeric characters, dots, dashes, or underscores.")
        if only and not _TARGET_RE.match(only):
            self.telemetry.record_security_event(
                event_type="invalid_filter",
                severity="warning",
                detail=f"Rejected filter argument for action={action}",
            )
            raise ValueError("Invalid filter value.")

        py = sys.executable
        if action == "lake_build":
            cmd = ["lake", "build"] + ([target] if target else [])
            return (f"lake build {target}".strip(), cmd)
        if action == "lake_cache_get":
            return ("lake exe cache get", ["lake", "exe", "cache", "get"])
        if action == "lake_update":
            return ("lake update", ["lake", "update"])
        if action == "lake_clean":
            return ("lake clean", ["lake", "clean"])
        if action == "lake_env":
            return ("lake env printenv LEAN_PATH", ["lake", "env", "printenv", "LEAN_PATH"])
        if action == "lean_version":
            return ("lean --version", ["lean", "--version"])
        if action == "ztproof_check":
            return ("ztproof check", [py, "-m", "ztproof.cli", "check"])
        if action == "ztproof_canaries":
            cmd = [py, "-m", "ztproof.cli", "canaries"] + (["--only", only] if only else [])
            return (f"ztproof canaries {('--only ' + only) if only else ''}".strip(), cmd)
        if action == "ztproof_golden":
            return ("ztproof golden", [py, "-m", "ztproof.cli", "golden"])
        if action == "ztproof_solutions":
            cmd = [py, "-m", "ztproof.cli", "solutions"] + (["--only", only] if only else [])
            return (f"ztproof solutions {('--only ' + only) if only else ''}".strip(), cmd)
        if action == "ztproof_recheck":
            return ("ztproof recheck", [py, "-m", "ztproof.cli", "recheck"])
        if action == "pytest":
            return ("pytest -q", [py, "-m", "pytest", "-q"])
        raise ValueError(f"Unknown action: {action!r}")

    def start(self, action: str, target: str = "", only: str = "", trace_id: str | None = None) -> Job:
        label, command = self.build_command(action, target=target, only=only)
        job = Job(
            id=uuid.uuid4().hex[:10],
            action=action,
            label=label,
            command=command,
            trace_id=trace_id or uuid.uuid4().hex,
        )
        with self._lock:
            self._jobs[job.id] = job
            self._order.insert(0, job.id)
            while len(self._order) > self.max_jobs:
                old_id = self._order.pop()
                self._jobs.pop(old_id, None)

        self.telemetry.record_lake_job_start()
        thread = threading.Thread(target=self._run, args=(job,), daemon=True)
        thread.start()
        return job

    def _run(self, job: Job) -> None:
        env = _sanitized_env()
        src_dir = str(self.repo_root / "src")
        env["PYTHONPATH"] = f"{src_dir}{os.pathsep}{env.get('PYTHONPATH', '')}".rstrip(os.pathsep)
        start = time.monotonic()

        try:
            proc = subprocess.Popen(
                job.command,
                cwd=self.repo_root,
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                bufsize=1,
                start_new_session=True,
            )
            with self._lock:
                job._proc = proc

            assert proc.stdout is not None
            for line in proc.stdout:
                with self._lock:
                    job.lines.append(line)
                    if len(job.lines) > 4000:
                        job.lines = job.lines[-4000:]

            rc = proc.wait()
            with self._lock:
                job.exit_code = rc
                job.finished_at = time.time()
                if job.status != "cancelled":
                    job.status = "succeeded" if rc == 0 else "failed"
        except FileNotFoundError as exc:
            with self._lock:
                job.lines.append(
                    f"Executable not found: {exc.filename}\n"
                    "Ensure elan / Lean 4 (lake, lean) is installed and on PATH, "
                    "or point ZTPROOF_LEAN_WORKER_URL at the Docker lean-worker container.\n"
                )
                job.exit_code = 127
                job.finished_at = time.time()
                job.status = "failed"
        except Exception as exc:  # pragma: no cover - defensive guard
            with self._lock:
                job.lines.append(f"Runner error: {exc}\n")
                job.exit_code = 1
                job.finished_at = time.time()
                job.status = "failed"
        finally:
            self.telemetry.record_lake_job_finish(
                action=job.action,
                status=job.status,
                duration_seconds=time.monotonic() - start,
                execution_mode="local",
                exit_code=job.exit_code,
                trace_id=job.trace_id,
            )

    def list_jobs(self) -> list[dict[str, Any]]:
        with self._lock:
            return [self._jobs[jid].to_dict() for jid in self._order if jid in self._jobs]

    def get_job(self, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            job = self._jobs.get(job_id)
            return job.to_dict() if job else None

    def cancel(self, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                return None
            if job.status == "running" and job._proc is not None:
                job.status = "cancelled"
                job.finished_at = time.time()
                job.lines.append("\n[Cancelled by user]\n")
                try:
                    os.killpg(job._proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            return job.to_dict()


def _toolchain_status(
    repo_root: Path,
    worker: RemoteLeanWorkerClient | None = None,
    *,
    trace_id: str | None = None,
) -> dict[str, Any]:
    if worker is not None:
        code, payload = worker.status(trace_id=trace_id)
        if code == 200 and isinstance(payload.get("toolchain"), dict):
            tc = dict(payload["toolchain"])
            tc["worker_connected"] = True
            tc["worker_url"] = worker.base_url
            return tc

    toolchain_file = repo_root / "lean-toolchain"
    pinned = toolchain_file.read_text(encoding="utf-8").strip() if toolchain_file.is_file() else ""
    lake_path = shutil.which("lake")
    lean_path = shutil.which("lean")
    elan_path = shutil.which("elan")

    installed_lean = None
    if lean_path:
        res = subprocess.run([lean_path, "--version"], cwd=repo_root, capture_output=True, text=True, check=False)
        if res.returncode == 0:
            installed_lean = res.stdout.strip()

    lake_dir = repo_root / ".lake"
    return {
        "pinned_toolchain": pinned,
        "lake_bin": lake_path,
        "lean_bin": lean_path,
        "elan_bin": elan_path,
        "installed_lean_version": installed_lean,
        "lake_cache_present": (lake_dir / "packages").is_dir(),
        "python_version": f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}",
        "ztproof_version": __version__,
        "execution_mode": "remote_worker_unreachable" if worker is not None else "local",
        "worker_connected": False,
        "worker_url": worker.base_url if worker is not None else None,
    }


_STANDALONE_HTML = """<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>ztproof — Flask Lake Manager</title>
  <style>
    :root { --bg:#f8fafc; --card:#fff; --border:#e2e8f0; --ink:#0f172a; --muted:#475569; --accent:#2563eb; }
    * { box-sizing: border-box; }
    body { margin:0; font-family: system-ui, -apple-system, sans-serif; background:var(--bg); color:var(--ink); }
    header { display:flex; align-items:center; justify-content:space-between; padding:14px 24px; background:var(--card); border-bottom:1px solid var(--border); }
    main { max-width:1200px; margin:24px auto; padding:0 24px; display:grid; gap:20px; }
    .grid { display:grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap:12px; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:18px; }
    h1 { font-size:18px; margin:0; } h2 { font-size:15px; margin:0 0 12px; }
    .actions { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
    button { padding:8px 14px; border-radius:7px; border:1px solid var(--border); background:#fff; color:var(--ink); font-weight:500; cursor:pointer; }
    button.primary { background:var(--accent); color:#fff; border-color:var(--accent); }
    input, textarea, select { width:100%; padding:8px 10px; border:1px solid var(--border); border-radius:7px; font-family:ui-monospace, monospace; font-size:13px; }
    pre { background:#0f172a; color:#e2e8f0; padding:14px; border-radius:8px; overflow:auto; max-height:360px; font-size:12.5px; line-height:1.5; margin:0; }
    .muted { color:var(--muted); font-size:13px; }
    a { color:var(--accent); text-decoration:none; }
  </style>
</head>
<body>
  <header>
    <h1>ztproof &middot; Flask Lake &amp; Verification Manager</h1>
    <div class="muted">
      Toolchain: <strong id="tc">loading...</strong> &middot;
      Mode: <strong id="mode">...</strong> &middot;
      <a href="/metrics">Prometheus /metrics</a>
    </div>
  </header>
  <main>
    <section class="card">
      <h2>Lake &amp; Toolchain Commands</h2>
      <div class="actions">
        <input id="target" placeholder="Optional Lake target (e.g. Mathlib)" style="max-width:260px" />
        <button class="primary" onclick="runJob('lake_build')">lake build</button>
        <button onclick="runJob('lake_cache_get')">lake exe cache get</button>
        <button onclick="runJob('lake_update')">lake update</button>
        <button onclick="runJob('lake_clean')">lake clean</button>
        <button onclick="runJob('lean_version')">lean --version</button>
        <button onclick="runJob('ztproof_canaries')">ztproof canaries</button>
        <button onclick="runJob('ztproof_check')">ztproof check</button>
        <button onclick="runJob('ztproof_golden')">ztproof golden</button>
        <button onclick="runJob('ztproof_solutions')">ztproof solutions</button>
      </div>
    </section>
    <section class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
        <h2 style="margin:0">Live Command Output <span id="job-status" class="muted"></span></h2>
        <button id="cancel-btn" onclick="cancelActive()" style="display:none">Cancel Running Job</button>
      </div>
      <pre id="log">Select a Lake or ztproof command above to begin.</pre>
    </section>
    <section class="card">
      <h2>lakefile.toml &amp; lean-toolchain</h2>
      <div class="grid">
        <div>
          <div class="muted" style="margin-bottom:6px">lakefile.toml</div>
          <textarea id="lakefile" rows="10"></textarea>
        </div>
        <div>
          <div class="muted" style="margin-bottom:6px">lean-toolchain</div>
          <input id="toolchain" />
          <div style="margin-top:12px"><button class="primary" onclick="saveLakeConfig()">Save Config</button> <span id="save-msg" class="muted"></span></div>
        </div>
      </div>
    </section>
  </main>
  <script>
    let activeJobId = null;
    async function loadInit() {
      const ov = await (await fetch('/api/overview')).json();
      document.getElementById('tc').textContent = ov.toolchain.pinned_toolchain || 'unset';
      document.getElementById('mode').textContent = ov.toolchain.execution_mode || 'local';
      const cfg = await (await fetch('/api/lake/config')).json();
      document.getElementById('lakefile').value = cfg.lakefile_toml;
      document.getElementById('toolchain').value = cfg.lean_toolchain;
    }
    async function runJob(action) {
      const target = document.getElementById('target').value.trim();
      const res = await fetch('/api/jobs', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({ action, target })
      });
      const data = await res.json();
      if (!res.ok) { document.getElementById('log').textContent = data.error || 'Failed to start job'; return; }
      activeJobId = data.id;
      pollJob();
    }
    async function pollJob() {
      if (!activeJobId) return;
      const job = await (await fetch('/api/jobs/' + activeJobId)).json();
      document.getElementById('job-status').textContent = '— ' + job.label + ' (' + job.status + ', ' + job.duration_seconds + 's)';
      document.getElementById('log').textContent = job.output || '(running...)';
      document.getElementById('cancel-btn').style.display = job.status === 'running' ? 'inline-block' : 'none';
      if (job.status === 'running') setTimeout(pollJob, 500);
    }
    async function cancelActive() {
      if (!activeJobId) return;
      await fetch('/api/jobs/' + activeJobId + '/cancel', { method: 'POST' });
      pollJob();
    }
    async function saveLakeConfig() {
      const res = await fetch('/api/lake/config', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          lakefile_toml: document.getElementById('lakefile').value,
          lean_toolchain: document.getElementById('toolchain').value
        })
      });
      const data = await res.json();
      document.getElementById('save-msg').textContent = res.ok ? 'Saved.' : (data.error || 'Error');
    }
    loadInit();
  </script>
</body>
</html>
"""


def create_app(
    repo_root: Path = REPO_ROOT,
    *,
    worker_url: str | None = None,
    worker_token: str | None = None,
    telemetry: TelemetryRegistry | None = None,
) -> Flask:
    """Create and configure the ztproof Flask management application."""
    app = Flask(__name__)
    obs = telemetry or DEFAULT_TELEMETRY
    resolved_worker_url = (
        worker_url if worker_url is not None else (os.environ.get("ZTPROOF_LEAN_WORKER_URL") or "")
    ).strip()
    resolved_worker_token = (
        worker_token if worker_token is not None else (os.environ.get("ZTPROOF_WORKER_TOKEN") or "")
    ).strip()
    worker = RemoteLeanWorkerClient(resolved_worker_url, token=resolved_worker_token) if resolved_worker_url else None

    obs.set_service_info(
        execution_mode="remote_lean_worker" if worker is not None else "local",
        sandbox_mode=(os.environ.get("ZTPROOF_SANDBOX") or "auto").strip().lower(),
    )
    jobs = JobManager(repo_root=repo_root, telemetry=obs)

    @app.before_request
    def _before_request() -> None:
        g.start_time = time.monotonic()
        raw_tid = (request.headers.get("X-Trace-Id") or "").strip()
        g.trace_id = raw_tid if (raw_tid and _TRACE_ID_RE.match(raw_tid)) else uuid.uuid4().hex

    @app.after_request
    def _after_request(response: Response) -> Response:
        dur = time.monotonic() - getattr(g, "start_time", time.monotonic())
        route = request.url_rule.rule if request.url_rule else request.path
        trace_id = getattr(g, "trace_id", None)
        obs.record_http_request(
            method=request.method,
            route=route,
            status_code=response.status_code,
            duration_seconds=dur,
            trace_id=trace_id,
        )
        if trace_id:
            response.headers["X-Trace-Id"] = trace_id
        return response

    @app.get("/healthz")
    def healthz():
        return jsonify({
            "status": "ok",
            "service": "flask-web",
            "execution_mode": "remote_lean_worker" if worker is not None else "local",
        })

    @app.get("/metrics")
    def metrics():
        payload, content_type = obs.render_prometheus()
        return Response(payload, mimetype=content_type)

    @app.get("/api/metrics/summary")
    def api_metrics_summary():
        data = obs.summary()
        if worker is not None:
            code, w_payload = worker.status(trace_id=g.trace_id)
            data["worker_connected"] = code == 200
            if code == 200:
                data["worker_telemetry"] = w_payload.get("telemetry")
        return jsonify(data)

    @app.get("/api/traces")
    def api_traces():
        limit = min(250, max(1, int(request.args.get("limit", "100"))))
        category = request.args.get("category")
        traces = obs.list_traces(limit=limit, category=category)
        if worker is not None:
            code, w_payload = worker.traces(limit=min(50, limit), trace_id=g.trace_id)
            if code == 200 and isinstance(w_payload.get("traces"), list):
                merged = traces + w_payload["traces"]
                merged.sort(key=lambda item: float(item.get("started_at") or 0.0), reverse=True)
                traces = merged[:limit]
        return jsonify({"traces": traces})

    @app.get("/")
    def index():
        return render_template_string(_STANDALONE_HTML)

    @app.get("/api/overview")
    def api_overview():
        problems = load_all(repo_root / "problems")
        batches = load_batches(repo_root / "batches", {p.id for p in problems})
        canaries_list = canary.load_canaries(problems, root=repo_root / "canaries")
        solutions_list = solutions.load_solutions(problems, root=repo_root / "solutions")
        golden_files = sorted((repo_root / "golden").glob("*/*.lean")) if (repo_root / "golden").is_dir() else []
        manifest_file = repo_root / "lake-manifest.json"
        manifest = json.loads(manifest_file.read_text(encoding="utf-8")) if manifest_file.is_file() else {"packages": []}
        return jsonify({
            "toolchain": _toolchain_status(repo_root, worker, trace_id=g.trace_id),
            "counts": {
                "problems": len(problems),
                "steps": sum(len(p.steps) for p in problems),
                "formalised_steps": sum(1 for p in problems for s in p.steps if s.formalised),
                "batches": len(batches),
                "canaries": len(canaries_list),
                "solutions": len(solutions_list),
                "golden": len(golden_files),
                "lake_packages": len(manifest.get("packages", [])),
            },
        })

    @app.get("/api/lake/config")
    def api_lake_config():
        lakefile = repo_root / "lakefile.toml"
        toolchain = repo_root / "lean-toolchain"
        manifest = repo_root / "lake-manifest.json"
        return jsonify({
            "lakefile_toml": lakefile.read_text(encoding="utf-8") if lakefile.is_file() else "",
            "lean_toolchain": toolchain.read_text(encoding="utf-8").strip() if toolchain.is_file() else "",
            "manifest": json.loads(manifest.read_text(encoding="utf-8")) if manifest.is_file() else {"packages": []},
        })

    @app.post("/api/lake/config")
    def api_save_lake_config():
        body = request.get_json(silent=True) or {}
        lakefile_toml = body.get("lakefile_toml")
        lean_toolchain = body.get("lean_toolchain")
        if lakefile_toml is not None:
            if not isinstance(lakefile_toml, str):
                return jsonify({"error": "lakefile_toml must be a string"}), 400
            try:
                tomllib.loads(lakefile_toml)
            except tomllib.TOMLDecodeError as exc:
                return jsonify({"error": f"Invalid TOML in lakefile.toml: {exc}"}), 400
            (repo_root / "lakefile.toml").write_text(lakefile_toml.rstrip("\n") + "\n", encoding="utf-8")
        if lean_toolchain is not None:
            if not isinstance(lean_toolchain, str) or not lean_toolchain.strip() or "\n" in lean_toolchain.strip():
                return jsonify({"error": "lean_toolchain must be a single non-empty line"}), 400
            (repo_root / "lean-toolchain").write_text(lean_toolchain.strip() + "\n", encoding="utf-8")
        return jsonify({"saved": True, "toolchain": _toolchain_status(repo_root, worker, trace_id=g.trace_id)})

    @app.get("/api/jobs")
    def api_list_jobs():
        combined = jobs.list_jobs()
        if worker is not None:
            code, payload = worker.list_jobs(trace_id=g.trace_id)
            if code == 200 and isinstance(payload.get("jobs"), list):
                combined = payload["jobs"] + combined
                combined.sort(key=lambda j: float(j.get("started_at") or 0.0), reverse=True)
        return jsonify({"jobs": combined[:40]})

    @app.post("/api/jobs")
    def api_start_job():
        body = request.get_json(silent=True) or {}
        action = str(body.get("action") or "").strip()
        target = str(body.get("target") or "").strip()
        only = str(body.get("only") or "").strip()

        if worker is not None and action in REMOTE_WORKER_ACTIONS:
            with obs.trace_span("worker.dispatch_job", category="lake", trace_id=g.trace_id, attributes={"action": action}):
                code, payload = worker.start_job(action, target=target, only=only, trace_id=g.trace_id)
            return jsonify(payload), code

        try:
            job = jobs.start(action, target=target, only=only, trace_id=g.trace_id)
        except ValueError as exc:
            return jsonify({"error": str(exc)}), 400
        return jsonify(job.to_dict()), 202

    @app.get("/api/jobs/<job_id>")
    def api_get_job(job_id: str):
        local_job = jobs.get_job(job_id)
        if local_job:
            return jsonify(local_job)
        if worker is not None:
            code, payload = worker.get_job(job_id, trace_id=g.trace_id)
            if code == 200:
                return jsonify(payload)
        return jsonify({"error": "Job not found"}), 404

    @app.post("/api/jobs/<job_id>/cancel")
    def api_cancel_job(job_id: str):
        local_job = jobs.cancel(job_id)
        if local_job:
            return jsonify(local_job)
        if worker is not None:
            code, payload = worker.cancel_job(job_id, trace_id=g.trace_id)
            if code == 200:
                return jsonify(payload)
        return jsonify({"error": "Job not found"}), 404

    @app.get("/api/problems")
    def api_problems():
        items = []
        for p in load_all(repo_root / "problems"):
            items.append({
                "id": p.id,
                "title": p.title,
                "source": p.source,
                "status": p.status,
                "informal": p.informal,
                "imports": list(p.imports),
                "needs_packages": p.needs_packages,
                "preamble": p.preamble,
                "document": {
                    "kind": p.document.kind,
                    "cite": p.document.cite(),
                    "arxiv": p.document.arxiv,
                    "version": p.document.version,
                },
                "context": None if not p.context else {
                    "level": p.context.level,
                    "field": p.context.field,
                    "sha256": p.context.sha256,
                    "max_attempts": p.context.budget.max_attempts,
                    "max_seconds_per_build": p.context.budget.max_seconds_per_build,
                    "max_heartbeats": p.context.budget.max_heartbeats,
                    "assumptions": [
                        {"name": a.name, "stands_for": a.stands_for, "reviewed_by": a.reviewed_by}
                        for a in p.context.assumptions
                    ],
                },
                "steps": [
                    {
                        "id": s.id,
                        "part": s.part,
                        "locator": s.locator,
                        "informal": s.informal,
                        "theorem": s.theorem,
                        "signature": s.signature,
                        "formalised": s.formalised,
                        "formalised_by": s.formalised_by,
                        "reviewed_by": s.reviewed_by,
                        "expect": s.expect,
                    }
                    for s in p.steps
                ],
            })
        return jsonify({"problems": items})

    @app.get("/api/batches")
    def api_batches():
        problems = {p.id: p for p in load_all(repo_root / "problems")}
        batches = load_batches(repo_root / "batches", set(problems))
        return jsonify({
            "batches": [
                {
                    "id": b.id,
                    "title": b.title,
                    "problems": list(b.problems),
                    "calibration": b.calibration,
                }
                for b in batches
            ]
        })

    @app.get("/api/canaries")
    def api_canaries():
        problems = load_all(repo_root / "problems")
        found = canary.load_canaries(problems, root=repo_root / "canaries")
        return jsonify({
            "missing_moves": canary.missing_moves(found),
            "canaries": [
                {
                    "key": c.key,
                    "problem": c.problem,
                    "step": c.step,
                    "name": c.name,
                    "move": c.move,
                    "expect": c.expect,
                    "body": c.body,
                }
                for c in found
            ],
        })

    @app.get("/api/solutions")
    def api_solutions():
        problems = load_all(repo_root / "problems")
        found = solutions.load_solutions(problems, root=repo_root / "solutions")
        return jsonify({
            "solutions": [
                {
                    "key": s.key,
                    "problem": s.problem,
                    "step": s.step,
                    "written_by": s.written_by,
                    "reviewed_by": s.reviewed_by,
                    "body": s.body,
                }
                for s in found
            ]
        })

    @app.post("/api/prompt")
    def api_prompt():
        body = request.get_json(silent=True) or {}
        pid = str(body.get("problem") or "").strip()
        sid = str(body.get("step") or "").strip()
        max_attempts = int(body.get("max_attempts") or 3)
        pdir = _resolve_problem_dir(repo_root, pid)
        if pdir is None:
            obs.record_security_event(
                event_type="path_traversal_blocked",
                severity="warning",
                detail=f"Blocked invalid problem slug in /api/prompt: {pid!r}",
                trace_id=g.trace_id,
            )
            return jsonify({"error": "Invalid problem identifier."}), 400
        try:
            problem = load_problem(pdir)
            step = problem.step(sid)
        except (ProblemError, KeyError, FileNotFoundError) as exc:
            return jsonify({"error": str(exc)}), 404
        pr = build_prompt(
            problem,
            step,
            attempt=1,
            max_attempts=problem.attempts_allowed(max_attempts),
            lean_version=(repo_root / "lean-toolchain").read_text(encoding="utf-8").strip(),
            libraries=", ".join(problem.imports) or "core only",
        )
        return jsonify({
            "version": pr.version,
            "sha256": pr.sha256,
            "system": pr.system,
            "user": pr.user,
        })

    @app.post("/api/gate/check")
    def api_gate_check():
        body = request.get_json(silent=True) or {}
        pid = str(body.get("problem") or "").strip()
        sid = str(body.get("step") or "").strip()
        lean_code = str(body.get("code") or "")
        timeout = min(600.0, max(5.0, float(body.get("timeout") or 300.0)))
        pdir = _resolve_problem_dir(repo_root, pid)
        if pdir is None:
            obs.record_security_event(
                event_type="path_traversal_blocked",
                severity="critical",
                detail=f"Blocked invalid problem slug in /api/gate/check: {pid!r}",
                trace_id=g.trace_id,
            )
            return jsonify({"error": "Invalid problem identifier."}), 400

        if worker is not None:
            with obs.trace_span("worker.gate_check", category="gate", trace_id=g.trace_id, attributes={"problem": pid, "step": sid}):
                code, payload = worker.gate_check(pid, sid, lean_code, timeout=timeout, trace_id=g.trace_id)
            if code == 200 and isinstance(payload, dict) and payload.get("outcome"):
                obs.record_gate_verdict(
                    problem=pid,
                    step=sid,
                    outcome=str(payload["outcome"]),
                    stages=payload.get("stages") or [],
                    trace_id=g.trace_id,
                )
            return jsonify(payload), code

        try:
            problem = load_problem(pdir)
            step = problem.step(sid)
        except (ProblemError, KeyError, FileNotFoundError) as exc:
            return jsonify({"error": str(exc)}), 404
        try:
            with tempfile.TemporaryDirectory(prefix="ztproof-web-") as tmp:
                verdict = gate.check_attempt(
                    problem,
                    step,
                    lean_code,
                    Path(tmp),
                    gate.GateConfig(compile_timeout=timeout, check_timeout=timeout),
                )
            data = verdict.to_json()
            obs.record_gate_verdict(
                problem=problem.id,
                step=step.id,
                outcome=verdict.outcome,
                stages=data.get("stages", []),
                trace_id=g.trace_id,
            )
            return jsonify(data)
        except lean.ToolchainError as exc:
            return jsonify({"error": str(exc), "outcome": gate.INFRASTRUCTURE}), 503

    @app.post("/api/autoformalise/prompt")
    def api_autoformalise_prompt():
        body = request.get_json(silent=True) or {}
        informal = str(body.get("informal") or "").strip()
        if not informal:
            return jsonify({"error": "informal statement is required"}), 400
        pr = autoformalise.build_autoformalise_prompt(
            informal,
            title=str(body.get("title") or ""),
            source=str(body.get("source") or ""),
            library_mode=str(body.get("library_mode") or "auto"),
            level=str(body.get("level") or ""),
            field=str(body.get("field") or ""),
            extra_notes=str(body.get("extra_notes") or ""),
            root=repo_root,
        )
        return jsonify({"version": pr.version, "sha256": pr.sha256, "prompt": pr.text})

    @app.post("/api/autoformalise/save")
    def api_autoformalise_save():
        body = request.get_json(silent=True) or {}
        pid = str(body.get("problem_id") or "").strip()
        sid = str(body.get("step_id") or "main").strip()
        theorem_name = str(body.get("theorem_name") or "").strip()
        signature = str(body.get("signature") or "").strip()
        imports = [str(x).strip() for x in (body.get("imports") or []) if str(x).strip()]
        preamble = str(body.get("preamble") or "")
        reviewed_by = str(body.get("reviewed_by") or "")
        findings = autoformalise.audit_formalisation(
            problem_id=pid,
            step_id=sid,
            theorem_name=theorem_name,
            signature=signature,
            imports=imports,
            preamble=preamble,
            reviewed_by=reviewed_by,
            root=repo_root,
        )
        errors = [f.message for f in findings if f.severity == "error"]
        if errors:
            return jsonify({"error": "; ".join(errors), "findings": [f.__dict__ for f in findings]}), 400
        toml_text = autoformalise.render_problem_toml(
            problem_id=pid,
            title=str(body.get("title") or pid),
            source=str(body.get("source") or "Autoformalised via ztproof"),
            status=str(body.get("status") or "known"),
            informal=str(body.get("informal") or ""),
            imports=imports,
            preamble=preamble,
            step_id=sid,
            step_informal=str(body.get("step_informal") or body.get("informal") or ""),
            theorem_name=theorem_name,
            signature=signature,
            formalised_by=str(body.get("formalised_by") or "autoformaliser"),
            reviewed_by=reviewed_by,
            locator=str(body.get("locator") or ""),
            part=str(body.get("part") or ""),
        )
        ctx_yaml = None
        if body.get("include_context"):
            ctx_yaml = autoformalise.render_context_yaml(
                problem_id=pid,
                informal=str(body.get("informal") or ""),
                level=str(body.get("level") or ""),
                field=str(body.get("field") or ""),
                source=str(body.get("source") or ""),
                imports=imports,
                conventions=[str(x) for x in (body.get("conventions") or [])],
                assumptions=list(body.get("assumptions") or []),
                not_in_mathlib=[str(x) for x in (body.get("not_in_mathlib") or [])],
                root=repo_root,
            )
        try:
            saved_path = autoformalise.save_new_problem(
                problem_id=pid,
                problem_toml=toml_text,
                context_yaml=ctx_yaml,
                problems_dir=repo_root / "problems",
            )
        except FileExistsError as exc:
            return jsonify({"error": str(exc)}), 409
        except ProblemError as exc:
            return jsonify({"error": str(exc)}), 400
        return jsonify({
            "saved": True,
            "problem_id": pid,
            "step_id": sid,
            "path": str(saved_path.relative_to(repo_root)),
            "findings": [f.__dict__ for f in findings],
        }), 201

    return app


app = create_app()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="ztproof-web", description="Run the Flask interface for Lake and ztproof.")
    parser.add_argument("--host", default=os.environ.get("FLASK_HOST", "0.0.0.0"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("FLASK_PORT", "5000")))
    parser.add_argument("--debug", action="store_true")
    args = parser.parse_args(argv)
    app.run(host=args.host, port=args.port, debug=args.debug, threaded=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
