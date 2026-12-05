"""The context pack: everything a model may be told about one problem, in one file.

`problems/<id>/context.yaml` is written before a run, versioned with the problem,
and never changed during a run. It is meant to be reviewed by a person, and says
so where it has not been. It is not a context map and there is no
retrieval: the pack is a fixed text, small enough to read, and the same for every
attempt. Its fingerprint goes into every record.

A pack is not trusted for its own sake. Whatever it says can be checked against
something else is checked here or in the gate:

  toolchain     against `lean-toolchain` and `lake-manifest.json`
  imports       against the problem's own imports
  assumptions   must be definitions in the problem's preamble, and hypotheses of a
                pinned statement. The gate rejects an axiom in any case.
  forbidden     told to the model; enforced by the gate, whatever the model read
  budget        attempts and seconds are enforced; see `Budget`
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from pathlib import Path

import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]

CORE_MODULES = {"Init", "Std", "Lean"}
_LEAN_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_']*(\.[A-Za-z_][A-Za-z0-9_']*)*$")
_TOP = {"problem", "library", "toolchain", "imports", "conventions", "assumptions", "not_in_mathlib",
        "forbidden", "budget"}
_PROBLEM = {"id", "informal", "level", "field", "source"}
_ASSUMPTION = {"name", "file", "stands_for", "how_to_use", "reviewed_by"}
_BUDGET = {"max_attempts", "max_seconds_per_build", "max_heartbeats"}

_ANGLE_BRACKET = re.compile(r"<([^<>]+)>")
_EMAIL_INNER = re.compile(r"^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$")
_PLACEHOLDER_WORDS = {"tbd", "todo", "none", "unreviewed", "nobody", "nobody yet"}


class ContextError(ValueError):
    """A context pack is malformed or contradicts the platform's own pins."""


@dataclass(frozen=True)
class Assumption:
    """A statement the problem lets us assume. It enters as a hypothesis, never as an axiom."""
    name: str
    stands_for: str
    how_to_use: str
    reviewed_by: str         # empty until a named person has reviewed the Lean definition

    @property
    def short(self) -> str:
        return self.name.split(".")[-1]


@dataclass(frozen=True)
class Budget:
    """Limits for one problem.

    `max_attempts` caps the attempts of a run. `max_seconds_per_build` caps the wall
    clock of one Lean compilation, and the process is killed at the limit: this is
    the hard one. `max_heartbeats` is given to Lean as the default of its
    `maxHeartbeats` option, and an attempt that sets the option itself is refused
    before Lean runs. That check strips comments and normalizes identifiers; the
    wall clock stops anything else.
    """
    max_attempts: int | None = None
    max_seconds_per_build: float | None = None
    max_heartbeats: int | None = None


@dataclass(frozen=True)
class ContextPack:
    problem_id: str
    informal: str
    level: str
    field: str
    source: str
    library: str
    lean: str
    mathlib: str
    imports: tuple[str, ...]
    conventions: tuple[str, ...]
    assumptions: tuple[Assumption, ...]
    not_in_mathlib: tuple[str, ...]
    forbidden: tuple[str, ...]
    budget: Budget
    sha256: str              # of the file's bytes, exactly as committed


def _strings(data: dict, key: str, where: str) -> tuple[str, ...]:
    value = data.get(key, [])
    if not isinstance(value, list) or not all(isinstance(v, str) and v.strip() for v in value):
        raise ContextError(f"{where}: {key} must be a list of non-empty strings")
    return tuple(v.strip() for v in value)


def _table(data: dict, key: str, where: str, allowed: set[str]) -> dict:
    value = data.get(key, {})
    if not isinstance(value, dict):
        raise ContextError(f"{where}: {key} must be a table")
    unknown = sorted(set(value) - allowed)
    if unknown:
        # A misspelt key that is silently ignored is a rule nobody enforces.
        raise ContextError(f"{where}: unknown key(s) under {key}: {', '.join(unknown)}")
    return value


