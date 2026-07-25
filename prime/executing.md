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
frontier until `things ready <id>...` returns no leaves across ALL targets. Empty
frontier then separates completed targets, plan targets whose changed work needs Finish,
and genuinely stuck work. Finish runs once per plan-target, not once globally.

One caveat the per-target rule doesn't cover: targets can share artifacts, and a goal's
achievement goes stale only when its OWN subtree changes — a sibling target editing the same
code won't stale it. So a target left at `reviewable` isn't final while another is still
landing. Before reporting all targets reviewable, let the combined diff across every target
stop moving, then re-walk the goals of any earlier-verified target whose artifacts a later
target touched — when you can't cheaply tell which those are, re-walk them all. It's the
multi-target form of verifying goals once the diff has stopped moving: here the diff that must
settle is the combined one across all targets.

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
   children? A plan surfaces in `ready` only once each direct task/plan child -- and the
   first task/plan reached through any observation-only path -- is terminal. Open
   observations may remain, but they can't hide open committed work; step 4 preserves
   them for the given target's Review. The committed rows at this boundary already
   shipped, so skip straight to step 3 ACCEPT to walk the plan's OWN goals, then close
   it like any other interior member; a given target-plan is the one exception — it
   halts at Finish instead of closing. Otherwise it's a leaf: spawn a worker subagent, given the leaf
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

   A `human_checkable` goal is the one the verifier leaves alone: approved and never
   achieved, it blocks nothing, so walk the rest and carry it forward unstamped for the
   human (`things prime verifying`). It does keep the leaf out of `done` — that is the
   point — so step 4 can't close that leaf, and the leaf staying open holds the target.
   That is the halt the goal's author asked for by putting it there. One case does hold the plan: a goal the human already accepted
   lapses back to `approved` with `is_stale` when fresh committed work lands under the
   plan, and that reads `blocked` until they look again. Move on to whatever else is
   ready; if the leaf is the last thing holding the target, Empty frontier surfaces it
   below.

   On any unmet goal, hand the evidence back to step 2. Cap at 2 accept↔implement
   cycles, then surface the leaf to the user.

4. **CLOSE and COMMIT.** Before closing any NON-target task or plan, inspect its
   `child_of` subtree and preserve every open observation its `done` gate would count.
   This sweep applies even when a task still reads `ready` after its worker returns.
   They belong in the given target's Review, not in an autonomous disposition and not
   under a member that must close. Move the topmost open observation branch on each
   affected `child_of` path to the single given PLAN target whose completion closure
   brought this member into the run. A moved observation carries its descendants, so
   do not flatten the branch.

   Read the observation's actual live `child_of` parents first
   (`things show <observation> --fields all`) — do not assume it has exactly one. Sort
   them into three groups:
   - parents inside the non-target member's own closing subtree (the member itself, or
     one of its committed descendants) — these are what you're moving the observation
     off of;
   - the given target itself, if the observation is already attached to it;
   - anything else — a parent that is neither inside the closing subtree nor the given
     target.

   If there's a parent in that third group, stop and surface the observation with it:
   moving the observation would leave it attached to both the given target and that
   unrelated parent, a shared boundary the target's `done` gate rejects regardless of
   ownership — the target would sit blocked on an observation nobody can see is holding
   it, and there is no unrelated-target Review to disposition it. Otherwise, build one
   `things apply` transaction: unlink every parent from the first group, and link the
   given target only if it isn't already there (an observation already attached to the
   target needs no `link` op — the transaction is unlink-only for it):

   ```jsonl
   {"op":"link","source":"<observation>","target":"<given-plan-target>","type":"child_of"}
   {"op":"unlink","source":"<observation>","target":"<old-parent>","type":"child_of"}
   ```

   (one `unlink` line per parent in the first group.)

   A task-target run has no Review stage to receive a moved observation, and a member
   shared by several given targets has no single correct Review owner — in either case
   there is no valid target to move to, so stop and surface the observations with the
   candidate target ids instead of moving them. Never close, cancel, defer, or refine an
   observation here; those are Review decisions. Re-read the non-target member after the
   move. An observation-only branch leaves a plan's achievement fresh. If the branch
   contains committed descendants, moving it changes the committed subtree, and the
   resulting stale achievement goes back through step 3 ACCEPT before close.

   Then close the member — a task once its worker hands back, a plan (a leaf plan, or an
   interior sub-plan routed here by step 2) once every one of its goals is stamped
   `achieved`:
   `things update <id> --body '{"status":"done","message":"<what the fresh-eyes walk accepted>"}'`.
   For a plan the achieved stamps are what make the close legal — `done` is rejected
   unless every goal reads `achieved` — and the fresh-eyes walk from step 3 is the
   acceptance behind it. A member whose remaining goal is `human_checkable` and unachieved
   is the one you leave open: only the human's verdict can make its close legal, so don't
   force it and don't stamp it yourself. A task has no such gate: the message alone lands it. Either way,
   inside a target's closure the orchestrator closes verified work, it does not hand
   a reviewable leaf back to the user. Closing clears the leaf's claim on its own, so
   there's no separate `things release`. Then commit the diff, with the leaf id in the
   message subject and the stamp walk in the body. In a multi-leaf fan-out this is the
   per-leaf checkpoint commit.

   The one thing you do NOT close this way is a given TARGET, and this step-4 close is
   the only place that distinction bites. A leaf target is picked by the loop like
   anything else. A plan target normally surfaces once its last child lands; if that
   completed work made an earlier achievement stale, it deliberately stays `blocked`
   instead, and Empty frontier routes it to Finish. Either way, you do not close the
   target: with its own goals freshly stamped `achieved` it reads `reviewable`, and
   landing it `done` is the human's call — the run's one halt per target. A closed
   non-target member falls off `things ready`, so the drive loop moves on.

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
a task now — parent it under the plan and wire its `blocks` order into the run this
iteration. If a captured observation already describes that blocker, grow THAT row into the
task — retype it in place, the way refining adopts an observation as work
(`things prime planning`) — rather than filing a fresh task beside it and orphaning the
observation. Everything else is captured as an observation under the plan (`child_of`),
in context, where it waits out of `ready` for review — not saved up for a handoff, not
spun into fresh work mid-run. A task that turns out unnecessary is canceled and linked to
whatever supersedes it, or simply closed if nothing does.

