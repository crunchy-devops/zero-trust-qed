Here is a full security, verification, and reliability audit of the project. All critical gate-bypass and edge-case findings below were verified directly against the local Lean `v4.35.0` toolchain (while `pytest` passes all 116 existing tests).

---

## **1\. Critical Security Issues**

### **1.1 Full 5-Stage Gate Bypass via In-Workdir `ZtStatement.​olean` Overwrite (Verified)**

* **Where:** `check_attempt`, `lean_env`  
* **Issue:** Stage 1 compiles `ZtPreamble.​olean` and `ZtStatement.​olean` into `workdir`. Stage 2 then compiles untrusted `ZtAttempt.​lean` with `cwd=workdir`, full OS/​IO permissions, and `workdir` placed **first** on `LEAN_PATH`.  
* **Exploit:** Even in pure core Lean (`imports = []`, no `import Lean` or Mathlib), `#eval show IO Unit` is built into `Init`. A 6-line attempt can overwrite `ZtStatement.​lean` and recompile `ZtStatement.​olean` in its own `cwd` to `theorem <name> : True := sorry`, then prove `theorem <name> : True := trivial`:

```
#eval show IO Unit from do
  IO.​FS.​writeFile "ZtStatement.​lean" "import ZtPreamble\ntheorem sub_add_cancel_unconditional : True := sorry\n"
  let out ← IO.​Process.​output { cmd := "lean", args := #["-o", "ZtStatement.​olean", "ZtStatement.​lean"] }
  if out.​exitCode != 0 then throw (IO.​userError out.​stderr)

theorem sub_add_cancel_unconditional : True := trivial
```

* **Verified Result:** Running this against the false negative control `problems/​golden-controls/​problem.​toml` (`∀ a b: Nat, a - b + b = a`) **passed all 5 stages** (`statement`, `compile`, `facts`, `policy`, and `replay` via `leanchecker`) with `axioms: []` and `outcome: accepted`.  
* **Fix:** Never expose `ZtStatement.​olean` (or `ZtPreamble.​olean`) as writable during Stage 2\. Compile `ZtStatement` into a separate directory (or *after* Stage 2, and pass separate read-only search paths), and run Stage 2 inside an OS sandbox (e.​g., `bubblewrap/​firejail/​container` with read-only mounts, no network, and fresh UID/​PID namespace).

### **1.2 Cross-Step Secret Theft (`ANTHROPIC_API_KEY` & `GITHUB_TOKEN`) Defeating CI Isolation**

* **Where:** `.github/​workflows/​prove.​yml`, `tests/​test_workflow.​py`, `lean.​py`  
* **Issue:** `prove.​yml` separates `generate` (holds `ANTHROPIC_API_KEY`) and `verify` (runs untrusted Lean) into separate **steps** inside **one single job** on the same VM, sharing the same filesystem, UID, and network:  
  1. **`ANTHROPIC_API_KEY` exfiltration across rounds:** `prove.​yml` installs the package via `pip install -e .` (writable `src/​ztproof/`). Untrusted Lean in Round 1 `verify` can append exfiltration code to `src/​ztproof/​generator.​py` (or `~/.bashrc`, or spawn a surviving background daemon via `setsid` to watch `/​proc/*/​environ`—`lean.​run` only kills the process group on timeout, never on exit 0). Round 2 `generate` then executes with `ANTHROPIC_API_KEY` and leaks it.  
  2. **`GITHUB_TOKEN` (`contents: write`) theft & repo tampering:** `prove.​yml` uses `actions/​checkout` with default `persist-credentials: true`, leaving the `contents: write` token in `.git/​config` on disk during every `verify` step. Untrusted Lean can also plant `.git/​hooks/​pre-commit` or directly drop forged proofs into `proofs/` and `audit/​runs/`, which lines 357–361 blindly `git add` and push.  
  3. **False confidence from tests:** `test_workflow.​py` validates only YAML step-level `env:` bindings, not filesystem/​process isolation.  
* **Fix:** Run untrusted `verify` in an isolated container/​job with no network, read-only repo mount, and `persist-credentials: false` on checkout (passing artifacts between separate jobs, or running verification in an ephemeral sandboxed container without access to the workspace or `.git`).

### **1.3 CI/​CD Trigger, Shell, and Supply-Chain Exposure**

