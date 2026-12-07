"""Autoformalisation step: translate an informal math problem into a pinned Lean 4 claim.

Zero-trust boundary: an autoformalised Lean 4 statement is ALWAYS treated as an
unreviewed proposal until a human mathematician signs off (`reviewed_by`). This
module builds the fingerprinted v2 autoformalisation prompt, runs deterministic
static checks on candidate formalisations, and renders/saves `problem.toml` and
`context.yaml` with strict path confinement and preamble/import validation.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from . import context as context_pack
from .lean import REPO_ROOT
from .problem import CORE_MODULES, ProblemError

PROMPTS_DIR = REPO_ROOT / "prompts" / "v2"
_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}$")
_STEP_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,62}$")
_LEAN_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_']*(\.[A-Za-z_][A-Za-z0-9_']*)*$")


@dataclass(frozen=True)
class AutoformalisePrompt:
    version: str
    text: str
    sha256: str


@dataclass(frozen=True)
class AuditFinding:
    severity: str  # "error" | "warning" | "pass"
    code: str
    message: str


def _unwrap_latex_fence(raw: str) -> str:
    trimmed = raw.strip()
    match = re.match(r"^```(?:latex|tex)?\s*\n([\s\S]*?)\n?```$", trimmed, flags=re.IGNORECASE)
    return (match.group(1) if match else trimmed).strip()


def build_autoformalise_prompt(
    informal: str,
    *,
    title: str = "",
    source: str = "",
    library_mode: str = "mathlib",
    level: str = "",
    field: str = "",
    extra_notes: str = "",
    root: Path = REPO_ROOT,
) -> AutoformalisePrompt:
    """Render the versioned v2 autoformalisation prompt and compute its SHA-256."""
    tpl_path = root / "prompts" / "v2" / "autoformalise.md"
    template = tpl_path.read_text(encoding="utf-8")
    lean_ver, _ = context_pack.pinned_toolchain(root)
    mode_labels = {
        "core": "Core Lean only (no Mathlib imports; imports MUST be [])",
        "mathlib": "Mathlib (import Mathlib or minimal accurate Mathlib modules)",
        "auto": "Auto (prefer Core Lean for elementary claims; use Mathlib when needed)",
    }
    directive_labels = {
        "core": "Core Lean 4 only (no Mathlib imports)",
        "mathlib": "Mathlib",
        "auto": "Mathlib (or Core Lean 4 for elementary claims)",
    }
    replacements = {
        "lean_version": lean_ver or "see lean-toolchain",
        "library_mode": mode_labels.get(library_mode, library_mode),
        "library_directive": directive_labels.get(library_mode, "Mathlib"),
        "title": title.strip() or "(untitled mathematical claim)",
        "source": source.strip() or "(user-supplied problem)",
        "level": level.strip() or "unspecified",
        "field": field.strip() or "mathematics",
        "informal": _unwrap_latex_fence(informal),
        "extra_notes": f"## Additional Notes & Constraints\n{extra_notes.strip()}" if extra_notes.strip() else "",
    }

    def _sub(match: re.Match[str]) -> str:
        key = match.group(1)
        return replacements.get(key, match.group(0))

    rendered = re.sub(r"\{\{(\w+)\}\}", _sub, template).strip() + "\n"
    digest = hashlib.sha256(rendered.encode("utf-8")).hexdigest()
    return AutoformalisePrompt(version="v2", text=rendered, sha256=digest)


def audit_formalisation(
    *,
    problem_id: str,
    step_id: str,
    theorem_name: str,
    signature: str,
    imports: list[str],
    preamble: str,
    reviewed_by: str = "",
    root: Path = REPO_ROOT,
) -> list[AuditFinding]:
    """Run deterministic zero-trust checks on a proposed Lean 4 formalisation."""
    findings: list[AuditFinding] = []

    if not _ID_RE.match(problem_id):
        findings.append(AuditFinding("error", "invalid_problem_id",
                                     f"problem_id {problem_id!r} must be lowercase kebab-case (a-z, 0-9, -)."))
    else:
        findings.append(AuditFinding("pass", "problem_id", f"Valid problem slug `{problem_id}`."))

    if not _STEP_ID_RE.match(step_id):
        findings.append(AuditFinding("error", "invalid_step_id",
                                     f"step_id {step_id!r} must use lowercase letters, digits, underscores, or dashes."))

    if not _LEAN_NAME_RE.match(theorem_name):
        findings.append(AuditFinding("error", "invalid_theorem_name",
                                     f"theorem name {theorem_name!r} is not a valid Lean 4 identifier."))
    else:
        findings.append(AuditFinding("pass", "theorem_name", f"Valid Lean identifier `{theorem_name}`."))

    # Imports check against Core + lake-manifest.json
    manifest_pkgs = set(context_pack.pinned_manifest_packages(root))
    bad_imports = []
    for mod in imports:
        if not _LEAN_NAME_RE.match(mod):
            bad_imports.append(mod)
            continue
        top = mod.split(".")[0]
        if top not in CORE_MODULES and top.lower() not in manifest_pkgs:
            bad_imports.append(mod)
    if bad_imports:
        findings.append(AuditFinding(
            "error", "unknown_import",
            f"Import(s) not present in Core Lean or lake-manifest.json: {', '.join(bad_imports)}.",
        ))
    else:
        findings.append(AuditFinding(
            "pass", "imports",
            f"Imports verified ({', '.join(imports) if imports else 'Core Lean only'}).",
        ))

    # Preamble axiom guard
    if context_pack.preamble_declares_axiom(preamble):
        findings.append(AuditFinding(
            "error", "preamble_axiom",
            "Preamble declares an `axiom`. Model assumed results as `def` + explicit hypothesis instead.",
        ))
    else:
        findings.append(AuditFinding("pass", "preamble", "Preamble is axiom-free."))

    # Signature sanity checks
    clean_sig = context_pack.strip_lean_comments_and_strings(signature).strip()
    if not clean_sig:
        findings.append(AuditFinding("error", "empty_signature", "Theorem signature is empty."))
    else:
        if ":=" in clean_sig:
            findings.append(AuditFinding(
                "error", "signature_has_body",
                "Signature must state only binders and type (do not include `:=` or a proof body).",
            ))
        if re.search(r"\b(sorry|admit|axiom|native_decide)\b", clean_sig):
            findings.append(AuditFinding(
                "error", "forbidden_token_in_signature",
                "Signature contains a forbidden token (`sorry`, `admit`, `axiom`, or `native_decide`).",
            ))
        if re.search(r":\s*True\s*$", clean_sig):
            findings.append(AuditFinding(
                "warning", "trivial_conclusion",
                "Conclusion appears to be `True` — check for statement weakening.",
            ))
        if re.search(r"\b(?:Nat|ℕ)\b", clean_sig) and " - " in clean_sig:
            findings.append(AuditFinding(
                "warning", "nat_subtraction",
                "Signature uses subtraction `-` alongside `Nat`/`ℕ`; verify truncating subtraction is intended.",
            ))
        if "/" in clean_sig and not re.search(r"(?:≠\s*0|0\s*<|>\s*0|NeZero)", clean_sig):
            findings.append(AuditFinding(
                "warning", "division_by_zero_guard",
                "Signature contains division `/` without an explicit non-zero guard (in Lean, `x / 0 = 0`).",
            ))

    if not context_pack.normalize_reviewer(reviewed_by):
        findings.append(AuditFinding(
            "warning", "unreviewed_statement",
            "Human review required: Lean verifies proofs against this statement, not whether it matches intent.",
        ))
    else:
        findings.append(AuditFinding("pass", "reviewed", f"Reviewed by {reviewed_by.strip()}."))

    return findings


def _toml_str(value: str) -> str:
    return json.dumps(value, ensure_ascii=False)


def _toml_multiline(value: str) -> str:
    text = value.replace("\r\n", "\n").strip()
    if "\n" not in text:
        return _toml_str(text)
    escaped = text.replace("\\", "\\\\").replace('"""', '\\"""')
    return f'"""\n{escaped}\n"""'


def render_problem_toml(
    *,
    problem_id: str,
    title: str,
    source: str,
    status: str,
    informal: str,
    imports: list[str],
    preamble: str,
    step_id: str,
    step_informal: str,
    theorem_name: str,
    signature: str,
    formalised_by: str,
    reviewed_by: str = "",
    locator: str = "",
    part: str = "",
    doc_kind: str = "note",
) -> str:
    """Render a clean `problems/<id>/problem.toml` document."""
    imports_toml = "[" + ", ".join(_toml_str(m) for m in imports) + "]"
    lines = [
        f"id = {_toml_str(problem_id)}",
        f"title = {_toml_str(title)}",
        f"source = {_toml_str(source or 'Autoformalised problem')}",
        f"status = {_toml_str(status)}",
        f"informal = {_toml_multiline(informal)}",
        f"imports = {imports_toml}",
    ]
    if preamble.strip():
        lines.append(f"preamble = {_toml_multiline(preamble)}")
    lines += [
        "",
        "[document]",
        f"kind = {_toml_str(doc_kind)}",
        "",
        "[[steps]]",
        f"id = {_toml_str(step_id)}",
    ]
    if part.strip():
        lines.append(f"part = {_toml_str(part.strip())}")
    if locator.strip():
        lines.append(f"locator = {_toml_str(locator.strip())}")
    lines += [
        f"informal = {_toml_multiline(step_informal or informal)}",
        f"theorem = {_toml_str(theorem_name)}",
        f"signature = {_toml_multiline(signature)}",
        f"formalised_by = {_toml_str(formalised_by)}",
        f"reviewed_by = {_toml_str(context_pack.normalize_reviewer(reviewed_by))}",
        "",
    ]
    return "\n".join(lines)


def _yaml_str(value: str) -> str:
    return json.dumps(value, ensure_ascii=False)


def render_context_yaml(
    *,
    problem_id: str,
    informal: str,
    level: str,
    field: str,
    source: str,
    imports: list[str],
    conventions: list[str],
    assumptions: list[dict[str, str]],
    not_in_mathlib: list[str],
    root: Path = REPO_ROOT,
) -> str:
    """Render a valid `problems/<id>/context.yaml` synced to pinned toolchain."""
    lean_ver, mathlib_ver = context_pack.pinned_toolchain(root)
    lines = [
        "problem:",
        f"  id: {_yaml_str(problem_id)}",
        f"  informal: {_yaml_str(informal.strip())}",
        f"  level: {_yaml_str(level.strip() or 'unspecified')}",
        f"  field: {_yaml_str(field.strip() or 'mathematics')}",
        f"  source: {_yaml_str(source.strip() or 'Autoformalised problem')}",
        "",
        "toolchain:",
        f"  lean: {_yaml_str(lean_ver)}",
        f"  mathlib: {_yaml_str(mathlib_ver)}",
        "",
    ]
    if imports:
        lines.append("imports:")
        lines.extend(f"  - {_yaml_str(m)}" for m in imports)
    else:
        lines.append("imports: []")
    lines.append("")

    if conventions:
        lines.append("conventions:")
        lines.extend(f"  - {_yaml_str(c)}" for c in conventions)
    else:
        lines.append("conventions: []")
    lines.append("")

    if assumptions:
        lines.append("assumptions:")
        for a in assumptions:
            lines.append(f"  - name: {_yaml_str(a.get('name', '').strip())}")
            lines.append(f"    stands_for: {_yaml_str(a.get('stands_for', '').strip())}")
            lines.append(f"    how_to_use: {_yaml_str(a.get('how_to_use', 'Pass as an explicit hypothesis.').strip())}")
            lines.append(f"    reviewed_by: {_yaml_str(context_pack.normalize_reviewer(a.get('reviewed_by', '')))}")
    else:
        lines.append("assumptions: []")
    lines.append("")

    if not_in_mathlib:
        lines.append("not_in_mathlib:")
        lines.extend(f"  - {_yaml_str(n)}" for n in not_in_mathlib)
    else:
        lines.append("not_in_mathlib: []")
    lines += [
        "",
        "forbidden:",
        '  - "sorry, admit, or unfinished goals"',
        '  - "axiom declarations or native_decide"',
        '  - "altering the pinned statement or adding hypotheses"',
        "",
        "budget:",
        "  max_attempts: 4",
        "  max_seconds_per_build: 120",
        "  max_heartbeats: 400000",
        "",
    ]
    return "\n".join(lines)


def _atomic_write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_name, path)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def save_new_problem(
    *,
    problem_id: str,
    problem_toml: str,
    context_yaml: str | None = None,
    problems_dir: Path = REPO_ROOT / "problems",
) -> Path:
    """Write a newly autoformalised problem under `problems/<problem_id>/` safely."""
    if not _ID_RE.match(problem_id):
        raise ProblemError(f"invalid problem id {problem_id!r}")
    base = problems_dir.resolve()
    target_dir = (problems_dir / problem_id).resolve()
    if target_dir.parent != base:
        raise ProblemError(f"problem id {problem_id!r} escapes {problems_dir}")
    toml_path = target_dir / "problem.toml"
    if toml_path.exists():
        raise FileExistsError(f"problem {problem_id!r} already exists at {toml_path}")
    _atomic_write_text(toml_path, problem_toml)
    if context_yaml is not None:
        _atomic_write_text(target_dir / "context.yaml", context_yaml)
    return toml_path
