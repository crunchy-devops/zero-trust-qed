"""The gate: from an untrusted Lean file to a verdict with its evidence.

Stages, in order. The first one that fails names the failure class.

  1. statement   our own `ZtStatement.lean` elaborates (else: our bug, not the model's)
  2. compile     the attempt elaborates without errors (isolated from ZtStatement)
  3. facts       lean/Gate.lean compares the two compiled modules as data
  4. policy      same theorem, same type, a theorem, standard axioms only
  5. replay      `leanchecker` re-checks every declaration of the attempt in the kernel

An attempt is accepted only if all five pass. Nothing a model says about its own
proof is read at any point.
"""

from __future__ import annotations

import hashlib
import json
import os
from dataclasses import asdict, dataclass, field
from pathlib import Path

from . import lean
from .context import sets_max_heartbeats
from .problem import Problem, Step
from .telemetry import DEFAULT_TELEMETRY

ALLOWED_AXIOMS = frozenset({"propext", "Classical.choice", "Quot.sound"})
# The header the platform writes above every attempt. The module comment is not
# decoration: it is a command, so Lean refuses any `import` that follows it, and the
# attempt's imports are exactly ours.
ATTEMPT_HEADER = (
    "import ZtPreamble\n\n"
    "/-! Untrusted attempt: everything below this line was written by a model. -/\n\n"
)
HEADER_LINES = ATTEMPT_HEADER.count("\n")

# Failure classes. `accepted` is the only one that is not a failure.
ACCEPTED = "accepted"
STATEMENT_INVALID = "statement_invalid"      # platform or problem bug
INFRASTRUCTURE = "infrastructure_error"      # platform bug or broken toolchain
LEAN_ERROR = "lean_error"
LEAN_TIMEOUT = "lean_timeout"
THEOREM_MISSING = "theorem_missing"
STATEMENT_MISMATCH = "statement_mismatch"
NOT_A_THEOREM = "not_a_theorem"
REDEFINITION = "redefinition"
SORRY = "sorry"
FORBIDDEN_AXIOM = "forbidden_axiom"
REPLAY_FAILED = "kernel_replay_failed"
BUDGET_OVERRIDE = "budget_override"          # the attempt sets an option the context pack fixes


@dataclass
class StageResult:
    name: str
    passed: bool
    seconds: float = 0.0
    detail: str = ""
    max_rss_mb: float = 0.0


@dataclass
class Verdict:
    outcome: str
    reason: str
    stages: list[StageResult] = field(default_factory=list)
    facts: dict | None = None
    diagnostics: list[str] = field(default_factory=list)
    attempt_sha256: str = ""
    statement_sha256: str = ""
    lean_version: str = ""
    mathlib: str | None = None

    @property
    def accepted(self) -> bool:
        return self.outcome == ACCEPTED

    def to_json(self) -> dict:
        return asdict(self)


@dataclass
class GateConfig:
    compile_timeout: float = 600.0
    check_timeout: float = 600.0
    replay_fresh: bool = False


def _file_sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _set_readonly(directory: Path, readonly: bool) -> None:
    """Protect compiled platform artifacts from writes during Stage 2 elaboration."""
    if not directory.exists():
        return
    if not readonly:
        try:
            os.chmod(directory, 0o755)
        except OSError:
            pass
    for item in directory.iterdir():
        try:
            os.chmod(item, 0o444 if readonly else 0o644)
        except OSError:
            pass
    if readonly:
        try:
            os.chmod(directory, 0o555)
        except OSError:
            pass


def write_statement(problem: Problem, step: Step, workdir: Path, *,
                    preamble_dir: Path | None = None, statement_dir: Path | None = None) -> None:
    pdir = preamble_dir or workdir
    sdir = statement_dir or workdir
    pdir.mkdir(parents=True, exist_ok=True)
    sdir.mkdir(parents=True, exist_ok=True)
    (pdir / "ZtPreamble.lean").write_text(problem.preamble_source(), encoding="utf-8")
    (sdir / "ZtStatement.lean").write_text(problem.statement_source(step), encoding="utf-8")


def compile_statement(problem: Problem, step: Step, workdir: Path, config: GateConfig, *,
                      preamble_dir: Path | None = None, statement_dir: Path | None = None) -> StageResult:
    """Stage 1. Compiles the preamble and the pinned statement."""
    pdir = preamble_dir or workdir
    sdir = statement_dir or workdir
    write_statement(problem, step, workdir, preamble_dir=pdir, statement_dir=sdir)
    seconds, rss = 0.0, 0.0
    for module, mdir, extra in (
        ("ZtPreamble", pdir, None),
        ("ZtStatement", sdir, [pdir] if pdir != sdir else None),
    ):
        result = lean.compile_module(
            mdir, module, packages=problem.needs_packages, timeout=config.compile_timeout,
            extra_paths=extra, untrusted=False,
        )
        seconds += result.process.seconds
        rss = max(rss, result.process.max_rss_mb)
        if result.process.timed_out:
            return StageResult("statement", False, seconds, f"{module}: timed out", rss)
        if not result.ok:
            detail = "\n".join(d.render() for d in result.errors) or result.process.stderr.strip()
            return StageResult("statement", False, seconds, f"{module}: {detail}", rss)
    return StageResult("statement", True, seconds, max_rss_mb=rss)