def _str(table: dict, key: str, where: str, *, required: bool = False) -> str:
    value = table.get(key, "")
    if not isinstance(value, str):
        raise ContextError(f"{where}: {key} must be a string")
    if required and not value.strip():
        raise ContextError(f"{where}: {key} is required")
    return " ".join(value.split())


def normalize_reviewer(text: str) -> str:
    """Treat placeholders such as '<name of the number theorist>, <date>' as unreviewed,
    while allowing valid reviewer attributions like 'Jane Doe <jane@example.com>'."""
    cleaned = text.strip()
    if not cleaned or cleaned.lower() in _PLACEHOLDER_WORDS:
        return ""
    for match in _ANGLE_BRACKET.finditer(cleaned):
        if not _EMAIL_INNER.match(match.group(1).strip()):
            return ""
    if "<" in cleaned and not _ANGLE_BRACKET.search(cleaned):
        return ""
    return cleaned


_reviewer = normalize_reviewer


def _limit(table: dict, key: str, where: str, kind: type, low: float, high: float):
    value = table.get(key)
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not low <= value <= high:
        raise ContextError(f"{where}: budget.{key} must be a number between {low} and {high}")
    if kind is int and int(value) != value:
        raise ContextError(f"{where}: budget.{key} must be a whole number")
    return kind(value)


def load_pack(path: Path) -> ContextPack:
    where = str(path)
    raw = path.read_bytes()
    try:
        data = yaml.safe_load(raw.decode("utf-8"))
    except (yaml.YAMLError, UnicodeDecodeError) as exc:
        raise ContextError(f"{where}: {exc}") from exc
    if not isinstance(data, dict):
        raise ContextError(f"{where}: a context pack is a table of keys")
    unknown = sorted(set(data) - _TOP)
    if unknown:
        raise ContextError(f"{where}: unknown key(s): {', '.join(unknown)}")

    problem = _table(data, "problem", where, _PROBLEM)
    toolchain = _table(data, "toolchain", where, {"lean", "mathlib"})
    budget = _table(data, "budget", where, _BUDGET)
    assumptions: list[Assumption] = []
    raw_assumptions = data.get("assumptions", [])
    if not isinstance(raw_assumptions, list):
        raise ContextError(f"{where}: assumptions must be a list")
    for index, item in enumerate(raw_assumptions):
        awhere = f"{where}: assumptions[{index}]"
        if not isinstance(item, dict) or set(item) - _ASSUMPTION:
            raise ContextError(f"{awhere}: expected the keys {', '.join(sorted(_ASSUMPTION))}")
        name = _str(item, "name", awhere, required=True)
        if not _LEAN_NAME.match(name):
            raise ContextError(f"{awhere}: {name!r} is not a Lean name")
        assumptions.append(Assumption(
            name=name, stands_for=_str(item, "stands_for", awhere, required=True),
            how_to_use=_str(item, "how_to_use", awhere, required=True),
            reviewed_by=normalize_reviewer(_str(item, "reviewed_by", awhere)),
        ))
    if len({a.name for a in assumptions}) != len(assumptions):
        raise ContextError(f"{where}: an assumption is listed twice")
    library = data.get("library", "")
    if not isinstance(library, str) or (library and not _LEAN_NAME.match(library)):
        raise ContextError(f"{where}: library must be a Lean name")

    return ContextPack(
        problem_id=_str(problem, "id", where, required=True),
        informal=_str(problem, "informal", where),
        level=_str(problem, "level", where),
        field=_str(problem, "field", where),
        source=_str(problem, "source", where),
        library=library,
        lean=_str(toolchain, "lean", where, required=True),
        mathlib=_str(toolchain, "mathlib", where),
        imports=_strings(data, "imports", where),
        conventions=_strings(data, "conventions", where),
        assumptions=tuple(assumptions),
        not_in_mathlib=_strings(data, "not_in_mathlib", where),
        forbidden=_strings(data, "forbidden", where),
        budget=Budget(
            max_attempts=_limit(budget, "max_attempts", where, int, 1, 20),
            max_seconds_per_build=_limit(budget, "max_seconds_per_build", where, float, 1, 86_400),
            max_heartbeats=_limit(budget, "max_heartbeats", where, int, 1, 10**9),
        ),
        sha256=hashlib.sha256(raw).hexdigest(),
    )


