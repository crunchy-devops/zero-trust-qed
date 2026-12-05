"""Thin, boring wrappers around the Lean 4 toolchain.

Everything here runs a subprocess and reports what happened. No decision about
whether a proof is acceptable is taken in this module.
"""

from __future__ import annotations

import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
GATE_SOURCE = REPO_ROOT / "lean" / "Gate.lean"

# The untrusted Lean process gets this environment and nothing else. In particular
# it never sees an API key: elaborating a Lean file can run arbitrary code.
_PASSTHROUGH = ("PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "ELAN_HOME")


class ToolchainError(RuntimeError):
    """Lean is missing or misbehaving. An infrastructure failure, not a verdict."""


@dataclass
class Completed:
    argv: list[str]
    returncode: int | None  # None means the process was killed on timeout
    stdout: str
    stderr: str
    seconds: float
    max_rss_mb: float = 0.0  # peak resident memory of the process

    @property
    def timed_out(self) -> bool:
        return self.returncode is None


@dataclass
class Diagnostic:
    severity: str
    line: int
    column: int
    message: str

    def render(self) -> str:
        return f"{self.line}:{self.column}: {self.severity}: {self.message}"


@dataclass
class Compilation:
    process: Completed
    diagnostics: list[Diagnostic] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return self.process.returncode == 0 and not self.errors

    @property
    def errors(self) -> list[Diagnostic]:
        return [d for d in self.diagnostics if d.severity == "error"]


def _base_env() -> dict[str, str]:
    """Stripped environment for all toolchain subprocesses (never exposes API keys)."""
    return {k: os.environ[k] for k in _PASSTHROUGH if k in os.environ}


@lru_cache(maxsize=1)
def toolchain_bin() -> Path:
    """The `bin` directory of the toolchain pinned in `lean-toolchain`.

    Asked once, from the repository root, so that elan (when it is what `lean` on
    PATH really is) picks the pinned version. Every later call uses these binaries
    by absolute path, whatever directory it runs in.
    """
    env = _base_env()
    found = shutil.which("lean", path=env.get("PATH"))
    if found is None:
        raise ToolchainError("`lean` is not on PATH; install the toolchain named in lean-toolchain")
    out = subprocess.run([found, "--print-prefix"], cwd=REPO_ROOT, env=env, capture_output=True, text=True, check=False)
    prefix = Path(out.stdout.strip()) / "bin"
    if out.returncode != 0 or not (prefix / "lean").exists():
        raise ToolchainError(f"`lean --print-prefix` failed: {out.stderr.strip() or out.stdout.strip()}")
    return prefix


def _tool(name: str) -> str:
    path = toolchain_bin() / name
    if not path.exists():
        raise ToolchainError(f"`{name}` is missing from the toolchain at {toolchain_bin()}")
    return str(path)


@lru_cache(maxsize=1)
def lean_version() -> str:
    out = subprocess.run([_tool("lean"), "--version"], env=_base_env(), capture_output=True, text=True, check=False)
    if out.returncode != 0:
        raise ToolchainError(f"`lean --version` failed: {out.stderr.strip()}")
    return out.stdout.strip()


@lru_cache(maxsize=1)
def package_lean_path() -> str:
    """LEAN_PATH for the pinned packages (Mathlib and friends), as Lake computes it."""
    out = subprocess.run(
        [_tool("lake"), "env", "printenv", "LEAN_PATH"],
        cwd=REPO_ROOT, env=_base_env(), capture_output=True, text=True, check=False,
    )
    if out.returncode != 0:
        raise ToolchainError(f"`lake env` failed: {out.stderr.strip() or out.stdout.strip()}")
    return out.stdout.strip()


@lru_cache(maxsize=1)
def mathlib_revision() -> str | None:
    manifest = REPO_ROOT / "lake-manifest.json"
    if not manifest.is_file():
        return None
    for pkg in json.loads(manifest.read_text())["packages"]:
        if pkg["name"] == "mathlib":
            return f"{pkg.get('inputRev') or ''} ({pkg['rev']})".strip()
    return None


def lean_env(workdir: Path, *, packages: bool, extra_paths: list[Path] | None = None) -> dict[str, str]:
    env = _base_env()
    # A Lean program may itself look for `lean`: `lean/Gate.lean` asks for the
    # sysroot, which Lean finds by running `lean --print-prefix` from PATH. Under
    # elan that is a proxy, and in a temporary directory the proxy knows no
    # toolchain. So the pinned toolchain is named outright, and comes first on PATH.
    env["LEAN_SYSROOT"] = str(toolchain_bin().parent)
    env["PATH"] = os.pathsep.join([str(toolchain_bin()), env.get("PATH", "")]).rstrip(os.pathsep)
    paths = [str(workdir)]
    if extra_paths:
        paths.extend(str(p) for p in extra_paths)
    if packages:
        paths.append(package_lean_path())
    env["LEAN_PATH"] = os.pathsep.join(paths)
    return env


@lru_cache(maxsize=1)
def _bwrap_available() -> bool:
    bwrap = shutil.which("bwrap")
    if not bwrap:
        return False
    probe = subprocess.run(
        [bwrap, "--ro-bind", "/", "/", "--unshare-net", "--unshare-pid", "--die-with-parent", "true"],
        capture_output=True, check=False,
    )
    return probe.returncode == 0


def _sandbox_mode() -> str:
    mode = (os.environ.get("ZTPROOF_SANDBOX") or "auto").strip().lower()
    if mode not in {"auto", "bwrap", "docker", "none"}:
        raise ToolchainError(f"ZTPROOF_SANDBOX must be auto, bwrap, docker, or none (got {mode!r})")
    return mode


def _wrap_sandbox(argv: list[str], *, workdir: Path, env: dict[str, str], ro_paths: list[Path]) -> tuple[list[str], dict[str, str]]:
    """Wrap an untrusted Lean elaboration in an OS sandbox when configured/available.

    `workdir` is the ONLY writable bind mount; toolchain sysroot and `ro_paths`
    (such as `ZtPreamble` and `.lake/packages`) are mounted read-only; networking
    is disabled; and the PID namespace is isolated so `#eval` cannot leave daemons
    behind or inspect host `/proc`.
    """
    mode = _sandbox_mode()
    if mode == "none":
        return argv, env

    if mode == "bwrap" or (mode == "auto" and _bwrap_available()):
        bwrap = shutil.which("bwrap")
        if not bwrap:
            raise ToolchainError("ZTPROOF_SANDBOX=bwrap requested, but `bwrap` is not on PATH")
        cmd = [
            bwrap,
            "--unshare-net", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--die-with-parent",
            "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
            "--ro-bind", "/usr", "/usr",
            "--ro-bind", "/bin", "/bin",
            "--ro-bind", "/lib", "/lib",
            "--ro-bind-try", "/lib64", "/lib64",
            "--ro-bind-try", "/etc", "/etc",
        ]
        seen_ro: set[str] = set()
        for path in [toolchain_bin().parent, *ro_paths]:
            rp = str(path.resolve())
            if rp and Path(rp).exists() and rp not in seen_ro:
                seen_ro.add(rp)
                cmd += ["--ro-bind", rp, rp]
        rw = str(workdir.resolve())
        cmd += ["--bind", rw, rw, "--chdir", rw, "--"]
        return cmd + argv, env

    if mode == "docker":
        docker = shutil.which("docker")
        if not docker:
            raise ToolchainError("ZTPROOF_SANDBOX=docker requested, but `docker` is not on PATH")
        image = os.environ.get("ZTPROOF_SANDBOX_IMAGE") or "ubuntu:24.04"
        cmd = [
            docker, "run", "--rm", "--network=none", "--read-only",
            "--cap-drop=ALL", "--security-opt=no-new-privileges",
            "--pids-limit=256", "--tmpfs", "/tmp:rw,nosuid,nodev",
            "-u", f"{os.getuid()}:{os.getgid()}",
        ]
        seen_ro: set[str] = set()
        for path in [toolchain_bin().parent, *ro_paths]:
            rp = str(path.resolve())
            if rp and Path(rp).exists() and rp not in seen_ro:
                seen_ro.add(rp)
                cmd += ["-v", f"{rp}:{rp}:ro"]
        rw = str(workdir.resolve())
        cmd += ["-v", f"{rw}:{rw}:rw", "-w", rw]
        for k in ("LEAN_SYSROOT", "LEAN_PATH", "PATH", "LANG", "LC_ALL"):
            if k in env:
                cmd += ["-e", f"{k}={env[k]}"]
        cmd += [image, *argv]
        return cmd, _base_env()

    return argv, env


def _rss_to_mb(ru_maxrss: int) -> float:
    """Convert wait4 `ru_maxrss` to megabytes (Linux reports KiB, macOS reports bytes)."""
    divisor = (1024 * 1024) if sys.platform == "darwin" else 1024
    return round(ru_maxrss / divisor, 1)


def run(argv: list[str], *, cwd: Path, env: dict[str, str], timeout: float) -> Completed:
    """Run one toolchain process to the end, or kill it at `timeout`.

    The process gets its own session, so both a timeout and normal exit clean up
    the process group. Its peak resident memory comes from the kernel's accounting
    for that one child (`wait4`), which Stage 0 uses to size the Lean worker pool.
    """
    start = time.monotonic()
    lock = threading.Lock()
    reaped = False
    timed_out = False
    with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
        proc = subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=out, stderr=err,
                                start_new_session=True)

        def kill() -> None:
            nonlocal timed_out
            with lock:
                if reaped:
                    return
                timed_out = True
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass

        timer = threading.Timer(timeout, kill)
        timer.start()
        try:
            _, status, usage = os.wait4(proc.pid, 0)
        finally:
            with lock:
                reaped = True
                timer.cancel()
                # Reap/terminate any surviving processes left in the session's process group.
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
        proc.returncode = os.waitstatus_to_exitcode(status)  # reaped here; Popen must not wait again
        out.seek(0)
        err.seek(0)
        stdout, stderr = out.read().decode(errors="replace"), err.read().decode(errors="replace")
    return Completed(
        argv, None if timed_out else proc.returncode, stdout, stderr, time.monotonic() - start,
        max_rss_mb=_rss_to_mb(usage.ru_maxrss),
    )