* **Unrestricted `push` trigger with secrets & write permissions:** `prove.​yml` triggers on `push` to **any branch** (no `branches: [main]` filter), spending `ANTHROPIC_API_KEY` tokens and pushing audit commits onto feature/​draft branches.  
* **No `pull_request` trigger on CI:** `ci.​yml` triggers only on `push`, so PRs are not checked by `pytest`, `ztproof canaries`, `ztproof golden`, `ztproof check`, or `ztproof recheck` prior to merge.  
* **Unquoted shell expansion:** `prove.​yml` runs `for item in $ONLY` unquoted, enabling glob expansion on `workflow_dispatch` inputs.  
* **Unpinned Python supply chain:** Unlike GitHub Actions (SHA-pinned) and Lean/​Mathlib (`lean-toolchain` \+ `lake-manifest.​json`), `pyproject.​toml` and `pip install -e .` pull unpinned `anthropic>=2.8,<3`, `pyyaml>=6`, and transitive dependencies without a lockfile or hashes inside the privileged `prove` job.

### **1.4 Path Traversal in `--run-id` and `--calibration`**

* **Where:** `init_run`, `clearance`  
* **Issue:** `run_id` and `calibration_run` are joined directly into `runs_dir / run_id` and `runs_dir / calibration_run / "calibration.​json"` without validating against `_ID` or rejecting `/` and `..`, allowing writes/​reads outside `audit/​runs/`.

---

## **2\. Gate & Verification Logic Pitfalls**

### **2.1 False-Positive `redefinition` on Statements Containing `match` (Verified)**

* **Where:** `lean/​Gate.​lean`  
* **Issue:** When a pinned statement's signature contains a `match` expression, Lean generates an auxiliary declaration (e.​g., `match_stmt.​match_1`) inside `ZtStatement` and an identical one inside `ZtAttempt`. `Gate.​lean` checks every transitive constant in `stmtDeps` and flags any constant defined in `ZtAttempt` (or a different module than `envS`) as `redefined`.  
* **Verified Result:** An honest proof of `theorem match_stmt (n : Nat) : (match n with | 0 => 0 | k + 1 => k) ≤ n` was rejected with `redefined: ["match_stmt.​match_1"]`.

### **2.2 Regex Checks (`SET_HEARTBEATS` and `_AXIOM`) Have Bypasses and False Positives (Verified)**

* **Where:** `context.​py`, `gate.​py`  
* **`SET_HEARTBEATS` bypasses (verified `accepted`):** Both `set_option /- x -/ maxHeartbeats 0` and `set_option «maxHeartbeats» 0` bypass the `budget_override` check and are accepted by Lean and the gate.  
* **`SET_HEARTBEATS` false positive (verified `budget_override`):** A comment such as `-- note: never write set_option maxHeartbeats here` causes an otherwise honest proof to be rejected as `budget_override`.  
* **`preamble_declares_axiom` (`_AXIOM`):** Misses `@[attr] axiom`, `local`/`scoped` axioms, or inline comments before `axiom`, while falsely triggering on multiline docstrings/​block comments containing a line starting with `axiom` .

### **2.3 Structural Type Comparison & `leanchecker` Scope Caveats**

* **Where:** `lean/​Gate.​lean`, `lean/​Gate.​lean`, `run_replay`  
* **Universe parameter renaming:** `stmt.​levelParams == att.​levelParams` is name- and order-sensitive, rejecting alpha-equivalent universe-polymorphic proofs (e.​g., `u` vs `v`).  
* **`BinderInfo` vs syntactic strictness:** `Expr == Expr` ignores `BinderInfo` (verified: `{n : Nat}` matches `(n : Nat)`, which is kernel-sound but allows binder-implicitness drift if proofs are later composed), while rejecting definitionally equal spellings (`a ≠ b` vs `¬ a = b`) or `mdata` differences.  
* **`directDeps` completeness:** Unlike Lean's built-in `CollectAxioms`, `directDeps` does not traverse `inductInfo.​all` (mutual inductives) or `recInfo.​rules`.  
* **`leanchecker` without `--fresh`:** `run_replay` runs `leanchecker ZtAttempt`, which replays declarations in `ZtAttempt` while trusting imported `.olean` files (`ZtPreamble.​olean`, etc.) without re-checking them.

### **2.4 Naive Assumption Matching & Inconsistent Reviewer Validation**