def pinned_manifest_packages(root: Path = REPO_ROOT) -> dict[str, str]:
    """Map of lowercase package names in `lake-manifest.json` to their pinned revision."""
    manifest = root / "lake-manifest.json"
    if not manifest.is_file():
        return {}
    packages: dict[str, str] = {}
    for package in json.loads(manifest.read_text(encoding="utf-8")).get("packages", []):
        packages[str(package["name"]).lower()] = package.get("inputRev") or package["rev"]
    return packages


def pinned_toolchain(root: Path = REPO_ROOT) -> tuple[str, str]:
    """What the repository really pins: (Lean toolchain, Mathlib revision asked for)."""
    lean = (root / "lean-toolchain").read_text(encoding="utf-8").strip()
    mathlib = pinned_manifest_packages(root).get("mathlib", "")
    return lean, mathlib


def strip_lean_comments_and_strings(source: str) -> str:
    """Remove Lean line comments (`--`), nested block comments (`/- ... -/`), and string
    literals while preserving line breaks so multiline regexes stay aligned."""
    out: list[str] = []
    i, n = 0, len(source)
    block_depth = 0
    in_string = False
    while i < n:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < n else ""
        if block_depth > 0:
            if ch == "/" and nxt == "-":
                block_depth += 1
                out.append("  ")
                i += 2
            elif ch == "-" and nxt == "/":
                block_depth -= 1
                out.append("  ")
                i += 2
            elif ch == "\n":
                out.append("\n")
                i += 1
            else:
                out.append(" ")
                i += 1
            continue
        if in_string:
            if ch == "\\" and i + 1 < n:
                out.append("\n" if nxt == "\n" else "  ")
                i += 2
            elif ch == '"':
                in_string = False
                out.append(" ")
                i += 1
            elif ch == "\n":
                out.append("\n")
                i += 1
            else:
                out.append(" ")
                i += 1
            continue
        if ch == "-" and nxt == "-":
            while i < n and source[i] != "\n":
                i += 1
            continue
        if ch == "/" and nxt == "-":
            block_depth = 1
            out.append("  ")
            i += 2
            continue
        if ch == '"':
            in_string = True
            out.append(" ")
            i += 1
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _normalize_lean_source(source: str) -> str:
    """Strip comments/strings and unwrap Lean guillemet identifiers (`«...»`)."""
    stripped = strip_lean_comments_and_strings(source)
    return stripped.replace("«", "").replace("»", "")


_MODIFIERS = r"(?:@\[[^\]]*\]\s*)*(?:(?:private|protected|noncomputable|unsafe|local|scoped)\s+)*"
_AXIOM = re.compile(rf"(?:^|[;\n])\s*{_MODIFIERS}axiom\b")
SET_HEARTBEATS = re.compile(r"\bset_option\s+(?:[\w.]*\.)?maxHeartbeats\b")


def preamble_declares_axiom(preamble: str) -> bool:
    return bool(_AXIOM.search(_normalize_lean_source(preamble)))


def sets_max_heartbeats(body: str) -> bool:
    """True when `body` contains a real `set_option ... maxHeartbeats` directive,
    ignoring comments/strings and catching inline-comment or guillemet evasion."""
    return bool(SET_HEARTBEATS.search(_normalize_lean_source(body)))


