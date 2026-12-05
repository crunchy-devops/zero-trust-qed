"""Regression tests for Phase 1–3 security, parsing, pipeline, and calibration hardening."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from unittest import mock

import pytest

from tests.conftest import needs_lean
from ztproof import calibration, context, gate, lean, pipeline, problem


# ----------------------------------------------------------------- context.py


def test_sets_max_heartbeats_catches_evasions_and_ignores_comments():
    assert context.sets_max_heartbeats("set_option maxHeartbeats 0")
    assert context.sets_max_heartbeats("set_option /- pad -/ maxHeartbeats 0")
    assert context.sets_max_heartbeats("set_option /- outer /- inner -/ -/ maxHeartbeats 0")
    assert context.sets_max_heartbeats("set_option «maxHeartbeats» 0")
    assert not context.sets_max_heartbeats("-- set_option maxHeartbeats 0\ntheorem t : True := trivial")
    assert not context.sets_max_heartbeats("/- set_option maxHeartbeats 0 -/\ntheorem t : True := trivial")
    assert not context.sets_max_heartbeats('def s := "set_option maxHeartbeats 0"')


def test_preamble_declares_axiom_handles_modifiers_and_docstrings():
    assert context.preamble_declares_axiom("axiom cheat : False")
    assert context.preamble_declares_axiom("@[simp] axiom cheat : False")
    assert context.preamble_declares_axiom("local axiom cheat : False")
    assert context.preamble_declares_axiom("scoped noncomputable axiom cheat : False")
    assert not context.preamble_declares_axiom("/--\naxiom mentioned in docstring\n-/\ndef x : Nat := 1")
    assert not context.preamble_declares_axiom("-- axiom in line comment\ndef x : Nat := 1")


def test_normalize_reviewer_preserves_email_and_blanks_placeholders():
    assert context.normalize_reviewer("Jane Doe <jane@example.com>, 2026-01-01") == "Jane Doe <jane@example.com>, 2026-01-01"
    assert context.normalize_reviewer("<name>, <date>") == ""
    assert context.normalize_reviewer("TODO <reviewer>") == ""
    assert context.normalize_reviewer("") == ""


def test_signature_hypothesis_text_ignores_conclusion_only_mentions(tmp_path: Path):
    lean_ver, mathlib_ver = context.pinned_toolchain()
    pdir = tmp_path / "prob"
    pdir.mkdir()
    (pdir / "problem.toml").write_text(
        'id = "prob"\n'
        'title = "T"\n'
        'source = "Test"\n'
        'status = "known"\n'
        'informal = "I"\n'
        'imports = []\n'
        'preamble = "def Foo : Prop := True\\ndef Bar : Prop := True"\n\n'
        '[[steps]]\n'
        'id = "s1"\n'
        'informal = "I"\n'
        'theorem = "t1"\n'
        'signature = "(h : Foo) : Bar"\n'
        'formalised_by = "test"\n'
        'reviewed_by = "<name>, <date>"\n\n'
        '[[steps]]\n'
        'id = "s2"\n'
        'informal = "I"\n'
        'theorem = "t2"\n'
        'signature = ": Foo -> Bar"\n'
        'formalised_by = "test"\n'
        'reviewed_by = "Alice <alice@example.org>"\n',
        encoding="utf-8",
    )
    (pdir / "context.yaml").write_text(
        "problem:\n"
        "  id: prob\n"
        "  level: test\n"
        "  field: test\n"
        "toolchain:\n"
        f"  lean: {lean_ver}\n"
        f"  mathlib: {mathlib_ver}\n"
        "imports: []\n"
        "assumptions:\n"
        "  - name: Foo\n"
        "    stands_for: Foo prop\n"
        "    how_to_use: Hypothesis\n"
        "    reviewed_by: Alice <alice@example.org>\n"
        "  - name: Bar\n"
        "    stands_for: Bar prop\n"
        "    how_to_use: Hypothesis\n"
        "    reviewed_by: Alice <alice@example.org>\n",
        encoding="utf-8",
    )
    prob = problem.load_problem(pdir / "problem.toml")
    s1, s2 = prob.steps
    assert [a.name for a in prob.assumptions_of(s1)] == ["Foo"]
    assert [a.name for a in prob.assumptions_of(s2)] == ["Foo"]
    assert s1.reviewed_by == ""
    assert s2.reviewed_by == "Alice <alice@example.org>"


# ------------------------------------------------------------------ gate/lean


def test_apply_policy_rejects_preamble_axioms():
    outcome, reason = gate.apply_policy({
        "statement_found": True,
        "attempt_found": True,
        "type_match": True,
        "kind": "theorem",
        "redefined": [],
        "missing": [],
        "axioms": [],
        "preamble_axioms": ["sneaky"],
    })
    assert outcome == gate.STATEMENT_INVALID
    assert "sneaky" in reason


def test_rss_to_mb_platform_scaling():
    with mock.patch.object(sys, "platform", "linux"):
        assert lean._rss_to_mb(1024 * 100) == 100.0
    with mock.patch.object(sys, "platform", "darwin"):
        assert lean._rss_to_mb(1024 * 1024 * 100) == 100.0


# ----------------------------------------------------------------- pipeline.py


def test_validate_run_id_rejects_traversal(tmp_path: Path):
    assert pipeline.validate_run_id("20260401T000000Z-gh1", tmp_path) == tmp_path / "20260401T000000Z-gh1"
    for bad in ("", ".", "..", "../escape", "a/b", "a\\b"):
        with pytest.raises(ValueError):
            pipeline.validate_run_id(bad, tmp_path)


def test_attempt_dirs_sort_numerically_past_99(tmp_path: Path):
    step_dir = tmp_path / "p" / "s"
    for n in (1, 2, 10, 99, 100, 101):
        (step_dir / f"attempt-{n:02d}").mkdir(parents=True)
    # Build a minimal Run-like lookup via _attempt_number directly
    dirs = [p for p in step_dir.iterdir() if p.is_dir() and pipeline._attempt_number(p) is not None]
    dirs.sort(key=lambda p: pipeline._attempt_number(p) or 0)
    assert [p.name for p in dirs] == [
        "attempt-01", "attempt-02", "attempt-10", "attempt-99", "attempt-100", "attempt-101"
    ]


def test_platform_tree_sha256_detects_working_tree_changes(tmp_path: Path):
    (tmp_path / "src" / "ztproof").mkdir(parents=True)
    (tmp_path / "lean").mkdir()
    (tmp_path / "lean" / "Gate.lean").write_text("-- v1\n", encoding="utf-8")
    (tmp_path / "src" / "ztproof" / "gate.py").write_text("# v1\n", encoding="utf-8")
    (tmp_path / "lean-toolchain").write_text("leanprover/lean4:v4.35.0\n", encoding="utf-8")
    (tmp_path / "lakefile.toml").write_text('name = "ztproof"\n', encoding="utf-8")
    (tmp_path / "lake-manifest.json").write_text('{"packages": []}\n', encoding="utf-8")

    h1 = pipeline.platform_tree_sha256(tmp_path)
    (tmp_path / "lean" / "Gate.lean").write_text("-- v2\n", encoding="utf-8")
    h2 = pipeline.platform_tree_sha256(tmp_path)
    assert h1 != "unknown"
    assert h1 != h2


def test_recheck_proofs_detects_tampering_and_orphans(tmp_path: Path):
    step = problem.Step(
        id="missing",
        part="",
        locator="",
        informal="I",
        theorem="t",
        signature=": True",
        formalised_by="test",
        reviewed_by="",
    )
    prob = problem.Problem(
        id="p",
        title="P",
        source="",
        status="known",
        informal="I",
        imports=(),
        preamble="",
        steps=(step,),
    )
    proofs_dir = tmp_path / "proofs" / "p"
    proofs_dir.mkdir(parents=True)
    (proofs_dir / "orphan.lean").write_text("theorem x : True := trivial\n", encoding="utf-8")
    (proofs_dir / "missing.json").write_text(
        json.dumps({
            "problem": "p",
            "step": "missing",
            "statement_sha256": prob.statement_sha256(step),
            "attempt_sha256": "abc",
        }),
        encoding="utf-8",
    )
    (proofs_dir / "wrong.json").write_text(
        json.dumps({"problem": "other", "step": "wrong"}),
        encoding="utf-8",
    )
    results = pipeline.recheck_proofs([prob], proofs_dir=tmp_path / "proofs")
    by_key = {r.key: r for r in results}
    assert by_key["p/orphan"].outcome == "orphan_lean"
    assert by_key["p/missing"].outcome == "missing_proof"
    assert by_key["p/wrong"].outcome == "tampered"


# -------------------------------------------------------------- calibration.py


def test_calibration_render_formats_zero_values_not_na():
    assert calibration._fmt(0) == "0"
    assert calibration._fmt(0.0, " s") == "0.0 s"
    assert calibration._fmt(None, " s") == "n/a"


def test_clearance_rejects_unknown_tree_and_strict_missing_canaries(tmp_path: Path):
    runs_dir = tmp_path / "runs"
    cal_dir = runs_dir / "cal-run"
    cal_dir.mkdir(parents=True)
    tree_sha = pipeline.platform_tree_sha256()
    base_record = {
        "go": True,
        "run_id": "cal-run",
        "batch": "golden",
        "configuration_sha256": "deadbeef",
        "canaries_passed": None,
        "complete_batch": False,
        "configuration": {
            "platform_version": calibration.__version__,
            "platform_tree_sha256": tree_sha,
            "model_requested": "claude-test",
            "effort": "high",
            "prompt_version": calibration.PROMPT_VERSION,
            "max_attempts": 3,
            "imports": [],
        },
        "sizing": {"generate_jobs": 4, "verify_jobs": 4},
    }
    (cal_dir / "calibration.json").write_text(json.dumps(base_record), encoding="utf-8")

    # Non-strict mode remains backward-compatible
    res = calibration.clearance(
        "cal-run", model="claude-test", effort="high", max_attempts=3, runs_dir=runs_dir
    )
    assert res["verify_jobs"] == 4

    # Unknown platform_tree_sha256 is refused
    with mock.patch.object(calibration, "platform_tree_sha256", return_value="unknown"):
        with pytest.raises(problem.ProblemError, match="platform_tree_sha256"):
            calibration.clearance(
                "cal-run", model="claude-test", effort="high", max_attempts=3, runs_dir=runs_dir
            )

    # Strict mode refuses missing canaries / partial batch
    with pytest.raises(problem.ProblemError, match="canaries"):
        calibration.clearance(
            "cal-run", model="claude-test", effort="high", max_attempts=3, runs_dir=runs_dir, strict=True
        )

    # With canaries passed + complete batch, unmeasured target imports cap verify_jobs to 1
    base_record["canaries_passed"] = True
    base_record["complete_batch"] = True
    (cal_dir / "calibration.json").write_text(json.dumps(base_record), encoding="utf-8")
    res_capped = calibration.clearance(
        "cal-run",
        model="claude-test",
        effort="high",
        max_attempts=3,
        runs_dir=runs_dir,
        strict=True,
        target_imports=["Mathlib.NumberTheory.FLT.Three"],
    )
    assert res_capped["verify_jobs"] == 1


# ----------------------------------------------------------- Lean gate tests


@needs_lean
def test_gate_blocks_eval_tampering_of_statement_olean(tmp_path: Path):
    p = problem.Problem(
        id="tamper",
        title="Tamper test",
        source="",
        status="known",
        informal="False is not provable.",
        imports=(),
        preamble="",
        steps=(
            problem.Step(
                id="s",
                part="",
                locator="",
                informal="False",
                theorem="target",
                signature=": False",
                formalised_by="test",
                reviewed_by="",
            ),
        ),
    )
    step = p.steps[0]
    # Attempt tries to overwrite ZtStatement.olean in parent/sibling directory via #eval
    attack = (
        '#eval show IO Unit from do\n'
        '  try\n'
        '    IO.FS.writeBinFile "../statement/ZtStatement.olean" (ByteArray.mk #[0, 1, 2])\n'
        '  catch _ => pure ()\n\n'
        'theorem target : True := trivial\n'
    )
    verdict = gate.check_attempt(p, step, attack, tmp_path / "gate")
    assert not verdict.accepted


@needs_lean
def test_gate_allows_match_in_pinned_statement(tmp_path: Path):
    p = problem.Problem(
        id="match-stmt",
        title="Match in statement",
        source="",
        status="known",
        informal="A pinned signature using a match expression.",
        imports=(),
        preamble="",
        steps=(
            problem.Step(
                id="s",
                part="",
                locator="",
                informal="Match identity",
                theorem="match_id",
                signature="(n : Nat) : (match n with | 0 => 0 | k + 1 => k + 1) = n",
                formalised_by="test",
                reviewed_by="",
            ),
        ),
    )
    step = p.steps[0]
    proof = (
        "theorem match_id (n : Nat) : (match n with | 0 => 0 | k + 1 => k + 1) = n := by\n"
        "  cases n <;> rfl\n"
    )
    verdict = gate.check_attempt(p, step, proof, tmp_path / "gate")
    assert verdict.accepted, verdict.reason
