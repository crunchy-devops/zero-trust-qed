"""Isolated Lean 4 / elan / Lake worker container service and HTTP client.

Security architecture:
- Runs inside its own air-gapped Docker container (`ztproof-internal` network,
  no outbound internet access, non-root user, read-only rootfs, dropped Linux
  capabilities).
- Holds ZERO LLM API keys (`GEMINI_API_KEY`, `ANTHROPIC_API_KEY`).
- Authenticates every control request from `flask-web` via a server-side shared
  bearer token (`ZTPROOF_WORKER_TOKEN`) verified in constant time.
- Propagates `X-Trace-Id` headers so performance & security traces correlate
  end-to-end across Flask and the Lean worker container.
"""

from __future__ import annotations

import argparse
import hmac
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
import urllib.error
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from flask import Flask, Response, g, jsonify, request

from . import __version__, gate, lean
from .lean import REPO_ROOT
from .problem import ProblemError, load_problem
from .telemetry import TelemetryRegistry

_TARGET_RE = re.compile(r"^[A-Za-z0-9_./:-]{1,120}$")
_TRACE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
_SAFE_ENV_KEYS = ("PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "USER", "ELAN_HOME")

# Actions executed by the Lean/Lake container when remote worker mode is enabled.
REMOTE_WORKER_ACTIONS = frozenset(
    {
        "lake_build",
        "lake_cache_get",
        "lake_update",
        "lake_clean",
        "lake_env",
        "lean_version",
        "ztproof_check",
        "ztproof_canaries",
        "ztproof_golden",
        "ztproof_solutions",
        "ztproof_recheck",
    }
)


def sanitized_lean_env() -> dict[str, str]:
    """Subprocess environment stripped of all API keys and bearer tokens."""
    return {k: os.environ[k] for k in _SAFE_ENV_KEYS if k in os.environ}


def _extract_trace_id() -> str:
    raw = (request.headers.get("X-Trace-Id") or "").strip()
    if raw and _TRACE_ID_RE.match(raw):
        return raw
    return uuid.uuid4().hex


def _verify_worker_bearer(expected_token: str, auth_header: str) -> bool:
    if not expected_token:
        return True
    if not auth_header.startswith("Bearer "):
        return False
    supplied = auth_header[7:].strip()
    return bool(supplied) and hmac.compare_digest(supplied, expected_token)


@dataclass
class WorkerJob:
    id: str
    action: str
    label: str
    command: list[str]
    trace_id: str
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
            "execution_mode": "lean-worker-container",
            "trace_id": self.trace_id,
        }