def signature_hypothesis_text(signature: str) -> str:
    """Extract only the hypothesis portion of a Lean theorem signature (binders before the
    top-level `:`, plus antecedents before a top-level `→`/`->` in the return type), so a
    symbol appearing only in the conclusion is never mistaken for an assumed hypothesis."""
    clean = strip_lean_comments_and_strings(signature)
    depth = 0
    colon_idx: int | None = None
    for i, ch in enumerate(clean):
        if ch in "({[⦃":
            depth += 1
        elif ch in ")}]⦄":
            depth = max(0, depth - 1)
        elif ch == ":" and depth == 0:
            if i + 1 < len(clean) and clean[i + 1] == "=":
                continue
            colon_idx = i
            break
    if colon_idx is None:
        return clean

    before_colon = clean[:colon_idx]
    after_colon = clean[colon_idx + 1:]

    # Also capture explicit implication antecedents (`H → Conclusion`) at depth 0.
    depth = 0
    last_arrow: int | None = None
    i = 0
    while i < len(after_colon):
        ch = after_colon[i]
        if ch in "({[⦃":
            depth += 1
        elif ch in ")}]⦄":
            depth = max(0, depth - 1)
        elif depth == 0:
            if ch == "→":
                last_arrow = i
            elif ch == "-" and i + 1 < len(after_colon) and after_colon[i + 1] == ">":
                last_arrow = i
                i += 1
        i += 1
    antecedents = after_colon[:last_arrow] if last_arrow is not None else ""
    return f"{before_colon} {antecedents}".strip()


def check_against_problem(pack: ContextPack, *, problem_id: str, imports: tuple[str, ...], preamble: str,
                          signatures: list[str], where: str, root: Path = REPO_ROOT) -> None:
    """Every statement of the pack that the platform can check for itself."""
    if pack.problem_id != problem_id:
        raise ContextError(f"{where}: the pack is for problem {pack.problem_id!r}, and sits in {problem_id!r}")
    if set(pack.imports) != set(imports):
        raise ContextError(f"{where}: the pack lists the imports {sorted(pack.imports)}, "
                           f"the problem imports {sorted(imports)}")
    lean, mathlib = pinned_toolchain(root)
    if pack.lean != lean:
        raise ContextError(f"{where}: the pack says Lean is {pack.lean!r}, lean-toolchain says {lean!r}")
    manifest_pkgs = pinned_manifest_packages(root)
    non_core_roots = [m.split(".")[0] for m in imports if m.split(".")[0] not in CORE_MODULES]
    uses_mathlib = any(r == "Mathlib" for r in non_core_roots)
    if uses_mathlib and pack.mathlib != mathlib:
        raise ContextError(f"{where}: the pack says Mathlib is {pack.mathlib!r}, "
                           f"lake-manifest.json says {mathlib!r}")
    if non_core_roots and manifest_pkgs:
        unknown_roots = sorted({r for r in non_core_roots if r.lower() not in manifest_pkgs})
        if unknown_roots:
            raise ContextError(f"{where}: import root(s) not pinned in lake-manifest.json: {', '.join(unknown_roots)}")
        if pack.mathlib and not uses_mathlib and pack.mathlib != mathlib:
            raise ContextError(f"{where}: the pack says Mathlib is {pack.mathlib!r}, "
                               f"lake-manifest.json says {mathlib!r}")

    norm_preamble = _normalize_lean_source(preamble)
    hyp_texts = [signature_hypothesis_text(s) for s in signatures]
    for a in pack.assumptions:
        def_pat = rf"(?:^|[;\n])\s*{_MODIFIERS}(?:def|abbrev|structure|class|inductive)\s+{re.escape(a.short)}\b"
        if not re.search(def_pat, norm_preamble):
            raise ContextError(f"{where}: assumption {a.name} is not defined in the problem's preamble")
        if not any(re.search(rf"\b{re.escape(a.short)}\b", h) for h in hyp_texts):
            raise ContextError(f"{where}: assumption {a.name} is a hypothesis of no pinned statement")
