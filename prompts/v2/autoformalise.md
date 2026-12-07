Translate the LaTeX problem below into a Lean 4 theorem statement using {{library_directive}} (Lean {{lean_version}}).
- Output ONLY one ```lean code block (in the `annotated_lean` field; separate statement formalisation from proof synthesis).
- Formalise the statement only and end with `:= by sorry`.
- Use explicit types for all variables and avoid `ℕ` subtraction unless strictly intended (use `ℤ` or `ℝ` when `\mathbb{Z}` or `\mathbb{R}` is meant).
- Spell out any implicit domain guards (e.g., non-zero denominators, positivity, coprimality).

```latex
{{informal}}
```

## Zero-Trust Formalisation Rules
1. **Faithfulness & macro expansion.** Expand any custom author `\newcommand` definitions placed at the top of the LaTeX block (such as `\R`, `\Z`, `\eps`) accurately and faithfully capture every quantifier, domain, hypothesis, and conclusion.
2. **Never declare an `axiom`.** The platform rejects any preamble containing `axiom`. If the problem depends on a deep unformalised theorem, express it as a `def` in `preamble` and pass it as an explicit hypothesis `(h : MyAssumption)` in the theorem signature.
3. **"Solve" means "if and only if".** When a problem asks to find all solutions, state an equivalence (`↔`) so a proof must establish both soundness and completeness.
4. **Guard against Lean 4 semantic traps:**
   - Natural number subtraction (`ℕ`) truncates at `0` (`a - b = 0` when `a ≤ b`). Prefer `ℤ` or `ℝ`, or add explicit order hypotheses `b ≤ a`, or rewrite with addition.
   - Division by zero returns `0` in Lean (`x / 0 = 0`). Always include explicit non-zero hypotheses when dividing.
   - Avoid vacuous quantifiers.
   - Keep `:= by sorry` ONLY in `annotated_lean`; the pinned `signature` field itself must contain binders and return type only (NO `:=` and NO `sorry`).
5. **Target toolchain & imports.**
   - Toolchain: `{{lean_version}}`
   - Library mode: `{{library_mode}}`
   - If `Core Lean only` is requested, `imports` MUST be `[]` and you must only use Lean 4 core (`Nat`, `Int`, `List`, `Prop`, etc.) plus clean helper definitions in `preamble`.
   - If `Mathlib` is selected, use `import Mathlib` (or minimal accurate Mathlib modules).
6. **Rich documentation & human-auditable comments.**
   - In `annotated_lean`, include `import Mathlib` (when in Mathlib mode), module docstrings (`/-! ... -/`), explicit type annotations on every bound variable, line-by-line `--` comments mapping each LaTeX clause to Lean 4, and end with `:= by sorry`.
   - Provide a clause-by-clause `translation_breakdown`, explicit `semantic_caveats`, a literal `back_translation` of the Lean signature into plain English so a mathematician can detect drift, and a tailored `review_checklist`.

## Problem Metadata
- **Title:** {{title}}
- **Source / Locator:** {{source}}
- **Target Level / Field:** {{level}} · {{field}}

{{extra_notes}}