Reshaping the graph — refining an observation into work, retyping a row, rewriting a
title or body — is a decision, made where a run steps out to decide: planning, picking up
the next work, review, or a human directive like "fix this." An execution run in flight
carries out decided work and leaves captured observations untouched for Review. The one
exception is a blocker it must adopt as a task this iteration — grown in place as above.
That's not a fresh reshaping decision; it's the form that reroute takes.

## Empty frontier — complete or stuck

The loop halts on its own the moment it reaches a given target: step 4 leaves the
target at `reviewable` instead of closing it, and that halt is the end of the run for
that target. So when `ready <id>...` returns no leaves, the run has finished, reached
verification after completed work changed, or jammed. Inspect each target and its
committed descendants with `things show <id> --fields all` and
`things tree <id> --fields all`.

First, one resume check: if any NON-target member reads `reviewable` — an interrupted
earlier run verified it but never closed it — run step 4's observation move, close the
member, and re-query `ready`. Its goals are already stamped, but moving a branch with
committed descendants can stale that achievement and route it back through ACCEPT. A
clean run never leaves one there; a resumed one can.

A member reading `reviewable` with an unachieved `human_checkable` goal is NOT that case
— it has no achieved stamp, so step 4 can't close it, and it isn't meant to. WHERE A
`human_checkable` GOAL IS AUTHORED IS WHERE THE RUN HALTS. Leave the member open, stop
driving that branch, and carry it into the halt report below for the human's verdict.

Before you do, check it was actually built: a plan whose goals are ALL `human_checkable`
reads `reviewable` from the moment it is approved, because no goal on it is one an agent
could walk. If nothing was built, that is a planning defect — the plan describes nothing
an agent can verify. Route it through step 2 IMPLEMENT and file an observation saying the
plan wants at least one agent-checkable goal.

Next, route any plan blocked ONLY because completed committed work made at least one
achieved goal stale. Other goals may still be fresh at `approved`; Finish walks all of
them. This state deliberately does not read `ready`: the frontier keeps the plan
`blocked` with `goal_unapproved` until fresh verification. It is safe to recognize only
when all of these are true:

- every task/plan in its `child_of` subtree is terminal;
- every own goal reads `state:"approved"` or `state:"achieved"`;
- at least one goal reads `state:"approved"` with `is_stale:true` — an achievement that
  lapsed when the committed subtree moved, which is what Finish re-verifies; and
- the `frontier_reasons` set consists exactly of `goal_unapproved` entries naming those
  stale goals.

