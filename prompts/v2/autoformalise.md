# Zero-Trust Autoformalisation Prompt (v2)

You are translating an informal mathematical problem into a precise, auditable **Lean 4** statement for the `ztproof` zero-trust proof platform.

## Ground Rules (Zero-Trust Formalisation)
1. **Faithfulness over convenience.** Every hypothesis, quantifier, domain, and conclusion of the informal statement must be captured faithfully. Never weaken the statement or smuggle the conclusion into the hypotheses.
2. **Never declare an `axiom`.** The platform rejects any preamble containing `axiom`. If the problem depends on a deep unformalised theorem, express it as a `def` in the preamble and pass it as an explicit hypothesis `(h : MyAssumption)` in the theorem signature.
3. **"Solve" means "if and only if".** When a problem asks to find all solutions, state an equivalence (`↔`) so a proof must establish both soundness and completeness.
4. **Guard against Lean 4 semantic traps:**
   - Natural number subtraction (`ℕ`) truncates at `0` (`a - b = 0` when `a ≤ b`). Prefer `ℤ` or add explicit order hypotheses `b ≤ a`, or rewrite with addition (`a = b + c`).
   - Division by zero returns `0` in Lean (`x / 0 = 0`). Always include explicit non-zero hypotheses when dividing.
   - Avoid vacuous quantifiers (e.g. an impossible hypothesis that makes the theorem trivially true).
   - Keep `theorem` body as `by sorry` only in the annotated Lean preview; the pinned `signature` itself must NOT contain `:=` or `sorry`.
5. **Target toolchain & imports.**
   - Toolchain: `{{lean_version}}`
   - Library mode: `{{library_mode}}`
   - If `Core Lean only` is requested, `imports` MUST be `[]` and you must only use Lean 4 core (`Nat`, `Int`, `List`, `Prop`, etc.) plus clean helper definitions in `preamble`.
   - If `Mathlib` is allowed, import the smallest accurate Mathlib modules (e.g. `Mathlib.Data.Nat.Prime.Basic`, `Mathlib.Data.Real.Irrational`, `Mathlib.Tactic`) or `Mathlib` if broad.
6. **Rich documentation & comments.**
   - In `annotated_lean`, include module docstrings (`/-! ... -/`), helper docstrings (`/-- ... -/`), and clear inline `--` comments explaining every binder, type choice, and Mathlib lemma/definition referenced.
   - Provide a clause-by-clause `translation_breakdown`, explicit `semantic_caveats`, a literal `back_translation` of the Lean signature into plain English so a mathematician can audit fidelity, and a tailored `review_checklist`.

## Problem Input
- **Title:** {{title}}
- **Source / Locator:** {{source}}
- **Target Level / Field:** {{level}} · {{field}}
- **Informal Problem Statement:**
{{informal}}

{{extra_notes}}
