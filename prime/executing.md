EXECUTING — drive a target's whole closure to done, halt only at the target itself

You are handed one or more `things` ids (each a plan or a leaf) and told to drive
them as far as an autonomous run can. You are the ORCHESTRATOR: for each leaf,
claim it, hand the engineering to a worker, then — for a leaf that carries goals —
hand the walk to FRESH EYES. You do not implement leaves in your own context.
Everything INSIDE a target's closure — every leaf, every blocker, every nested
sub-plan — auto-lands: once its goals are stamped achieved, or once the worker
hands back a clean diff on a TASK, which carries none, you close it to `done` and
commit. The fresh-eyes
stamp IS the acceptance; closing that verified work is the orchestrator's job, not a
step you hand back to the user. The run halts exactly once per target, at the
target's OWN `reviewable` — landing the given target is the human's single review
point, and the one close the orchestrator never makes on its own.

The per-leaf engineering — what one worker does to take a claimed leaf to a
review-clean implementation — lives in `things prime working`. The worker loads it
and follows it; this topic does not restate that loop. The worker runs working.md's
engineering through self-review and stops there: the fresh-eyes verify and the leaf
close are the orchestrator's, not the worker's (step 3 ACCEPT and step 4 CLOSE
below). What lives here is the orchestration around the worker: resolving the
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
its own rule: a plan target is Finished — its own goals verified, then left at
`reviewable` — once its interior lands; an independent leaf target reaches `reviewable`
as its own lone-leaf closure. Never synthesize a parent spanning the targets — there is
no single halt across unrelated targets. The drive loop below repeats over the combined
frontier until `things ready <id>...` returns no leaves across ALL targets — at which
point every target reads `reviewable` (the run is complete) or the run is stuck (surface
it). Finish runs once per plan-target, not once globally.

## Drive loop

Repeat until `things ready <id>...` returns no leaves:

1. **Pick and claim the top ready leaf.** Take the top frontier leaf (don't pre-order
   them yourself — `ready` honors the `blocks` edges, so a blocked leaf stays hidden
   until its blocker closes; refer to leaves by id and title, never by an invented
   ordinal). Claim it immediately: `things claim <id>` — the leaf carries the `claimed`
   signal and drops out of `ready`, so a concurrent picker reading the same store won't
   re-grab it. A claim is local runtime state: it stamps session + time in the claims
   table and never touches the leaf's own row, so claiming is not an edit.

   The claim is the orchestrator's — a worker's own PICKUP claim per `things prime
   working` is then an idempotent no-op. That no-op is what same-session reclaim
   buys: re-claiming a leaf your session already holds succeeds, so the worker
   never has to know whether the orchestrator got there first.

   **The claim can be refused.** Only one session holds a leaf at a time, so
   `things claim` is a gate, not a formality — never treat it as one and start
   working on a leaf whose claim errored. Two refusals:

   - `claim_held` — another session got there first. `detail.holder` names it.
     Discard the pick, rerun `things ready <id>...`, and take the next leaf; the
     held leaf is gone from `ready` already. Do NOT `things release` it to take it
     for yourself: release is unrestricted, so that silently evicts an agent who
     is mid-implementation.
   - a terminal leaf — done or canceled, so there is nothing left to work.
     Something closed it since your `ready` read. Rerun `ready`.

   Both stream as a JSONL error object on stdout, positionally aligned with the
   arguments, and exit non-zero. In a multi-id claim, read per line: the other
   claims still landed.

