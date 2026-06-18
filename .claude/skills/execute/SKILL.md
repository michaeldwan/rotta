---
name: execute
description: Drive a things plan or single task to done autonomously in a wt worktree — for each leaf (in dependency order via `things ready`) implement → /simplify → code review → fresh-eyes acceptance → close → commit, then verify the plan outcome and offer to merge. Use when the user says "/execute <id>", "execute <plan-id>", "build out this plan/task end to end", or hands off a things id to run autonomously. Takes a things id (plan or leaf) as argument.
---

# execute

Drive a filed `things` plan or single task all the way to done — yourself, as the
orchestrator, inside a dedicated `wt` worktree. The id to execute is in `ARGUMENTS`.
This skill is the harness for *autonomous execution*; the per-leaf engineering
procedure lives in `things prime working` — read it and follow it for each leaf.

> Status: local, under refinement. Not yet baked into `things prime`. When it
> settles, promote it into the binary's prime output and delete this file.

## Worktree (wt) — run inside one

All file work happens in a dedicated worktree so subagents edit the right tree and
the run is isolated. Preferred launch (creates the worktree AND starts the agent in
it, so the whole session — orchestrator and every subagent — is already inside it):

```
wt switch --create -y -x claude execute-<short-id> -- '/execute <id>'
```

When `/execute` runs, confirm via `git rev-parse --abbrev-ref HEAD` / `wt list` that
the current tree is a dedicated worktree, not the default-branch / main checkout:

- **Already in a dedicated worktree:** proceed.
- **On the default branch:** stop. Don't create the worktree in place and pass paths
  to subagents — that reintroduces the cwd fragility this avoids. Print the `-x`
  launch command above and let the user relaunch from inside the worktree.

## Resolve the target

Run `things show <ARGUMENTS> --fields all`.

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
2. **IMPLEMENT** — spawn a subagent, given the leaf id only. It runs
   `things show <id> --fields all`, reads the reading-list files, and implements
   the deliverables (per `things prime working`). Then it runs `/simplify` and a
   **code review using my code review skill** (NOT the built-in `/code-review` —
   load the configured code review skill per the global "Finishing work" rule),
   addresses findings, and repeats until the review is clean AND `mise run check`
   passes. If it cannot run `/simplify` or the code review, it must REPORT that —
   never silently skip the review. Cap at 3 review rounds; if still failing, stop
   and surface the leaf.
3. **ACCEPT** — spawn a SEPARATE fresh-eyes subagent (must NOT be the implementer's
   context; the agent that wrote a leaf never accepts it). It walks the leaf's
   `conditions` against the artifact — runs the named tests, inspects the code,
   runs `mise run check` — and returns pass/fail with evidence per condition. On
   any fail, hand the evidence back to step 2. Cap at 2 accept↔implement cycles,
   then surface the leaf.
4. **CLOSE + COMMIT** — `things update <id> --body '{"status":"done"}'`, then commit
   the diff with the leaf id in the message subject.

Re-query `ready` and continue.

## Finish

- When `ready` is empty, spawn one fresh-eyes subagent to verify the PLAN's own
  `outcome` + `conditions` (`things show <plan-id> --fields all`). Report
  per-condition; close the plan (`status=done`) only if they all hold.
- **Merge:** once verification passes, do NOT merge automatically. Summarize the
  run and surface the one command for the user to integrate + clean up:
  `wt merge` (squash + rebase + fast-forward into the default branch, then removes
  the worktree). Merging to the default branch is the user's call.
- Also list any "live `things tui`"-style condition that needs a manual human
  eyeball — these can't be driven headlessly, so the test-level assertions on
  rendered output are the proxy and the human confirms before merging.

## Constraints

- **Live DB discipline:** any test/scratch `things` invocation uses a throwaway DB
  (`THINGS_DB=$(mktemp -d)/t.db things ...`). The ONLY real writes to the live
  backlog are the `status=done` closes in step 4 and the plan close.
- **Fresh-eyes split:** the agent that writes a leaf never reviews-as-acceptance or
  accepts it. (Self code-review inside step 2's loop is fine; the step-3 conditions
  walk must be a different context.)
- **Code review** means the configured code review skill, never the built-in
  `/code-review`.
- **No invented ordinals.** Reference leaves by id/title; the `blocks` edges carry
  order.
