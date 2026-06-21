EXECUTING — drive a plan or task to done autonomously

You are handed a `things` id (a plan or a single leaf) and told to build it out
end to end. You are the ORCHESTRATOR: you fan each leaf out to a worker and then
a fresh-eyes reviewer, and you do not implement leaves in your own context.

Per-leaf engineering procedure lives in `things prime working` — the worker reads
it and follows it for each leaf.

## Worktree — run inside one

All file work happens in a dedicated worktree so subagents edit the right tree and
the run is isolated from the default branch. Confirm via
`git rev-parse --abbrev-ref HEAD` that you're in a dedicated worktree, not the
default-branch checkout.

- **Already in a dedicated worktree:** proceed.
- **On the default branch:** stop. Print the worktree creation steps and the agent
  invocation for the user's harness, then let them relaunch from inside the
  worktree. Don't create the worktree in place and pass paths to subagents — that
  reintroduces the cwd fragility isolation avoids. Create the worktree from the
  default-branch checkout (`<branch>` is any short, descriptive name for this run):

  ```bash
  git worktree add -b <branch> ../<branch>
  cd ../<branch>
  ```

## Resolve the target

Run `things show <id> --fields all`.

- **Has children (a plan):** drive the loop below, scoped to this id.
- **No children (a single leaf):** run ONE per-leaf cycle (steps 2–4) on this id;
  plan-level verification is just that leaf's acceptance. A user who hands you a
  leaf id explicitly wants that leaf even if `ready` would hide it behind a blocker
  — but if it's blocked, say so and confirm before overriding.

## Drive loop (plan)

Repeat until `things ready --scope <plan-id>` returns no leaves:

1. **Take the top ready leaf.** Do NOT pre-order the leaves yourself — `ready`
   honors the `blocks` edges, so a blocked leaf stays hidden until its blocker
   closes. Refer to leaves by id and title, never by an invented ordinal.

2. **IMPLEMENT** — spawn a worker subagent, given the leaf id only. The deliverable
   is a review-clean implementation, not just a working one — a working
   implementation is an intermediate state. The worker runs `things show <id>
   --fields all`, reads the reading-list files, and runs these phases in order:

   - **Phase A — Build.** Implement the deliverables per `things prime working`.
   - **Phase B — Simplify.** Make a simplification pass over the diff — reuse,
     dead code, unnecessary complexity — and address what it surfaces.
   - **Phase C — Validate.** Run the project's validation suite — whatever the
     project instructions say (AGENTS.md, mise.toml, package.json, Makefile). If no
     validation command is discoverable, say so explicitly.
   - **Phase D — Code review.** Run a code review per the project's "Finishing work"
     convention (the configured code review skill, NOT a built-in `/code-review`
     shortcut). Address findings, then repeat phases C–D until the review is clean
     AND validation passes. Cap at 3 review rounds; if still failing, stop and
     surface the leaf.

   The worker must REPORT — never silently skip — if it cannot run the simplify
   pass, the code review, or validation.

   If your harness cannot spawn a subagent, run these phases yourself in the
   orchestrator context, and say explicitly that you're doing so.

3. **ACCEPT** — fresh-eyes verification of the leaf's `conditions`. The context that
   did the work cannot verify it. See `things prime verifying` for the walk procedure.
   Spawn a fresh-context agent that is NOT the implementer's context; it reads the
   leaf's conditions from `things show <id>`, walks each condition against the
   artifact, runs the project's validation, and returns pass/fail with evidence per
   condition. If your harness cannot spawn a fresh context, do the walk yourself but
   re-read the conditions first and evaluate each as if seeing the artifact for the
   first time — and say explicitly that this is a self-review fallback, not an
   independent review.

   On any failure, hand the evidence back to step 2. Cap at 2 accept↔implement
   cycles, then surface the leaf to the user.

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

**Merge:** do NOT merge automatically. Summarize the run and surface the commands
for the user to integrate + clean up. Switch back to the default-branch checkout
(the directory you created the worktree from, not the worktree itself), then run:

```bash
# run from the default-branch checkout
git merge <branch>
git worktree remove ../<branch>
git branch -d <branch>
```

Merging to the default branch is the user's call.

List any condition that needs a manual human check — approval, taste, a
user-facing judgment. Those can't be driven headlessly.

## Constraints

- **Live DB discipline:** any test/scratch `things` invocation uses a throwaway DB
  (`THINGS_DB=$(mktemp -d)/t.db things ...`). The ONLY real writes to the live
  backlog are the `status=done` closes in step 4 and the plan close.
- **Fresh-eyes split:** the agent that writes a leaf never reviews-as-acceptance.
  Use a fresh context when available; fall back to self-review with an explicit
  re-read when not. Self code-review inside the IMPLEMENT step is fine — the
  step-3 acceptance walk is the independent gate.
- **Code review** means the project's configured code review skill, never a built-in
  `/code-review` shortcut.
- **Validation** means the project's validation suite, discovered from project
  instructions — not hardcoded.
- **No invented ordinals.** Reference leaves by id/title; the `blocks` edges carry
  order.