2. **IMPLEMENT** — first, is the thing you picked a container: `type=plan` WITH child_of
   children? A plan surfaces in `ready` only once all its children are terminal, so
   its work already shipped as those children — there's nothing to build. Skip straight
   to step 3 ACCEPT to walk its OWN goals, then close it in step 4 like any other
   interior member; a given target-plan is the one exception — it halts at Finish
   instead of closing. Otherwise it's a leaf: spawn a worker subagent, given the leaf
   id only, on the **standard**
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
   `things prime verifying`, on the **standard** tier. This step is for a leaf of
   `type=plan`; a TASK carries no goals, so there is nothing to walk and nothing to
   stamp — take the worker's report and go straight to step 4. What checks a task is
   the goals of the plan holding it, walked at Finish, so a task closing on its
   worker's word is the model working, not a gap. Spawn a fresh-context agent that
   is NOT the implementer's context; the writer cannot verify its own work, so this fork
   happens even for a lone-leaf in-context run. If your harness cannot spawn a fresh
   context, do the walk yourself but re-read the goals first and evaluate each as
   if seeing the artifact for the first time — and say explicitly that this is a
   self-review fallback, not an independent review.

   The verifier walks every goal against the artifact and stamps a verdict on each,
   nested in that goal's entry on the leaf's `update` payload:
   `things update <id> --body '{"goals":[{"id":"<goal-id>","stamp":{"verdict":"achieved"}}]}'`
   or `things update <id> --body '{"goals":[{"id":"<goal-id>","stamp":{"verdict":"unmet","note":"..."}}]}'`.
   An autonomous run can never close a thing that HAS goals without stamping them this
   way — a goal with no achieved stamp is not done, full stop.

   On any unmet goal, hand the evidence back to step 2. Cap at 2 accept↔implement
   cycles, then surface the leaf to the user.

4. **CLOSE and COMMIT.** Close the member — a task once its worker hands back, a plan
   (a leaf plan, or an interior sub-plan routed here by step 2) once every one of its
   goals is stamped `achieved`:
   `things update <id> --body '{"status":"done","message":"<what the fresh-eyes walk accepted>"}'`.
   For a plan the achieved stamps are what make the close legal — `done` is rejected
   unless every goal is achieved and fresh — and the fresh-eyes walk from step 3 is the
   acceptance behind it. A task has no such gate: the message alone lands it. Either way,
   inside a target's closure the orchestrator closes verified work, it does not hand
   a reviewable leaf back to the user. Closing clears the leaf's claim on its own, so
   there's no separate `things release`. Then commit the diff, with the leaf id in the
   message subject and the stamp walk in the body. In a multi-leaf fan-out this is the
   per-leaf checkpoint commit.

   The one thing you do NOT close this way is a given TARGET, and this step-4 close is
   the only place that distinction bites. A target is picked by the loop like anything
   else — a leaf target once you've implemented it, a target plan once its last child
   lands and it flips from `blocked` to `ready` (step 2 sent that picked plan straight to
   ACCEPT). But here you do not close it: with its own goals stamped `achieved` it reads
   `reviewable`, and landing it `done` is the human's call — the run's one halt per
   target. Verifying a target plan's own goals is Finish, below. A closed non-target
   member falls off `things ready`, so the drive loop moves on.

Re-query `ready` and continue.

## Rerouting — adapt the path, never the target

Execution learns things the plan didn't foresee: a task turns out unnecessary, a new step
becomes needed, a spike settles which way to go. Adapting to that is the job, not a
deviation — the PATH (which tasks, in what order) is free to reroute. What you do not
touch is the TARGET: the plan's goals, fixed at planning. Rerouting the path is
execution; changing the target is re-planning. If a goal turns out wrong, unreachable, or
was never right, that is not yours to edit — halt and return to the human with what you
found. Never quietly rewrite a goal to match what got built; that turns a missed goal
into a faked one.

Every discovery sorts one of two ways. What stands in the way of the plan's goals becomes
a task now — file it, parent it under the plan, and wire its `blocks` order into the run
this iteration. Everything else is captured as an observation under the plan (`child_of`),
in context, where it waits out of `ready` for review — not saved up for a handoff, not
spun into fresh work mid-run. A task that turns out unnecessary is canceled and linked to
whatever supersedes it, or simply closed if nothing does.

## Empty frontier — complete or stuck

