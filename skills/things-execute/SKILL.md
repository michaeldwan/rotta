---
name: things-execute
description: >-
  Drive a things plan or single task to done autonomously — for each leaf
  (in dependency order via `things ready`) implement → validate → code review →
  fresh-eyes acceptance → close → commit. Use when the user says '/things-execute <id>',
  'things-execute <plan-id>', 'build out this plan/task end to end', or hands off a
  things id to run autonomously. Takes a things id (plan or leaf) as argument.
---

# things-execute

Drive a filed `things` plan or single task all the way to done. The id to execute
is in `ARGUMENTS`. Per-leaf engineering procedure lives in `things prime working` —
read it and follow it for each leaf.

> Status: local, under refinement. Not yet baked into `things prime`. When it
> settles, promote it into the binary's prime output and delete this file.

## Worktree — run inside one

All work happens in a dedicated worktree so the run is isolated from the default
branch. Confirm via `git rev-parse --abbrev-ref HEAD` that you're in a dedicated
worktree, not the default-branch checkout.

**Already in a dedicated worktree:** proceed.

**On the default branch:** stop. Print the launch command for the user's harness
and let them relaunch from inside the worktree. Don't create the worktree in
place — that reintroduces the cwd fragility isolation avoids.

Launch commands by harness:

- `wt switch --create -y -x claude execute-<short-id> -- '/things-execute <id>'`
- `wt switch --create -y -x pi execute-<short-id> -- '/things-execute <id>'`
- `wt switch --create -y execute-<short-id>` then start the agent inside it

## Resolve the target

Run `things show <ARGUMENTS> --fields all`.

- **Has children (a plan):** drive the loop below, scoped to this id.
- **No children (a single leaf):** run ONE per-leaf cycle (phases 1–4) on this id;
  plan-level verification is just that leaf's acceptance. A user who hands you a
  leaf id explicitly wants that leaf even if `ready` would hide it behind a blocker
  — but if it's blocked, say so and confirm before overriding.

## Drive loop (plan)

Repeat until `things ready --scope <plan-id>` returns no leaves:

1. **Take the top ready leaf.** Do NOT pre-order the leaves yourself — `ready`
   honors the `blocks` edges, so a blocked leaf stays hidden until its blocker
   closes. Refer to leaves by id and title, never by an invented ordinal.

2. **IMPLEMENT** — the deliverable is a review-clean implementation, not a working
   implementation. A working implementation is an intermediate state. Follow the
   phases below in order, stating your current phase before each transition.

   **Phase 1 — Build.** Read the leaf (`things show <id> --fields all`), read the
   files in the reading list, and implement the deliverables per `things prime working`.

   **Phase 2 — Validate.** Run the project's validation suite — whatever the project
   instructions say (AGENTS.md, mise.toml, package.json, Makefile). Fix what fails.
   If no validation command is discoverable, say so explicitly.

   **Phase 3 — Self-review.** Run a code review per the project's "Finishing work"
   convention (the configured code review skill, not a built-in shortcut). Address
   findings. Repeat until the review is clean AND validation passes. Cap at 3
   review rounds; if still failing, stop and surface the leaf.

   If you cannot run the code review or validation, you must REPORT that — never
   silently skip it.

3. **ACCEPT** — fresh-eyes verification of the leaf's `conditions`. The context that
   did the work cannot verify it. See `things prime verifying` for the walk procedure.

   **If your harness supports spawning a fresh-context agent** (Claude Code subagent,
   Pi `context: "fresh"` reviewer): spawn one. It reads the leaf's conditions from
   `things show <id>`, walks each condition against the artifact, runs the project's
   validation, and returns pass/fail with evidence per condition.

   **If your harness cannot spawn a fresh context** (e.g. OpenCode): do the acceptance
   walk yourself, but re-read the conditions from `things show <id>` first and evaluate
   each one against the artifacts as if seeing them for the first time. State explicitly
   that this is a self-review fallback, not an independent review.

   On any failure, hand the evidence back to step 2. Cap at 2 accept↔implement cycles,
   then surface the leaf to the user.

4. **CLOSE + COMMIT** — `things update <id> --body '{"status":"done","message":"<the walk>"}'`
   (terminal status requires a message: the acceptance walk IS the done message), then
   commit the diff with the leaf id in the message subject.

Re-query `ready` and continue.

## Finish

When `ready` is empty, verify the PLAN's own `outcome` + `conditions`
(`things show <plan-id> --fields all`). This is a real walk, not a formality: the route
morphed leaf by leaf, so all-green children don't prove the plan met its outcome — the
decomposition can drift until every child is done and the plan still misses what it was for.
Walk the plan's conditions against what actually shipped. Use fresh eyes if available,
self-review fallback if not. Report per-condition; close the plan (`status=done` with the
walk as the message) only if they all hold.

**Merge:** do NOT merge automatically. Summarize the run and surface the command
for the user to integrate + clean up (e.g. `wt merge`). Merging to the default
branch is the user's call.

List any condition that needs a manual human check — approval, taste, a
user-facing judgment. Those can't be driven headlessly.

## Constraints

- **Live DB discipline:** any test/scratch `things` invocation uses a throwaway DB
  (`THINGS_DB=$(mktemp -d)/t.db things ...`). The ONLY real writes to the live
  backlog are the `status=done` closes in step 4 and the plan close.
- **Fresh-eyes split:** the agent that writes a leaf never reviews-as-acceptance.
  Use a fresh context when available; fall back to self-review with an explicit
  re-read when not. Self code-review inside phase 3 is fine — the phase 3 acceptance
  walk is the independent gate.
- **Code review** means the project's configured code review skill, never a built-in
  shortcut.
- **Validation** means the project's validation suite, discovered from project
  instructions — not hardcoded.
- **No invented ordinals.** Reference leaves by id/title; the `blocks` edges carry
  order.

## Pi-specific: structured acceptance

When running under Pi with `pi-subagents`, the orchestrator can translate a leaf's
`conditions` into Pi's structured `acceptance` contract for runtime enforcement.
This makes the runtime — not the agent — the enforcer. The agent cannot skip
validation or misreport results.

Read the leaf with `things show <id> --fields all`, extract its `outcome` and
`conditions`, then map them onto the worker launch:

```typescript
subagent({
  agent: "worker",
  async: true,
  task: "Implement things leaf <id>. Run things show <id> --fields all, read the reading-list files, and implement the deliverables per things prime working. The deliverable is a review-clean implementation: build → validate → self-review (per Finishing work).",
  acceptance: {
    // Map each things condition to a criterion
    criteria: [
      "<condition 1 from things show output>",
      "<condition 2 from things show output>",
      "Code review completed per Finishing work convention",
      "Project validation suite passes"
    ],
    evidence: ["changed-files", "commands-run", "validation-output", "residual-risks"],
    // Use the project's actual check command, discovered from project instructions
    verify: [{ id: "check", command: "<project check command>" }],
    stopRules: [
      "Do not guess when the spec is ambiguous — stop and report",
      "Do not skip the code review — report if it cannot be run"
    ],
    maxFinalizationTurns: 3
  }
})
```

Then run fresh-eyes acceptance as a separate reviewer:

```typescript
subagent({
  agent: "reviewer",
  context: "fresh",
  task: "Acceptance review for things leaf <id>. Run things show <id> --fields all, walk each condition against the implementation. Run the project's validation. Report pass/fail with evidence per condition. Do not edit files."
})
```

This is an optimization on top of the same logical workflow, not a different
workflow. Harnesses without structured acceptance fall back to prose instructions.
