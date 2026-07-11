EXECUTING — drive work to its next human review point

You are handed one or more `things` ids (each a plan or a leaf) and told to drive
them as far as an autonomous run can. You are the ORCHESTRATOR: for each leaf,
claim it, hand the engineering to a worker, then hand the goal walk to FRESH EYES.
You do not implement leaves in your own context. The run stops at `reviewable`,
stamped goals in hand — it never closes a thing to `done` on its own; that
transition is a human call. A plan with children therefore
has two human review points: land each reviewable child, then land the now-reviewable
plan.

The per-leaf engineering — what one worker does to take a claimed leaf to a
review-clean implementation — lives in `things prime working`. The worker loads it
and follows it; this topic does not restate that loop. The worker runs working.md's
engineering through self-review and stops there: the fresh-eyes verify and the halt
at reviewable are the orchestrator's, not the worker's (step 3 ACCEPT and step 4
COMMIT below). What lives here is the orchestration around the worker: resolving the
target, choosing isolation, the fan-out, the fresh-eyes ACCEPT split, the caps, the
staged plan review, and worktree/commit/merge.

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
  checkpoint commits beyond the single COMMIT that lands it at reviewable.
- **Multi-leaf closure** (a plan with children, a nested sub-plan, a leaf gated
  by a blocker, or more than one target given at once — each resolves to more
  than one node): FAN OUT subagent-per-leaf, with a checkpoint commit after each
  leaf lands.

Re-derive the closure each loop turn — it's correct under change as leaves land and
the graph shifts. Sequential only; do not run leaves in parallel.

A user who hands you a leaf id explicitly wants that leaf even if `ready` would hide
it behind a blocker — but if it's blocked, say so and confirm before overriding.

**Multiple targets, each reaches reviewable on its own terms.** With several target
ids, resolve one combined frontier via `things ready <id>...`, but each target keeps
its own rule: a plan target passes the closure pause check before Finish, an
independent leaf target is its own lone-leaf closure. Never synthesize a parent spanning the
targets — there is no single halt across unrelated targets. The drive loop below
repeats over the combined frontier until `things ready <id>...` returns no leaves
across ALL targets. An empty frontier is not completion proof: run the closure pause
check before Finish. Finish runs once per plan-target, not once globally.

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

3. **ACCEPT** — fresh-eyes verification of the leaf's goals per
   `things prime verifying`, on the **standard** tier. Spawn a fresh-context agent that
   is NOT the implementer's context; the writer cannot verify its own work, so this fork
   happens even for a lone-leaf in-context run. If your harness cannot spawn a fresh
   context, do the walk yourself but re-read the goals first and evaluate each as
   if seeing the artifact for the first time — and say explicitly that this is a
   self-review fallback, not an independent review.

   The verifier walks every goal against the artifact and stamps a verdict on each,
   nested in that goal's entry on the leaf's `update` payload:
   `things update <id> --body '{"goals":[{"id":"<goal-id>","stamp":{"verdict":"achieved"}}]}'`
   or `things update <id> --body '{"goals":[{"id":"<goal-id>","stamp":{"verdict":"unmet","note":"..."}}]}'`.
   An autonomous run can never close a thing it hasn't stamped this way — a goal
   with no achieved stamp is not done, full stop.

   On any unmet goal, hand the evidence back to step 2. Cap at 2 accept↔implement
   cycles, then surface the leaf to the user.

4. **COMMIT — halt at reviewable.** Once every goal on the leaf is stamped
   `achieved`, release the claim: `things update <id> --body '{"status":"planned"}'`.
   `reviewable` only derives for a `planned` thing — the leaf sat at `active` since
   step 1's claim, and an active thing's frontier mirrors `active` regardless of goal
   state, so this un-claim is what lets `reviewable` derive. It is not a close: it's
   the same kind of durable status transition as the step-1 claim, just releasing it
   rather than taking it. Commit the diff, with the leaf id in the message subject and
   the stamp walk in the body. In a multi-leaf fan-out this is the per-leaf checkpoint
   commit.

   Do not transition `status` to `done`. The run's job ends at reviewable — closing
   is a human call the orchestrator does not make on its own. A reviewable leaf also
   already falls off `things ready`, so the drive loop below moves on to the next
   leaf without any close step.

Re-query `ready` and continue.

## Empty frontier — pause or finish

When `ready <id>...` returns no leaves, inspect each target's completion closure
before doing anything else. The empty result means only that no work is pickable. It
does **not** mean the closure finished: a `planned`/`reviewable` leaf is nonterminal,
and can still block its successor or parent.

For a plan target, start with `things tree <plan-id> --fields all`. For every
nonterminal descendant, follow its incoming `blocks` sources with `things show
<id> --fields all`; include those predecessors and their child_of descendants. Keep
walking until every non-target closure member is accounted for. For a leaf target,
start with `things show <leaf-id> --fields all` and follow its blockers the same way.

- **Any non-target closure member is `reviewable`: stop. Do NOT run Finish or stamp
  the plan. Report the exact reviewable ids and why they still gate the target. A
  human reviews and lands each one, for example:

  ```bash
  things update <leaf-id> --body '{"status":"done","message":"<what the review accepted>"}'
  ```

  Then stop this run. The user resumes with the original target ids; `things ready
  <id>...` derives the newly unblocked leaf and the drive loop continues.
- **Any other non-target closure member is nonterminal:** the target is still open,
  not ready for Finish. Report its blocker and stop or keep driving when it becomes
  ready. Never treat an empty frontier as permission to verify the plan.
- **Every non-target closure member is terminal:** only now is the closure complete.
  Continue to Finish below.

## Finish

After the closure check passes, verify each plan-target that was among the given ids
— this runs once per plan-target, not once globally, and an independent leaf target
has no separate Finish (its lone-leaf closure in the drive loop already stamped it
reviewable). For each plan-target, verify the plan's own goals (`things show
<plan-id> --fields all`). This is a real walk, not a formality: the route morphed leaf
by leaf, so all-green children don't prove the plan met its outcome — the decomposition
can drift until every child is done and the plan still misses what it was for. Walk the
plan's goals against what actually shipped. Use fresh eyes if available (**standard**
tier, same as step 3), self-review fallback if not. Report per-goal, and stamp each
`achieved` or `unmet` exactly as step 3 does.

Once every goal on the plan is stamped achieved, the plan derives `reviewable`:
the closure check already established that every child is terminal. That is the
plan's human review point; the human can land the plan or send it back. The
autonomous run stops before that human decision.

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

List any goal that needs a manual human check — approval, taste, a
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
  mostly against a spec the plan already reasoned through — execution and a goal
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