The loop halts on its own the moment it reaches a given target: step 4 leaves the
target at `reviewable` instead of closing it, and that halt is the end of the run for
that target. So when `ready <id>...` returns no leaves, the run has either finished or
jammed — check each target's frontier (`things show <id> --fields all`) to tell which.
First, one resume check: if any NON-target member reads `reviewable` — an interrupted
earlier run verified it but never closed it — close it now (its goals are already
stamped) and re-query `ready`. A clean run never leaves one there; a resumed one can.

- **Every target reads `reviewable`** (and every other closure member is terminal): the
  run is complete. The loop verified each target's own goals and left it at `reviewable`
  for the human; nothing is left to auto-land. Report the run and hand the targets over
  (Merge, below).
- **A target is still nonterminal with nothing pickable:** the run is stuck — a closure
  member could not auto-land and the target is blocked behind it. Find it: for a plan
  target start with `things tree <plan-id> --fields all`, for a leaf target `things show
  <leaf-id> --fields all`; for every nonterminal member follow its incoming `blocks`
  sources (`things show <id> --fields all`) and their child_of descendants until every
  member is accounted for. The stuck member is a goal that's human-checkable (approval,
  taste, a user-facing call), or one still `unmet` after the step-3 accept↔implement
  cap. Stop and surface it: report the exact ids and what blocks each, with a
  recommendation. This is the run raising a decision it can't make, not the normal halt.
  The user resolves it and resumes with the original target ids; `things ready <id>...`
  re-derives the now-unblocked work and the loop continues.

## Finish

Finish is what the loop does when the thing it picked is a given plan-target: step 2
sent it here the moment its last child landed and it flipped to `ready`. Verify the
plan's own goals (`things show <plan-id> --fields all`) — this runs once per plan-target,
not once globally. It's a real walk, not a formality: the route morphed leaf by leaf, so
all-green children don't prove the plan met its outcome — the decomposition can drift
until every child is done and the plan still misses what it was for. Walk the plan's
goals against what actually shipped. Use fresh eyes if available (**standard** tier, same
as step 3), self-review fallback if not. Report per-goal, and stamp each `achieved` or
`unmet` exactly as step 3 does. An independent leaf target has no separate Finish — step
3 already walked its own goals in the loop; step 4 just left it at `reviewable`.

**Run the project's standing quality bar over the whole diff.** Goal verification is
per-outcome; the bar is the project's own checks — tests, a code review over the whole of
what changed — run against everything this run produced together, not one leaf at a time.
Read the project's instructions for what it declares. `things` defines the slot, never
the content: a project that declares no bar gets no invented ceremony, and you run
nothing. Ensure each declared check has a green record for the CURRENT diff — run only
what's missing or stale, where stale means the diff moved since the recorded run. Record
each run as a comment on the plan: what ran, the diff it ran against, the result — a
record a reviewer can read back, not just a claim it passed.

**Sweep the observations the run piled up.** Execution captures discoveries as
observations under the plan (see Rerouting and `things prime working`), and an open
`child_of` observation holds the plan out of `reviewable` exactly as an open task does.
Each one must be resolved before the plan can finish — see `things prime review` for how
(addressed, dismissed, or unlinked to defer). A plan that verifies clean but still
carries an open observation is not reviewable; the sweep is what clears it.

Once every goal on the plan is stamped achieved and no open `child_of` child remains —
the sweep clears the last observations — the plan derives `reviewable`. The quality-bar
runs live as comments on the plan: evidence a human reviewer reads, not a gate the tool
enforces. That `reviewable` is the plan's human review point; the human can land the plan
or send it back. The autonomous run stops before that human decision.

You do not spin up a fresh agent for that review. The run halts, but you are still the
session holding the diff and the observations you swept — when the human comes back with
feedback, you continue into `things prime review` from right here and keep all of it. A
fresh load of that topic is only for a human returning cold to a `reviewable` plan later.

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
- **Validation and code review** are the project's own, discovered from its instructions,
  never hardcoded — the same suite and configured review skill a worker runs per leaf
  (`things prime working`), here run over the whole diff at Finish.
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
  call. Pass the tier's model through your harness's spawn-tool model parameter; if there
  is no such lever, run that step in the orchestrator's own session and say so.