def compile_module(workdir: Path, module: str, *, packages: bool, timeout: float,
                   options: dict[str, int] | None = None,
                   extra_paths: list[Path] | None = None,
                   untrusted: bool = False) -> Compilation:
    """Compile `<module>.lean` in `workdir` to `<module>.olean`.

    `options` sets defaults of Lean options for this file, as `-Dname=value`.
    When `untrusted=True`, the invocation is wrapped in the configured OS sandbox
    with `workdir` as the only writable path.
    """
    defaults = [f"-D{name}={value}" for name, value in (options or {}).items()]
    argv = [_tool("lean"), *defaults, "--json", "-o", f"{module}.olean", f"{module}.lean"]
    env = lean_env(workdir, packages=packages, extra_paths=extra_paths)
    if untrusted:
        ro_paths: list[Path] = list(extra_paths or [])
        if packages:
            ro_paths.extend(Path(p) for p in package_lean_path().split(os.pathsep) if p)
        argv, env = _wrap_sandbox(argv, workdir=workdir, env=env, ro_paths=ro_paths)
    proc = run(argv, cwd=workdir, env=env, timeout=timeout)
    diagnostics: list[Diagnostic] = []
    for raw in proc.stdout.splitlines():
        try:
            msg = json.loads(raw)
        except json.JSONDecodeError:
            continue  # output printed by the file itself; kept in the raw log
        if not isinstance(msg, dict) or "severity" not in msg:
            continue
        pos = msg.get("pos") or {}
        diagnostics.append(
            Diagnostic(str(msg["severity"]), int(pos.get("line", 0)), int(pos.get("column", 0)),
                       str(msg.get("data", "")).strip())
        )
    return Compilation(proc, diagnostics)


def run_gate(workdir: Path, theorem: str, *, packages: bool, timeout: float,
             extra_paths: list[Path] | None = None) -> Completed:
    """Run lean/Gate.lean on the two compiled modules. It prints one JSON object."""
    return run(
        [_tool("lean"), "--run", str(GATE_SOURCE), "ZtStatement", "ZtAttempt", theorem],
        cwd=workdir, env=lean_env(workdir, packages=packages, extra_paths=extra_paths), timeout=timeout,
    )


def run_replay(workdir: Path, *, packages: bool, timeout: float,
               extra_paths: list[Path] | None = None, fresh: bool = False) -> Completed:
    """Replay every declaration of the attempt through the kernel with `leanchecker`.
    This is what catches a file that slipped a declaration past the kernel."""
    argv = [_tool("leanchecker")]
    if fresh:
        argv.append("--fresh")
    argv.append("ZtAttempt")
    return run(
        argv,
        cwd=workdir, env=lean_env(workdir, packages=packages, extra_paths=extra_paths), timeout=timeout,
    )