def apply_policy(facts: dict) -> tuple[str, str]:
    """Stage 4. The whole acceptance policy, in one place and in plain Python.

    It reads the facts reported by lean/Gate.lean and ignores that file's own
    `ok` field: two independent readings of the same facts must agree.
    """
    if not facts.get("statement_found"):
        return STATEMENT_INVALID, "the pinned statement is missing from its own module"
    if facts.get("preamble_axioms"):
        names = ", ".join(facts.get("preamble_axioms", []))
        return STATEMENT_INVALID, f"the problem preamble declares axiom(s): {names}"
    if not facts.get("attempt_found"):
        return THEOREM_MISSING, f"the attempt does not declare `{facts.get('theorem')}`"
    if facts.get("redefined") or facts.get("missing"):
        names = ", ".join(facts.get("redefined", []) + facts.get("missing", []))
        return REDEFINITION, f"the attempt supplies its own version of: {names}"
    if not facts.get("type_match"):
        return STATEMENT_MISMATCH, "the attempt proves a different statement from the pinned one"
    if facts.get("kind") != "theorem":
        return NOT_A_THEOREM, f"`{facts.get('theorem')}` is declared as {facts.get('kind')}, not as a theorem"
    axioms = set(facts.get("axioms", []))
    if "sorryAx" in axioms:
        return SORRY, "the proof contains `sorry`"
    extra = sorted(axioms - ALLOWED_AXIOMS)
    if extra:
        hint = " (`native_decide` and `decide +native` trust the compiler, not the kernel)" if any(
            "native_decide" in a or "_native." in a or a.startswith("Lean.ofReduceBool") or a == "Lean.trustCompiler"
            for a in extra) else ""
        return FORBIDDEN_AXIOM, "the proof depends on non-standard axioms: " + ", ".join(extra) + hint
    return ACCEPTED, "same statement, a theorem, standard axioms only"


