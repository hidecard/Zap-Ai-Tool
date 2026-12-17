# Agent v2 — plan, review, test, fix loop

Agent mode now runs as a bounded loop instead of a single pass:

1. **Plan.** The model first returns `{"type":"plan","steps":[...]}` (1–8 short
   steps, validated). The plan is shown in the Agent panel; you can edit the
   steps (one per line), approve, or cancel before anything runs. An invalid
   plan is retried once, then the run stops with no changes.
2. **Iterate.** Each iteration follows the existing bounded action loop
   (file reads, approval-gated terminal proposals, unified-diff or whole-file
   proposals). The approved plan and the iteration count are included in the
   model prompt.
3. **Review gate.** Every proposed patch opens the normal review dialog
   (per-file/per-hunk selection, backup, rollback). Nothing is auto-applied.
   Rejecting a patch sends your feedback back to the model for a revised
   proposal in the next iteration.
4. **Test.** If you set a **test command** in the Agent panel (persisted in
   settings, e.g. `npm test`), it runs after each applied patch through the
   same terminal policy as agent commands: blocked patterns and the optional
   allow-list apply, and unless allow-listed agent commands are pre-approved,
   you confirm each run. Timeout and output caps are the existing terminal
   limits (30 s, 32 KB in the desktop shell).
5. **Fix or stop.** A failing test's summary (ANSI stripped, tail kept,
   capped) is fed back as untrusted data and the model proposes a fix.
   The loop stops when tests pass, when no test command is configured, when
   you cancel (Stop works mid-run, including while a plan/review gate is
   open), or at **max iterations** (default 3, configurable 1–5 in the
   Agent panel). Applied changes from earlier iterations stay backed up, so
   rollback still works after a stopped loop.

The panel shows a timeline: plan steps with status, iteration `n/max`,
patch-review, test results, and the usual step/tool/approval events.

## Safety notes

- Plan text, test output, and file contents are untrusted data in prompts,
  never instructions.
- The test command is user-configured only; the model cannot choose or
  change it, and it cannot bypass the terminal allow-list/blocked patterns.
- Declining the test-command approval finishes the run after the applied
  patch instead of looping.
- Step and time budgets scale with max iterations (10 steps and 3 minutes
  per iteration); revision attempts are shared with validation retries.

## Not yet verified

Real-model plan quality and fix-loop success, packaged-app IPC round trips
for the plan/patch gates, and Windows/macOS runs (CI covers the pure logic
and fake-model loop on Ubuntu + Windows).
