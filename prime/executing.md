EXECUTING — drive one or more plans/tasks to done autonomously

You are handed one or more `things` ids (each a plan or a leaf) and told to build
them out end to end. You are the ORCHESTRATOR: for each leaf you claim it, hand the
engineering to a worker, then hand the conditions walk to FRESH EYES. You do not
implement leaves in your own context.

The per-leaf engineering — what one worker does to take a claimed leaf to a
review-clean implementation — lives in `things prime working`. The worker loads it
and follows it; this topic does not restate that loop. The worker runs working.md's
engineering through self-review and stops there: the fresh-eyes verify and the close
are the orchestrator's, not the worker's (step 3 ACCEPT and step 4 CLOSE below). What
lives here is the orchestration around the worker: resolving the target, choosing
isolation, the fan-out, the fresh-eyes ACCEPT split, the caps, the plan-level close,
and worktree/commit/merge.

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

## Resolve the target — and let it pick isolation

Run `things ready <id>...` — one or more target ids, plans and/or leaves. It
returns the combined actionable frontier across all targets (see the header's
`things ready`). The closure's cardinality, not a user knob, picks isolation:

- **Lone-leaf closure** (a single leaf with no open prerequisites): run the cycle
  IN-CONTEXT — claim, engineer, then fork one fresh-eyes verify subagent (step 3). No
  checkpoint commits beyond the single close.
- **Multi-leaf closure** (a plan with children, a nested sub-plan, a leaf gated
  by a blocker, or more than one target given at once — each resolves to more
  than one node): FAN OUT subagent-per-leaf, with a checkpoint commit after each
  leaf lands.

Re-derive the closure each loop turn — it's correct under change as leaves land and
the graph shifts. Sequential only; do not run leaves in parallel.

A user who hands you a leaf id explicitly wants that leaf even if `ready` would hide
it behind a blocker — but if it's blocked, say so and confirm before overriding.

**Multiple targets, each closes on its own terms.** With several target ids, resolve
one combined frontier via `things ready <id>...`, but each target keeps its own
closure rule: a plan target closes at the plan level (Finish, below), an independent
leaf target is its own lone-leaf closure. Never synthesize a parent spanning the
targets — there is no single close across unrelated targets. The drive loop below
repeats over the combined frontier until `things ready <id>...` returns no leaves
across ALL targets; Finish / plan-level close runs once per plan-target, not once
globally.

## Drive loop

Repeat until `things ready <id>...` returns no leaves:

1. **Pick and claim the top ready leaf.** Take the top frontier leaf (don't pre-order
   them yourself — `ready` honors the `blocks` edges, so a blocked leaf stays hidden
   until its blocker closes; refer to leaves by id and title, never by an invented
   ordinal). Claim it immediately: `things update <id> --body '{"status":"active"}'` —
   a durable status=active transition that stamps your session/host/time as synced
   provenance, the mutex against another session re-picking it.

   The claim is the orchestrator's — a worker's own PICKUP claim per `things prime
   working` is then an idempotent no-op.

2. **IMPLEMENT** — spawn a worker subagent, given the leaf id only, on the **standard**
   tier by default. Read the leaf spec before spawning; elevate that one leaf to **deep**
   by your own judgment when it's genuinely hard — a per-run call, not a schema tag,
   nothing in the leaf's fields marks it. The worker reads the spec
   (`things show <id> --fields all` plus the reading-list files) and follows
   `things prime working` to take the claimed leaf to a review-clean implementation:
   build, simplify, validate, code review, repeated until the review is clean and
   validation passes (capped at 3 rounds). The worker reports rather than silently
   skipping a step, and hands back a clean diff — it does not verify or close; those
   are steps 3 and 4 here. If your harness cannot spawn a subagent, follow
   `things prime working` yourself in the orchestrator context and say explicitly that
   you're doing so. The claim in step 1 already happened either way.

3. **ACCEPT** — fresh-eyes verification of the leaf's `conditions` per
   `things prime verifying`, on the **standard** tier. Spawn a fresh-context agent that
   is NOT the implementer's context; the writer cannot verify its own work, so this fork
   happens even for a lone-leaf in-context run. If your harness cannot spawn a fresh
   context, do the walk yourself but re-read the conditions first and evaluate each as
   if seeing the artifact for the first time — and say explicitly that this is a
   self-review fallback, not an independent review.

   On any failure, hand the evidence back to step 2. Cap at 2 accept↔implement
   cycles, then surface the leaf to the user.

4. **CLOSE + COMMIT** — `things update <id> --body '{"status":"done","message":"<the walk>"}'`
   (terminal status requires a message: the acceptance walk IS the done message), then
   commit the diff with the leaf id in the message subject. In a multi-leaf fan-out
   this is the per-leaf checkpoint commit. If the leaf you're closing was the last
   non-canceled addresser of an observation, that observation auto-closes to done in the
   same transaction and the update output reports it under `effects`, an entry with
   relation `resolved_evidence` (`{record: {id, status:"done"}, reason: "addressed by
   <id>"}`) — no separate close needed; note it in the run summary.

Re-query `ready` and continue.

## Finish

When `ready <id>...` returns no leaves across all targets, close each plan-target
that was among the given ids — this runs once per plan-target, not once globally,
and an independent leaf target has no separate Finish (its lone-leaf closure in the
drive loop already closed it). For each plan-target, verify the plan's own `outcome`
+ `conditions` (`things show <plan-id> --fields all`). This is a real walk, not a
formality: the route morphed leaf by leaf, so all-green children don't prove the plan
met its outcome — the decomposition can drift until every child is done and the plan
still misses what it was for. Walk the plan's conditions against what actually
shipped. Use fresh eyes if available (**standard** tier, same as step 3), self-review
fallback if not. Report
per-condition; close the plan (`status=done` with the walk as the message) only if
they all hold.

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
- **Model — you pick it, before each spawn, from where the demand sits.** The spawns
  above don't all deserve the same model. Reason in functional tiers so this doesn't
  rot as models ship: cheap = the fastest small model, standard = the default
  workhorse, deep = the most capable. Where the demand is: IMPLEMENT and ACCEPT run
  mostly against a spec the plan already reasoned through — execution and a conditions
  check, not open-ended comprehension — so standard carries them; a genuinely hard
  leaf earns deep, and you read the spec before spawning, so you know which. The
  orchestrator loop itself is dispatch and judgment, not comprehension load, so it
  runs on whatever your session is on; prime doesn't pin it. You hold the knob: decide
  the model before each spawn and pass one your harness is actually configured for.
  When you can't confidently name a configured model for a tier, let the spawn inherit
  your session's model and say so. Inheriting is a fallback, not a free default: an
  expensive session that inherits everywhere runs the whole per-leaf fan-out at that
  price. So prefer a cheaper configured model for the mechanical steps (IMPLEMENT,
  ACCEPT) when you can name one — and when you can't, inheriting is still the right
  call. Mechanism is harness-specific: see the overlay for your harness.