class WorkerJobRunner:
    """Thread-safe allowlisted command runner inside the Lean/elan container."""

    def __init__(self, repo_root: Path, telemetry: TelemetryRegistry, max_jobs: int = 40) -> None:
        self.repo_root = repo_root
        self.telemetry = telemetry
        self.max_jobs = max_jobs
        self._lock = threading.Lock()
        self._jobs: dict[str, WorkerJob] = {}
        self._order: list[str] = []

    def build_command(self, action: str, target: str = "", only: str = "") -> tuple[str, list[str]]:
        if target and not _TARGET_RE.match(target):
            self.telemetry.record_security_event(
                event_type="invalid_target",
                severity="warning",
                detail=f"Rejected disallowed target argument on action={action}",
            )
            raise ValueError("Invalid target name; use letters, digits, dots, dashes, slashes, or underscores.")
        if only and not _TARGET_RE.match(only):
            self.telemetry.record_security_event(
                event_type="invalid_filter",
                severity="warning",
                detail=f"Rejected disallowed filter argument on action={action}",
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
        raise ValueError(f"Unknown or disallowed worker action: {action!r}")

    def start(self, action: str, target: str = "", only: str = "", trace_id: str | None = None) -> WorkerJob:
        label, command = self.build_command(action, target=target, only=only)
        job = WorkerJob(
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

    def _run(self, job: WorkerJob) -> None:
        env = sanitized_lean_env()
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
                    f"Executable not found inside lean-worker: {exc.filename}\n"
                    "Verify elan/lake are installed on PATH in docker/Dockerfile.lean-worker.\n"
                )
                job.exit_code = 127
                job.finished_at = time.time()
                job.status = "failed"
        except Exception as exc:  # pragma: no cover - defensive guard
            with self._lock:
                job.lines.append(f"Worker error: {exc}\n")
                job.exit_code = 1
                job.finished_at = time.time()
                job.status = "failed"
        finally:
            dur = time.monotonic() - start
            self.telemetry.record_lake_job_finish(
                action=job.action,
                status=job.status,
                duration_seconds=dur,
                execution_mode="remote_container",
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


def worker_toolchain_status(repo_root: Path) -> dict[str, Any]:
    toolchain_file = repo_root / "lean-toolchain"
    pinned = toolchain_file.read_text(encoding="utf-8").strip() if toolchain_file.is_file() else ""
    lake_path = shutil.which("lake")
    lean_path = shutil.which("lean")
    elan_path = shutil.which("elan")

    installed_lean = None
    if lean_path:
        res = subprocess.run(
            [lean_path, "--version"],
            cwd=repo_root,
            env=sanitized_lean_env(),
            capture_output=True,
            text=True,
            check=False,
        )
        if res.returncode == 0:
            installed_lean = res.stdout.strip()

    return {
        "pinned_toolchain": pinned,
        "lake_bin": lake_path,
        "lean_bin": lean_path,
        "elan_bin": elan_path,
        "installed_lean_version": installed_lean,
        "lake_cache_present": (repo_root / ".lake" / "packages").is_dir(),
        "python_version": f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}",
        "ztproof_version": __version__,
        "execution_mode": "lean-worker-container",
        "sandbox_mode": (os.environ.get("ZTPROOF_SANDBOX") or "auto").strip().lower(),
        "secrets_isolated": not bool(os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("GEMINI_API_KEY")),
    }


def create_worker_app(
    repo_root: Path = REPO_ROOT,
    *,
    worker_token: str | None = None,
    telemetry: TelemetryRegistry | None = None,
) -> Flask:
    """Create the isolated elan/lake/lean worker HTTP daemon."""
    token = (worker_token if worker_token is not None else os.environ.get("ZTPROOF_WORKER_TOKEN", "")).strip()
    if os.environ.get("ZTPROOF_REQUIRE_WORKER_TOKEN") == "1" and not token:
        raise RuntimeError("ZTPROOF_REQUIRE_WORKER_TOKEN=1 is set but ZTPROOF_WORKER_TOKEN is empty.")

    obs = telemetry or TelemetryRegistry(service="lean-worker")
    obs.set_service_info(
        execution_mode="lean-worker-container",
        sandbox_mode=(os.environ.get("ZTPROOF_SANDBOX") or "auto").strip().lower(),
    )
    runner = WorkerJobRunner(repo_root=repo_root, telemetry=obs)
    app = Flask(__name__)

    @app.before_request
    def _before() -> Response | None:
        g.start_time = time.monotonic()
        g.trace_id = _extract_trace_id()
        if request.path.startswith("/v1/"):
            auth = request.headers.get("Authorization", "")
            if not _verify_worker_bearer(token, auth):
                obs.record_security_event(
                    event_type="worker_auth_rejected",
                    severity="critical",
                    detail=f"Unauthorized {request.method} {request.path}",
                    trace_id=g.trace_id,
                )
                return jsonify({"error": "Unauthorized worker request."}), 401
        return None

    @app.after_request
    def _after(response: Response) -> Response:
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
        return jsonify({"status": "ok", "service": "lean-worker"})

    @app.get("/metrics")
    def metrics():
        payload, content_type = obs.render_prometheus()
        return Response(payload, mimetype=content_type)

    @app.get("/v1/status")
    def v1_status():
        return jsonify({
            "toolchain": worker_toolchain_status(repo_root),
            "telemetry": obs.summary(),
        })

    @app.get("/v1/traces")
    def v1_traces():
        limit = min(250, max(1, int(request.args.get("limit", "100"))))
        category = request.args.get("category")
        return jsonify({"traces": obs.list_traces(limit=limit, category=category)})

    @app.get("/v1/jobs")
    def v1_list_jobs():
        return jsonify({"jobs": runner.list_jobs()})

    @app.post("/v1/jobs")
    def v1_start_job():
        body = request.get_json(silent=True) or {}
        action = str(body.get("action") or "").strip()
        target = str(body.get("target") or "").strip()
        only = str(body.get("only") or "").strip()
        try:
            job = runner.start(action, target=target, only=only, trace_id=g.trace_id)
        except ValueError as exc:
            return jsonify({"error": str(exc)}), 400
        return jsonify(job.to_dict()), 202

    @app.get("/v1/jobs/<job_id>")
    def v1_get_job(job_id: str):
        job = runner.get_job(job_id)
        if not job:
            return jsonify({"error": "Job not found"}), 404
        return jsonify(job)

    @app.post("/v1/jobs/<job_id>/cancel")
    def v1_cancel_job(job_id: str):
        job = runner.cancel(job_id)
        if not job:
            return jsonify({"error": "Job not found"}), 404
        return jsonify(job)

    @app.post("/v1/gate/check")
    def v1_gate_check():
        body = request.get_json(silent=True) or {}
        pid = str(body.get("problem") or "").strip()
        sid = str(body.get("step") or "").strip()
        lean_code = str(body.get("code") or "")
        timeout = min(600.0, max(5.0, float(body.get("timeout") or 300.0)))
        # Strict path confinement for problem slug
        problems_root = (repo_root / "problems").resolve()
        candidate = (problems_root / pid).resolve()
        if not pid or candidate.parent != problems_root:
            obs.record_security_event(
                event_type="path_traversal_blocked",
                severity="critical",
                detail=f"Rejected problem slug {pid!r} in gate/check",
                trace_id=g.trace_id,
            )
            return jsonify({"error": "Invalid problem identifier."}), 400

        try:
            problem = load_problem(candidate)
            step = problem.step(sid)
        except (ProblemError, KeyError, FileNotFoundError) as exc:
            return jsonify({"error": str(exc)}), 404
        try:
            with tempfile.TemporaryDirectory(prefix="ztproof-worker-") as tmp:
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

    return app


class RemoteLeanWorkerClient:
    """HTTP client used by Flask (`web.py`) to delegate Lake/Lean work to `lean-worker`."""

    def __init__(self, base_url: str, token: str = "", timeout: float = 15.0) -> None:
        parsed = urllib.parse.urlparse(base_url.strip())
        if parsed.scheme not in {"http", "https"} or not parsed.netloc:
            raise ValueError(f"Invalid ZTPROOF_LEAN_WORKER_URL: {base_url!r}")
        self.base_url = base_url.rstrip("/")
        self.token = token.strip()
        self.timeout = timeout

    def _request(
        self,
        method: str,
        path: str,
        *,
        payload: dict[str, Any] | None = None,
        trace_id: str | None = None,
        timeout: float | None = None,
    ) -> tuple[int, dict[str, Any]]:
        url = f"{self.base_url}{path}"
        headers = {"Accept": "application/json"}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        if trace_id:
            headers["X-Trace-Id"] = trace_id
        data = None
        if payload is not None:
            data = json.dumps(payload).encode("utf-8")
            headers["Content-Type"] = "application/json"

        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=timeout or self.timeout) as resp:
                raw = resp.read().decode("utf-8")
                return resp.status, json.loads(raw) if raw else {}
        except urllib.error.HTTPError as exc:
            raw = exc.read().decode("utf-8", errors="replace")
            try:
                return exc.code, json.loads(raw)
            except ValueError:
                return exc.code, {"error": raw or f"Worker HTTP {exc.code}"}
        except urllib.error.URLError as exc:
            return 503, {"error": f"Cannot reach lean-worker container at {self.base_url}: {exc.reason}"}

    def status(self, *, trace_id: str | None = None) -> tuple[int, dict[str, Any]]:
        return self._request("GET", "/v1/status", trace_id=trace_id, timeout=5.0)

    def start_job(self, action: str, target: str = "", only: str = "", *, trace_id: str | None = None) -> tuple[int, dict[str, Any]]:
        return self._request(
            "POST",
            "/v1/jobs",
            payload={"action": action, "target": target, "only": only},
            trace_id=trace_id,
        )

    def list_jobs(self, *, trace_id: str | None = None) -> tuple[int, dict[str, Any]]:
        return self._request("GET", "/v1/jobs", trace_id=trace_id, timeout=5.0)

    def get_job(self, job_id: str, *, trace_id: str | None = None) -> tuple[int, dict[str, Any]]:
        return self._request("GET", f"/v1/jobs/{urllib.parse.quote(job_id, safe='')}", trace_id=trace_id, timeout=5.0)

    def cancel_job(self, job_id: str, *, trace_id: str | None = None) -> tuple[int, dict[str, Any]]:
        return self._request("POST", f"/v1/jobs/{urllib.parse.quote(job_id, safe='')}/cancel", trace_id=trace_id)

    def gate_check(
        self,
        problem: str,
        step: str,
        code: str,
        timeout: float = 300.0,
        *,
        trace_id: str | None = None,
    ) -> tuple[int, dict[str, Any]]:
        return self._request(
            "POST",
            "/v1/gate/check",
            payload={"problem": problem, "step": step, "code": code, "timeout": timeout},
            trace_id=trace_id,
            timeout=timeout + 15.0,
        )

    def traces(self, limit: int = 50, *, trace_id: str | None = None) -> tuple[int, dict[str, Any]]:
        return self._request("GET", f"/v1/traces?limit={limit}", trace_id=trace_id, timeout=5.0)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="ztproof-lean-worker", description="Run the isolated elan/lake/lean worker daemon.")
    parser.add_argument("--host", default=os.environ.get("LEAN_WORKER_HOST", "0.0.0.0"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("LEAN_WORKER_PORT", "5100")))
    args = parser.parse_args(argv)
    worker_app = create_worker_app()
    worker_app.run(host=args.host, port=args.port, debug=False, threaded=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