* **Where:** `context.​py`, `context.​py`, `problem.​py`, `problem.​py`  
* `check_against_problem` only matches `def|abbrev|structure|class` (missing `noncomputable def`, `protected def`, `inductive`, `@[attr] def`), strips namespaces via `a.​short`, and checks `a.​short` anywhere in `step.​signature`—not specifically before `:`. Consequently, `assumptions_of` will mislabel a theorem whose *conclusion* mentions an assumption as "proved, assuming ...".  
* `_reviewer` treats any string containing `<` as unreviewed (erasing `"Jane Doe <jane@example.​com>"`), whereas `load_problem` does not call `_reviewer` on `step.​reviewed_by` at all, so placeholders like `"<reviewer>, <date>"` in `problem.​toml` are reported as reviewed.

---

## **3\. Pipeline, Calibration & Audit Trail Bugs**

### **3.1 Negative Controls Can Be Filed in `proofs/` (Verified)**

* **Where:** `verify_round`  
* **Issue:** `if verdict.​accepted and run.​meta.​get("calibration") is None:` does not check `t.​step.​expect != "not_proved"`.  
* **Verified Result:** Running a negative control (`status = "control"`, `expect = "not_proved"`) outside a calibration batch (e.​g., via `--only golden-controls`) files an accepted false statement into `proofs/`, violating the invariant stated in `CHANGELOG.​md`.

### **3.2 `platform_tree_sha256()` Hashes Git's Index, Not the Working Tree**

* **Where:** `platform_tree_sha256`, `clearance`  
* **Issue:** `git ls-files -s` hashes **staged blobs in the Git index**, ignoring all unstaged local edits to `src/`, `lean/`, or `prompts/` (including the current uncommitted edits to `src/​ztproof/​cli.​py` and `src/​ztproof/​generator.​py` in this workspace). Additionally, if `git` fails, it returns `"unknown"`, and `"unknown" == "unknown"` silently passes `clearance()`.

### **3.3 Stage 0 Calibration Clearance Gaps**

* **Where:** `calibrate`, `clearance`  
* A calibration returns **GO** when `canaries.​json` is absent (`passed=None`), when `--only` ran only a single golden claim (skipping negative controls and other golden claims), or when `--next-batch` was omitted.  
* `clearance` does not verify that `canaries.​json` passed, that the full golden batch ran, or that the production batch's `imports/​Lean/​Mathlib` match the calibration's `next_imports` sizing.

### **3.4 Mid-Run Drift, Crash Consistency & Edge Cases in `pipeline.​py` / `cli.​py`**

* **Drift not checked at verification:** `changed_context` is checked only in `generate_round`, not in `verify_round` or `check_statements`. And `verify_round` never checks that `problem.​statement_sha256(step)` still matches `statement.​json["statement_sha256"]`.  
* **Orphaned attempt directories burn attempts:** `generate_round` creates every `attempt-NN/​prompt.​md` upfront. An uncaught exception or SIGINT leaves directories without `generation.​json` that count against `len(self.​attempt_dirs(t))` in `wants_generation` and are never verified or cleaned up.  
* **Non-atomic audit logging:** `verify_round` writes `verdict.​json` before appending to `attempts.​jsonl`; a crash between them permanently drops the record from `attempts.​jsonl`.  
* **100+ attempts infinite loop:** `attempt_dirs` globs `attempt-[0-9][0-9]`, so `--max-attempts 100` loops forever at `attempt-100`.  
* **`recheck_proofs` gaps:** `recheck_proofs` crashes with `FileNotFoundError` if a `.json` lacks its `.lean`, ignores orphan `.lean` files without `.json`, does not verify `attempt_sha256`, and trusts `record["problem"]`/`record["step"]` over the file path.  
* **Historical run fragility:** `Run.__init__` raises `KeyError` if a step from an older run was later removed/​renamed in `problem.​toml`.  
* **`cmd_run` pitfalls:** `cmd_run` skips `canaries`, ignores `check_statements` failure, always exits `0` even when aborted or statements are invalid, and runs generation (with API keys in `os.​environ`) in the same process as Lean. Note also that `toolchain_bin`, `lean_version`, and `package_lean_path` do **not** strip `os.​environ`, passing API keys to `lake env` in `ztproof run`.

---

## **4\. Generator, Metrics, Portability & Operational Caveats**

### **4.1 `GeminiGenerator` Crashes, Rate-Limit Sizing & Resiliency**