def check_attempt(
    problem: Problem, step: Step, body: str, workdir: Path, config: GateConfig | None = None
) -> Verdict:
    """Run the whole gate on `body`, the Lean text proposed for this step.

    Platform artifacts (`ZtPreamble`, `ZtStatement`) are compiled into separate
    directories from `ZtAttempt`, marked read-only during Stage 2 elaboration,
    excluded from Stage 2's working directory (and `ZtStatement` is excluded from
    Stage 2's `LEAN_PATH`), and integrity-checked by SHA-256 before Stages 3–5.
    """
    config = config or GateConfig()
    packages = problem.needs_packages
    source = ATTEMPT_HEADER + body.rstrip("\n") + "\n"
    verdict = Verdict(
        outcome=INFRASTRUCTURE, reason="",
        attempt_sha256=hashlib.sha256(source.encode()).hexdigest(),
        statement_sha256=problem.statement_sha256(step),
        lean_version=lean.lean_version(),
        mathlib=lean.mathlib_revision() if packages else None,
    )

    def stop(outcome: str, reason: str) -> Verdict:
        verdict.outcome, verdict.reason = outcome, reason
        return verdict

    preamble_dir = workdir / "preamble"
    statement_dir = workdir / "statement"
    attempt_dir = workdir / "attempt"

    # 1. statement (compiled into isolated platform directories)
    stage = compile_statement(problem, step, workdir, config,
                              preamble_dir=preamble_dir, statement_dir=statement_dir)
    verdict.stages.append(stage)
    if not stage.passed:
        return stop(STATEMENT_INVALID, stage.detail)

    preamble_olean = preamble_dir / "ZtPreamble.olean"
    statement_olean = statement_dir / "ZtStatement.olean"
    pre_hashes = {
        preamble_olean: _file_sha256(preamble_olean),
        statement_olean: _file_sha256(statement_olean),
        lean.GATE_SOURCE: _file_sha256(lean.GATE_SOURCE),
    }

    # 2. compile the attempt in its own isolated directory, within the context pack budget
    budget = problem.context.budget if problem.context else None
    compile_timeout = config.compile_timeout
    options: dict[str, int] = {}
    if budget and budget.max_seconds_per_build:
        compile_timeout = min(compile_timeout, budget.max_seconds_per_build)
    if budget and budget.max_heartbeats:
        options["maxHeartbeats"] = budget.max_heartbeats
        if sets_max_heartbeats(body):
            verdict.stages.append(StageResult("compile", False, 0.0, "the attempt sets `maxHeartbeats`"))
            return stop(BUDGET_OVERRIDE, f"the attempt sets `maxHeartbeats`, which the context pack fixes at "
                                         f"{budget.max_heartbeats}; remove the `set_option`")

    attempt_dir.mkdir(parents=True, exist_ok=True)
    (attempt_dir / "ZtAttempt.lean").write_text(source, encoding="utf-8")

    _set_readonly(preamble_dir, True)
    _set_readonly(statement_dir, True)
    try:
        compiled = lean.compile_module(
            attempt_dir, "ZtAttempt", packages=packages, timeout=compile_timeout,
            options=options, extra_paths=[preamble_dir], untrusted=True,
        )
        for d in compiled.diagnostics:
            d.line = max(d.line - HEADER_LINES, 0)  # line numbers as the author of the body sees them
        verdict.diagnostics = [d.render() for d in compiled.diagnostics]
        if compiled.process.timed_out:
            verdict.stages.append(StageResult("compile", False, compiled.process.seconds, "timed out",
                                              compiled.process.max_rss_mb))
            return stop(LEAN_TIMEOUT, f"Lean did not finish within {compile_timeout:.0f} s")
        if not compiled.ok:
            errors = compiled.errors
            detail = errors[0].render() if errors else compiled.process.stderr.strip()[:500]
            verdict.stages.append(StageResult("compile", False, compiled.process.seconds, detail,
                                              compiled.process.max_rss_mb))
            return stop(LEAN_ERROR, f"{len(errors)} Lean error(s); first: {detail}")

        # Verify that untrusted elaboration did not tamper with compiled platform artifacts.
        for artifact, expected_hash in pre_hashes.items():
            if not artifact.is_file() or _file_sha256(artifact) != expected_hash:
                DEFAULT_TELEMETRY.record_security_event(
                    event_type="artifact_tamper_detected",
                    severity="critical",
                    detail=f"Platform artifact modified during Stage 2 elaboration: {artifact.name}",
                )
                verdict.stages.append(StageResult("compile", False, compiled.process.seconds,
                                                  f"platform artifact modified during elaboration: {artifact.name}",
                                                  compiled.process.max_rss_mb))
                return stop(INFRASTRUCTURE, f"tampering detected: {artifact.name} changed during Stage 2 elaboration")

        verdict.stages.append(StageResult("compile", True, compiled.process.seconds,
                                          max_rss_mb=compiled.process.max_rss_mb))

        # 3. facts (statement_dir and preamble_dir come BEFORE attempt_dir on LEAN_PATH so
        #    attempt_dir cannot shadow ZtStatement.olean or ZtPreamble.olean)
        gate_proc = lean.run_gate(
            statement_dir, step.theorem or "", packages=packages, timeout=config.check_timeout,
            extra_paths=[preamble_dir, attempt_dir],
        )
        try:
            facts = json.loads(gate_proc.stdout.strip().splitlines()[-1])
            if not isinstance(facts, dict):
                raise ValueError("not an object")
        except (IndexError, ValueError):
            detail = (gate_proc.stderr.strip() or gate_proc.stdout.strip() or "no output")[:1000]
            verdict.stages.append(StageResult("facts", False, gate_proc.seconds, detail, gate_proc.max_rss_mb))
            return stop(INFRASTRUCTURE, f"the gate program produced no facts: {detail}")
        verdict.facts = facts
        verdict.stages.append(StageResult("facts", True, gate_proc.seconds, max_rss_mb=gate_proc.max_rss_mb))

        # 4. policy
        outcome, reason = apply_policy(facts)
        agrees = bool(facts.get("ok")) == (outcome == ACCEPTED)
        verdict.stages.append(StageResult("policy", outcome == ACCEPTED and agrees, 0.0, reason))
        if not agrees:
            return stop(INFRASTRUCTURE, f"the two readings of the facts disagree (Python: {outcome})")
        if outcome != ACCEPTED:
            return stop(outcome, reason)

        # 5. kernel replay (preamble_dir precedes attempt_dir so ZtPreamble cannot be shadowed)
        replay = lean.run_replay(
            preamble_dir, packages=packages, timeout=config.check_timeout,
            extra_paths=[attempt_dir], fresh=config.replay_fresh,
        )
        if replay.returncode != 0:
            detail = "timed out" if replay.timed_out else (replay.stderr.strip() or replay.stdout.strip())[:1000]
            verdict.stages.append(StageResult("replay", False, replay.seconds, detail, replay.max_rss_mb))
            return stop(REPLAY_FAILED, f"the kernel rejected the compiled attempt on replay: {detail}")
        verdict.stages.append(StageResult("replay", True, replay.seconds, max_rss_mb=replay.max_rss_mb))

        return stop(ACCEPTED, reason)
    finally:
        _set_readonly(preamble_dir, False)
        _set_readonly(statement_dir, False)