An edited goal reads `state:"declared"`, so the state condition alone keeps re-planning
out — edited goal text is not a Finish shortcut. Exact reason matching prevents an open child,
blocker, or other unsettled goal from being hidden by the stale achievement. Claim the plan
before routing it; same-session reclaim is idempotent, and a refusal remains the step-1 gate.
For a NON-target plan that meets these conditions, route it to step 3 ACCEPT and then
step 4 CLOSE. For a given plan target, route it to Finish. Re-query `ready` after the
routed plan lands or becomes `reviewable`.

- **Every target reads `reviewable`** (and every committed closure member is terminal):
  the run is complete. Open observations may remain for Review. The loop verified each
  target's own goals and left it at `reviewable` for the human; nothing is left to
  auto-land. Report the run and hand the targets over
  (Merge, below).
- **A target is still nonterminal with nothing pickable:** the run is stuck — a closure
  member could not auto-land and the target is blocked behind it. Find it: for a plan
  target start with `things tree <plan-id> --fields all`, for a leaf target `things show
  <leaf-id> --fields all`; for every nonterminal member follow its incoming `blocks`
  sources (`things show <id> --fields all`) and their child_of descendants until every
  member is accounted for. The stuck member is a goal still `unmet` after the step-3
  accept↔implement cap, or a member left open by an unachieved `human_checkable` goal —
  nothing an agent does can close that one, since the verdict is the human's. Stop and
  surface it: report the exact ids and what blocks each, with a
  recommendation, and put every such goal in that report next to the artifact
  it judges, so the human answers them all in one sitting. This is the run raising a
  decision it can't make, not the normal halt.
  The user resolves it and resumes with the original target ids; `things ready <id>...`
  re-derives the now-unblocked work and the loop continues.

## Finish

Finish runs when the loop picks a ready plan target, or when Empty frontier recognizes
that completed committed work made at least one of the target's achieved goals stale. It
runs once per plan-target, not once globally. An independent leaf target has no separate
Finish — step 3 already walked its own goals in the loop; step 4 just left it at
`reviewable`.

Two artifact-dependent gates run here, and their order is the point: the whole-diff
quality bar FIRST — run it, fix what it finds, challenge the fixes — then the plan's own
goal verification LAST. A review after the stamps invalidates them, so run the gate most
likely to send work back before the one it would erase.

**First, the project's standing quality bar over the whole diff.** The bar is the
project's own checks — tests, a code review over the whole of what changed — run against
everything this run produced together, not one leaf at a time. Read the project's
instructions for what it declares. `things` defines the slot, never the content: a project
that declares no bar gets no invented ceremony, and you run nothing. Run the code review as
ONE broad, genuinely multi-agent pass that collects EVERY finding before any fix resumes —
not a fresh review cycle per finding. The review skill expects focused parallel reviewers;
if your harness can't spawn recursive review children, spawn them yourself; if it can't
spawn at all, run each lens as its own sequential pass in your own context — the review
skill's documented no-subagent fallback. Either way, don't let one child run its lenses in
sequence and hand back a single issue at a time.

**Keep one green record per diff and reuse it.** Each declared check has a green record for
the CURRENT diff — run only what's missing or stale, where stale means the diff moved since
the recorded run. Record each run as a comment on the plan: what ran, the diff it ran
against, the result — a record a reviewer can read back, not just a claim it passed. While
the diff holds, anyone who would otherwise re-run the suite reads that record instead. The moment the diff moves — a checkpoint commit, a fix, even a pure
artifact edit with no `things` graph write — every record for the old diff is void. "The
diff" is the whole working state, committed plus uncommitted — a dirty worktree at the same
HEAD is already a different diff, so a record keyed to the HEAD sha alone would be reused
against edits it never saw.

**Batch every finding into one reroute.** All surviving findings go back together as a
single implement pass, not a new task, verify, and review per finding. Rerouting governs
how each fix lands; what Finish adds is that the review's findings reroute at once.

**Then challenge the fixes over just the changed areas.** After the batch lands, run an
adversarial pass over what the fix touched — challenge the serious findings the way the
review skill does — scoped to the changed areas, not an unrestricted restart. Don't rerun a
full migration audit for a prose-only correction. The broad pass plus these delta challenges
compose the current review record: the broad review still covers everything the fix didn't
touch, so you don't re-run it — only the changed areas earn a fresh look.