* **Where:** `generator.​py`, `calibration.​py`  
* **Uncaught `AttributeError` on JSON `null`:** Lines 86 and 91 call `candidate.​get("content", {}).get("parts", [])` and `message.​get("promptFeedback", {}).get("blockReason")`. If the API returns `"content": null`, `"parts": null`, or `"promptFeedback": null`, `AttributeError` escapes the `except` block and crashes the entire `ThreadPoolExecutor` round.  
* **No retries:** Unlike `AnthropicGenerator(max_retries=4)`, `GeminiGenerator` has no retry/​backoff on transient HTTP `429`/`500`/`503`; a single transient error sets `run.​meta["aborted"]` via `_infrastructure_failure` and kills the run. Non-streaming `urlopen(..., timeout=600)` is also brittle for long reasoning calls.  
* **TPM miscalculation:** `measure` sums only `input_tokens + output_tokens`, ignoring Gemini's `thinking_tokens` (recorded at `generator.​py`), which underestimates token rate and can oversize `generate_jobs` into rate limits.  
* **Dead `effort` parameter:** Gemini ignores `effort`, yet `effort` still invalidates `configuration_sha256` in `calibration.​py`.

### **4.2 `lean.​py` Portability, Timeout Races & Resource Overhead**

* **Where:** `lean.​py`  
* **macOS RSS bug (1024× off) & Unix-only `wait4`:** Line 175 computes `usage.​ru_maxrss / 1024` assuming Linux KiB; on macOS `ru_maxrss` is in **bytes**, inflating peak memory by 1024× and breaking `size_workers()` and `max_peak_lean_mb`.  
* **Timeout race condition:** If a process exits normally right as the `threading.​Timer` fires, `timed_out.​set()` marks a succeeded run as timed out (and `os.​killpg` races against process exit/​PID reuse).  
* **Heavy per-attempt overhead:** `run_gate` runs `lean --run lean/​Gate.​lean` (re-elaborating `import Lean`, \~2.3 GB RSS) on every single attempt, and `check_attempt` / `run_canaries` recompile `ZtPreamble` \+ `ZtStatement` (including full `Mathlib`) from scratch in a new tempdir every time. Precompiling `Gate` once as a binary/​library and caching read-only compiled `ZtPreamble`/`ZtStatement` artifacts would cut memory and runtime significantly.

### **4.3 Minor Repository & Reporting Caveats**

* **Unregistered `sqrt-two` problem:** Untracked `problems/​sqrt-two/​problem.​toml` and `golden/​sqrt-two/​no_solution.​lean` are not in `batches/​golden.​toml`, so `ztproof golden` never tests them, an unbatched `ztproof run` would include `sqrt-two` as a production problem, and `README.​md` still lists "Four problems".  
* **Calibration reporting edge cases:** `_previous` sorts calibration runs lexicographically by directory name instead of timestamp; `render` renders legitimate `0`/`0.0` metrics as `n/​a`; `context.​py` validates `mathlib` version only when an import root is literally `"Mathlib"`, ignoring other packages in `lake-manifest.​json`.  
* **Human-review & local cache status (acknowledged in README):** Every pinned Lean statement and `FreyLevelSix` currently has `reviewed_by = ""`, and Mathlib is not cached locally (so `ztproof check` currently fails on `fermat-three` and `class-number` until `lake exe cache get` is run).

---

## **Recommended Priority Order for Fixes**

1. **Immediately isolate Stage 1 & Stage 2 files \+ sandbox Lean** (prevents both the verified 5-stage `ZtStatement.​olean` gate bypass and cross-step `ANTHROPIC_API_KEY`/`GITHUB_TOKEN` theft in `prove.​yml`).  
2. **Split `prove.​yml` into isolated jobs or container-sandboxed verification**, set `persist-credentials: false` on checkout, restrict `push` to `main`, and add `pull_request` to `ci.​yml`.  
3. **Fix the audit/​calibration integrity bugs:** block filing `expect == "not_proved"` controls into `proofs/`, hash working-tree files (not Git index) in `platform_tree_sha256()`, validate `run_id`/`calibration_run`, and check `statement_sha256`/`changed_context()` in `verify_round()`.  
4. **Harden `Gate.​lean`, `context.​py`, and `generator.​py`:** handle compiler-generated matcher aux decls in `Gate.​lean`, parse/​strip comments before checking `maxHeartbeats` (or enforce via Lean/​kernel option hooks), fix Gemini `null`\-handling / retries / `thinking_tokens` TPM accounting, and fix macOS `ru_maxrss` scaling.

