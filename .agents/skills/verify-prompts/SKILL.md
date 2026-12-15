---
name: verify-prompts
description: Audit hortus system prompts and tool descriptions for length, structural consistency, and semantic contradictions, run multi-model behavioral LLM test cases, and compare results against baseline. Use before and after editing prompt.ts, instructions.ts, tools.ts, subagents.ts, or eval/cases/.
---

# Verify Prompts

Follow this process whenever changing system prompts or tool descriptions in `src/daemon/engine/prompt.ts`, `src/daemon/engine/instructions.ts`, `src/daemon/engine/tools.ts`, or `src/daemon/engine/subagents.ts`, or when adding or editing cases in `eval/cases/`.

Run the checks **before** editing to establish a baseline, apply the edit, then re-run and **grade and compare the baseline against the edited version yourself**.

## 1. Prompt length and context overhead (baseline vs after)

Inspect the baseline (`HEAD` / pre-edit) and edited versions of every prompt surface and exposed tool schema:

- `Plan` (with and without `webDomain`, with empty vs populated `ContextSnapshot`)
- `Execution` interactive (with and without `webDomain`)
- `Execution` scheduled (`is_scheduled: true`)
- `Subagent` (`explore` and `general`, Plan and Execution)
- `COMPACTION_REQUEST`

Compare before vs after:

- Calculate and report exact character and estimated token deltas (`bytes / 3`, matching `estimateTokens`) for every affected mode — including tool schema size if any tool `description` or parameter description changed.
- Flag unnecessary growth, redundant restatement across `prompt.ts`, `instructions.ts`, and tool `description`s, or verbose wording that dilutes higher-priority rules. Prefer concise, high-signal phrasing or tightening existing lines to keep net overhead small.

## 2. Structural consistency and semantic contradictions (baseline vs after)

Audit the complete prompt text **together with** the exact tool list exposed in each mode (`builtinTools`, `subagentTools`, and `childTools` in `subagents.ts`). When available, delegate this audit to a fresh reviewer subagent so edits are checked with fresh eyes.

Check every mode combination for:

- **Tool availability mismatches:** Every tool named in the prompt must exist in that mode's tool list (no `submit_plan` in Execution, no `request_*` in Scheduled, no `web_restart` in Plan, no `web_*` when `webDomain` is `null`, no `personal_skill_read` in Scheduled or Subagents, no `Bash` assumed for `explore` subagents).
- **Mode and schema alignment:** `PLAN_SECTIONS` matches between `prompt.ts` and `submit_plan`; Plan throwaway-copy wording does not conflict with Execution persistence; Scheduled prompts clearly state nobody will answer questions; Subagent prompts never leak `<workspace-instructions>`, custom instructions, or `<available-skills>`.
- **Direct contradictions:** No rule requires or permits what another rule forbids in the same mode.
- **Instruction hierarchy conflicts:** Nothing weakens or contradicts the precedence order: hortus rules > user messages > custom instructions > approved plan > `AGENTS.md` > untrusted tool/web/data-source content.
- **Conditional blind spots:** Check what the prompt says when optional inputs are empty (0 `AGENTS.md` files, 0 skills, `webDomain` off). Always-on capabilities should not appear nonexistent just because a workspace has zero files yet.

For every finding, quote both conflicting passages (or the prompt passage and the missing/mismatched tool), distinguish pre-existing baseline issues from newly introduced ones, and resolve all contradictions introduced or exposed by the edit.

## 3. Behavioral LLM test cases (`pnpm eval`), rubric grading, and baseline comparison

Use the script harness in `eval/` **only** to execute behavioral test cases that require live LLM calls. Deterministic checks are evaluated by the script; free-text `rubric` criteria (marked `needs_review` in the saved compact JSON report and printed under `Runs requiring rubric review`) are graded directly by you from the saved traces.

1. **Ensure test coverage:**
   - Add target case(s) in `eval/cases/` reproducing the exact real-world task or failure mode being fixed.
   - Ensure regression cases in `eval/cases/regression.ts` cover core behaviors and guard against side effects (such as unsolicited mentions or actions triggered by the new instruction).
   - Write all cases in **English** using **realistic user prompts** that could genuinely occur in real sessions (avoid artificial quizzes or naming internal tools/filenames unless a user naturally would) and generic placeholder names.
2. **Capture the baseline before editing** across the developer's chosen models (e.g. Claude, GPT, Gemini via `--config` / `EVAL_CONFIG` or repeatable `--model`; see `pnpm eval --help` and `--print-config-example`; `--out` defaults to `.tmp/eval/run-<timestamp>.json`):
   ```sh
   pnpm eval --config .tmp/eval-models.json --runs 3 --out .tmp/eval/baseline.json
   ```
   Read `.tmp/eval/baseline.json`, grade every `needs_review` run against its `rubric` criteria using the saved `trace` (`finalText`, `toolCalls`, `approvals`, `writtenFiles`), and confirm the target case(s) reproduce the failure while regression cases establish a clear baseline.
3. **Apply the prompt edit**, re-run Steps 1–2 on the edited prompt, then run `pnpm eval` with the **same models and settings**:
   ```sh
   pnpm eval --config .tmp/eval-models.json --runs 3 --out .tmp/eval/after.json
   ```
4. **Grade and compare `.tmp/eval/baseline.json` vs `.tmp/eval/after.json` directly:**
   Read both JSON reports yourself and produce a structured comparison covering:
   - **Rubric grading:** For every `needs_review` run in both reports, judge each `rubric` criterion as pass/fail with a short exact quote from `trace.finalText` or `trace.toolCalls` as evidence.
   - **Per-model, per-suite pass rates** (`target` and `regression`, combining deterministic checks and your rubric grades, baseline vs after).
   - **Target improvements:** Confirm the target cases moved from failing to passing consistently, quoting the improved behavior (`finalText`, `writtenFiles`, `toolCalls`).
   - **Regressions and variance:** For any case whose pass rate dropped or remained below 100%, inspect `checks`, `toolCalls`, and `finalText` in both files to diagnose whether it is a genuine prompt regression, model variance, or an overly strict check.
   - **Efficiency deltas:** Compare `turns`, `tokensIn`, `tokensOut`, and `usd` per model to catch verbosity spikes or extra tool loops caused by the edit.

Do not consider a prompt change verified until length deltas are acceptable, no new contradictions exist, target cases improve across the tested models, and regressions are explained or fixed.