**Last, verify the plan's own goals** (`things show <plan-id> --fields all`) — the final
artifact-dependent gate, run once the diff has stopped moving. It's a real walk, not a
formality: the route morphed leaf by leaf, so all-green children don't prove the plan met
its outcome — the decomposition can drift until every committed child is done and the plan
still misses what it was for. Walk the plan's goals against what actually shipped. Use
fresh eyes if available (**standard** tier, same as step 3), self-review fallback if not.
Report per-goal, and stamp each `achieved` or `unmet` exactly as step 3 does — except a
`human_checkable` goal, which the walk leaves unstamped and puts in the review report
instead. One never achieved doesn't hold the target out of `reviewable`. One case does
hold it: a goal the human already accepted lapses back to
`approved` with `is_stale` when fresh committed work lands under the plan, and that reads
`blocked` until they look again. Either way the human gives the verdict with the artifact
in front of them, and an agent records it as the stamp.

**Bound the loop the way step 3 bounds accept↔implement.** A fix from the challenge pass or
an unmet goal moves the diff and sends it back through these gates. Cap that at 2 review↔fix
cycles — the same cap step 3 puts on accept↔implement — then stop instead of looping again.
With every goal stamped achieved and only non-blocking findings left, the plan reads
`reviewable` and those findings surface as comments, the uncertainty named. A blocking
finding is different — but a comment can't gate the frontier, which derives `reviewable` from
achieved goals and terminal children alone, so merely noting the blocker wouldn't hold the
plan back. Make the block real: file the surviving blocker as a task under the target — growing a
captured observation in place if one already describes it, per Rerouting. That open task is a
non-terminal child, so the target reads `blocked`, not `reviewable`; filing it also marks the
achieved goals stale again, which is right — they get re-walked once the blocker lands. The
honest state either way. Then surface it the way Empty frontier surfaces a goal still unmet past step 3's cap —
the ids and what blocks each, with a recommendation, the run raising a decision it can't make. Don't re-query `ready` and re-enter the loop. A run
whose batch clears in one pass never reaches the cap. Whichever way it ends, the plan reads
`reviewable` only on current-diff evidence, and the two kinds of check compose it
differently: the executable ones — tests, vet, whatever the project runs — re-run green
wholesale on the final diff, while the review record is the broad pass plus the delta
challenges above. A fix in the last cycle moves the diff, so its executable checks re-run and
its changed area gets a challenge before you declare `reviewable` — never on evidence from a
superseded diff.

**Leave observations for Review.** Execution captures discoveries as observations under
the plan (see Rerouting and `things prime working`). Step 4 moves observations out of
non-target tasks and plans before those members close; observations already under a
given target stay there. They aren't committed work, so an open observation doesn't hold
the target out of `reviewable` and Finish doesn't disposition it. The human reviews those
observations with the artifact; `things prime review` sorts each one as fixed, refined,
deferred, or dismissed before the target closes. The unchanged `done` gate refuses the
close while any `child_of` observation reachable from the target remains open — shared
with another live parent or not — so none can slip past Review.

Once every agent-checkable goal on the plan is stamped achieved, and each direct
task/nested plan -- plus the first one reached through any observation-only path -- is
terminal, the plan derives `reviewable` even with open observation-only branches. The quality-bar
runs live as comments on the plan: evidence a human reviewer reads, not a gate the tool
enforces. That `reviewable` is the plan's human review point; the human can review the
observations, land the plan, or send it back. The autonomous run stops before that human
decision.

You do not spin up a fresh agent for that review. The run halts, but you are still the
session holding the diff and the observations it captured -- when the human comes back
with feedback, you continue into `things prime review` from right here and keep all of
it. A fresh load of that topic is only for a human returning cold to a `reviewable` plan
later.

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

List every unachieved `human_checkable` goal — approval, taste, a user-facing judgment —
each next to the artifact it judges, so the human works through them in one pass. Select
on the `human_checkable` field, not on state — a never-achieved one reads `approved` and
one whose earlier acceptance lapsed reads `approved` with `is_stale`, and no state value
distinguishes either from an ordinary goal. They can't be driven headlessly, and each stays open
until the human's verdict is recorded as its `achieved` stamp.

## Constraints

- **Fresh-eyes split:** the agent that writes a leaf never reviews-as-acceptance.
  Use a fresh context when available; fall back to self-review with an explicit
  re-read when not. Self code-review inside the IMPLEMENT step is fine — the
  step-3 acceptance walk is the independent gate.
- **Validation and code review** are the project's own, discovered from its instructions,
  never hardcoded — the same suite and configured review skill a worker runs per leaf
  (`things prime working`), here run over the whole diff at Finish. One green record per
  diff carries across roles: reuse it while the diff holds, void it the moment the diff
  moves.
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
