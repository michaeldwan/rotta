EXECUTING — drive a target's whole closure to done, halt only at the target itself

You are handed one or more `things` ids. Each is a plan with work under it, or a single
UNIT. A unit is the smallest unit of work: a task, or a plan with nothing open under it —
what `things ready` hands you. Drive them as far as an autonomous run can. You are the
EXECUTOR: for each unit, claim it, hand the engineering to an implementer, then — for a
unit that carries goals — walk them. Handing the engineering to an implementer keeps each
unit's implementation out of your context window — with a lone unit there is nothing to
keep out, so it runs in-context. Everything INSIDE a target's closure is a MEMBER — every
unit, every blocker, every nested sub-plan — and every member auto-lands: once its goals
are stamped achieved, or once the implementer hands back a clean diff on a TASK, which
carries none, you close it to `done` and commit. The stamped walk IS the acceptance;
closing that verified work is the executor's job, not a step you hand back to the user.

The run halts exactly once per target, at the target's OWN `reviewable` — that halt is the
human's single delivery review, and landing the target is the one close the executor never
makes on its own.

The per-unit engineering — what one implementer does to take a claimed unit to a
review-clean implementation, meaning the project's own checks pass and its code review has
no findings left to address — lives in `things prime implementing`. The implementer loads it
and follows it; this topic does not restate that loop. The implementer stops at that clean
diff: the goal walk and the unit close are the executor's (step 3 ACCEPT and step 4 CLOSE
below). What lives here is the coordination around the implementer: resolving the target,
choosing isolation, the fan-out, the caps, Finish's staged gates, and
worktree/commit/merge.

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

Run `things ready <id>...` — one or more target ids, plans and/or units. It
returns the combined actionable frontier across all targets (see the header's
`things ready`). The closure's cardinality, not a user knob, picks isolation:

- **Lone-unit closure** (a single unit with no open prerequisites): run the cycle
  IN-CONTEXT — claim, engineer, walk the goals (step 3). No checkpoint commits beyond
  the single COMMIT that lands it at reviewable.
- **Multi-unit closure** (a plan with children, a nested sub-plan, a unit gated
  by a blocker, or more than one target given at once — each resolves to more
  than one node): FAN OUT subagent-per-unit, with a checkpoint commit after each
  unit lands.

Re-derive the closure each loop turn — it's correct under change as units land and
the graph shifts. Sequential only; do not run units in parallel.

A user who hands you a unit id explicitly wants that unit even if `ready` would hide
it behind a blocker — but if it's blocked, say so and confirm before overriding.

**Multiple targets, each reaches reviewable on its own terms.** With several target
ids, resolve one combined frontier via `things ready <id>...`, but each target keeps
its own rule: a plan target is Finished — its own goals verified, then left at
`reviewable` — once its interior lands; an independent unit target reaches `reviewable`
as its own lone-unit closure. Never synthesize a parent spanning the targets — there is
no single halt across unrelated targets. The drive loop below repeats over the combined
frontier until `things ready <id>...` returns no units across ALL targets. Empty
frontier then separates completed targets from genuinely stuck work. Finish runs once per
plan-target, not once globally.

One caveat the per-target rule doesn't cover: targets can share artifacts, so a target left
at `reviewable` isn't final while another is still landing. Nothing in the store will tell
you — an achieved stamp says the check held against the diff it was walked on and stays put
as the diff moves under it. Before reporting all targets reviewable, let the combined diff
across every target stop moving, then re-walk every target's goals. It's the multi-target
form of the same rule Finish runs on: verify once the diff has stopped moving, and here the
diff that must settle is the combined one.

## Drive loop

Repeat until `things ready <id>...` returns no units:

1. **Pick and claim the top ready unit.** Take the top frontier unit (don't pre-order
   them yourself — `ready` honors the `blocks` edges, so a blocked unit stays hidden
   until its blocker closes; refer to units by id and title, never by an invented
   ordinal). Claim it immediately: `things claim <id>` — the unit carries the `claimed`
   signal and drops out of `ready`, so a concurrent picker reading the same store won't
   re-grab it. A claim is local runtime state: it stamps session + time in the claims
   table and never touches the unit's own row, so claiming is not an edit.

   The claim is the executor's — an implementer's own PICKUP claim per `things prime
   implementing` is then an idempotent no-op. That no-op is what same-session reclaim
   buys: re-claiming a unit your session already holds succeeds, so the implementer
   never has to know whether the executor got there first.

   **The claim can be refused.** Only one session holds a unit at a time, so
   `things claim` is a gate, not a formality — never treat it as one and start
   working on a unit whose claim errored. Two refusals:

   - `claim_held` — another session got there first. `detail.holder` names it.
     Discard the pick, rerun `things ready <id>...`, and take the next unit; the
     held unit is gone from `ready` already. Do NOT `things release` it to take it
     for yourself: release is unrestricted, so that silently evicts an agent who
     is mid-implementation.
   - a terminal unit — done or canceled, so there is nothing left to work.
     Something closed it since your `ready` read. Rerun `ready`.

   Both stream as a JSONL error object on stdout, positionally aligned with the
   arguments, and exit non-zero. In a multi-id claim, read per line: the other
   claims still landed.

2. **IMPLEMENT** — first, is the thing you picked a container: `type=plan` WITH child_of
   children? A plan surfaces in `ready` only once each direct task/plan child -- and the
   first task/plan reached through any note-only path -- is terminal. Open
   notes may remain, but they can't hide open committed work; step 4 preserves
   them for the given target's delivery review. The committed rows at this boundary already
   shipped, so skip straight to step 3 ACCEPT to walk the plan's OWN goals, then close
   it like any other interior member; a given target-plan is the one exception — it
   halts at Finish instead of closing. Otherwise, hand the engineering to an
   implementer, given the unit id only, on the **standard** tier by default — spawned in a
   fan-out, in-context for a lone unit. Read the unit spec first; elevate that one unit
   to **deep** by your own judgment when it's genuinely hard — a per-run call, not a
   schema tag, nothing in the unit's fields marks it. The implementer reads the spec
   (`things show <id> --fields all` plus the reading-list files) and follows
   `things prime implementing` to take the claimed unit to a review-clean implementation:
   build, simplify, validate, code review, repeated until the code review is clean and
   validation passes (capped at 3 rounds). The implementer reports rather than silently
   skipping a step, and hands back a clean diff — it does not verify or close; those
   are steps 3 and 4 here. If your harness cannot spawn a subagent, follow
   `things prime implementing` yourself and say so — in a fan-out that is a real
   degradation, since every unit's work then lands in your window. The claim in step 1
   already happened either way.

3. **ACCEPT** — walk the unit's goals per `things prime goal-verification`. This step is for a
   unit of `type=plan`; a TASK carries no goals, so there is nothing to walk and nothing
   to stamp — take the implementer's report and go straight to step 4. A step is not graded on
   its own; what is graded is whether the plan holding it achieved its ask, walked when
   that plan's own goals are verified. So a task closing on its implementer's word is the model
   working, not a gap.

   Run the walk where it is cheapest. Running a check returns the same answer whatever
   is in your context, so this is a budget decision, not a correctness one: do it
   in-context by default, and spawn a subagent (**standard** tier) when the checks would
   flood your window — a browser session, a large suite, verbose output you'd rather read
   summarized. Goals that need the same setup get walked together.

   Every goal gets a verdict stamped in its entry on the unit's `update` payload:
   `things update <id> --body '{"goals":[{"id":"<goal-id>","stamp":{"verdict":"achieved"}}]}'`
   or `things update <id> --body '{"goals":[{"id":"<goal-id>","stamp":{"verdict":"unmet","description":"..."}}]}'`.
   An autonomous run can never close a thing that HAS goals without stamping them this
   way — a goal with no achieved stamp is not done, full stop.

   On any unmet goal, hand the evidence back to step 2. Cap at 2 accept↔implement
   cycles, then surface the unit to the user.

4. **CLOSE and COMMIT.** Before closing any NON-target task or plan, inspect its
   `child_of` subtree and preserve every open note its `done` gate would count.
   This sweep applies even when a task still reads `ready` after its implementer returns.
   They belong in the given target's delivery review, not in an autonomous disposition and not
   under a member that must close. Move the topmost open note branch on each
   affected `child_of` path to the single given PLAN target whose completion closure
   brought this member into the run. A moved note carries its descendants, so
   do not flatten the branch.

   Read the note's actual live `child_of` parents first
   (`things show <note> --fields all`) — do not assume it has exactly one. Sort
   them into three groups:
   - parents inside the non-target member's own closing subtree (the member itself, or
     one of its committed descendants) — these are what you're moving the note
     off of;
   - the given target itself, if the note is already attached to it;
   - anything else — a parent that is neither inside the closing subtree nor the given
     target.

   If there's a parent in that third group, stop and surface the note with it:
   moving the note would leave it attached to both the given target and that
   unrelated parent, a shared boundary the target's `done` gate rejects regardless of
   ownership — the target would sit blocked on a note nobody can see is holding
   it, and there is no unrelated-target delivery review to disposition it. Otherwise, build one
   `things apply` transaction: unlink every parent from the first group, and link the
   given target only if it isn't already there (a note already attached to the
   target needs no `link` op — the transaction is unlink-only for it):

   ```jsonl
   {"op":"link","source":"<note>","target":"<given-plan-target>","type":"child_of"}
   {"op":"unlink","source":"<note>","target":"<old-parent>","type":"child_of"}
   ```

   (one `unlink` line per parent in the first group.)

   A task-target run has no delivery review to receive a moved note, and a member
   shared by several given targets has no single delivery review that owns it — in either case
   there is no valid target to move to, so stop and surface the notes with the
   candidate target ids instead of moving them. Never close, cancel, defer, or refine a
   note here; those are decisions for delivery review — with one exception: a note this run
   filed and then fixed in its own diff, where the fix is the whole of it. Close that one,
   with the commit as its evidence. The test is whether a decision is left, not whether the
   diff touched the subject — a note that was fixed and also proposes a convention still
   carries a live ask, and that ask is the human's. If the moved branch carried committed
   descendants, route the member back through step 3 ACCEPT before close. Some goals
   verify against the `things` graph itself, and an achieved stamp holds only against the
   shape that graph had when it was walked — nothing revalidates it when the shape moves,
   and committed rows are the work a goal walks against in a way notes aren't.

   Then close the member — a task once its implementer hands back, a plan (picked up as a unit,
   or an interior sub-plan routed here by step 2) once every one of its goals is stamped
   `achieved`:
   `things update <id> --body '{"status":"done","message":"<what the walk accepted>"}'`.
   For a plan the achieved stamps are what make the close legal — `done` is rejected
   unless every goal reads `achieved` — and step 3's walk is the acceptance behind it. A
   task has no such gate: the message alone lands it. Either way, inside a target's
   closure the executor closes verified work, it does not hand a reviewable unit
   back to the user. Closing clears the unit's claim on its own, so
   there's no separate `things release`. Then read what you're about to commit — `git
   status` and the full diff in the run's worktree — before committing it with the unit id
   in the message subject and the stamp walk in the body. You are committing on an
   implementer's report, and the report is not the diff: what you should see is this unit's
   work and nothing else. A change you can't trace to the spec, or a clean worktree under a
   report claiming edits, means something landed where you aren't looking. In a multi-unit
   fan-out this is the per-unit checkpoint commit.

   The one thing you do NOT close this way is a given TARGET, and this step-4 close is
   the only place that distinction bites. A target handed to you as a single unit is picked
   by the loop like anything else. A plan target with work under it surfaces as `ready` once
   its last child lands, and the loop picks it up like any other row — that pick is what
   runs Finish. You do not close the target: with its own goals stamped `achieved` it reads
   `reviewable`, and landing it `done` is the human's call — the run's one halt per target.
   A closed non-target member falls off `things ready`, so the drive loop moves on.

Re-query `ready` and continue.

## Rerouting — adapt the path, never the target

Execution learns things the plan didn't foresee: a task turns out unnecessary, a new step
becomes needed, a spike — a unit filed to answer a question that would take work on the
scale of the execution itself — settles which way to go. Adapting to that is the job, not a
deviation — the PATH (which tasks, in what order) is free to reroute. What you do not
touch is the TARGET: the plan's goals, fixed at planning. Rerouting the path is
execution; changing the target is re-planning. If a goal turns out wrong, unreachable, or
was never right, that is not yours to edit — halt and return to the human with what you
found. Rewriting a goal to match what got built hides the miss instead of reporting it.

Every discovery sorts one of two ways. What stands in the way of the plan's goals becomes
a task now — parent it under the plan and wire its `blocks` order into the run this
iteration. A task whatever its size: an in-path discovery serves the ask the plan already
carries, and one needing several steps nests tasks under a task. A nested plan is an ask of
its own, and a run does not author one: approving a goal is never a run's move, so its goals
would arrive `declared` and the row would sit `blocked` on `goal_unapproved`, jamming the run
on work it just filed. Nesting a plan is a planning decision, made with the human. If a
captured note already describes that blocker, grow THAT row into the task — retype it
in place, the way refining adopts a note as work
(`things prime planning`) — rather than filing a fresh task beside it and orphaning the
note. Everything else is captured as a note under the plan (`child_of`),
in context, where it waits out of `ready` for delivery review — not saved up for a handoff, not
spun into fresh work mid-run. A task that turns out unnecessary is canceled and linked to
whatever supersedes it, or simply closed if nothing does.

Reshaping the graph — refining a note into work, retyping a row, rewriting a
title or body — is a decision, made where a run steps out to decide: planning, picking up
the next work, delivery review, or a human directive like "fix this." An execution run in
flight carries out decided work and leaves captured notes untouched for delivery review.
The one exception is a blocker it must adopt as a task this iteration — grown in place as
above. That's not a fresh reshaping decision; it's the form that reroute takes.

## Empty frontier — complete or stuck

The loop halts on its own the moment it reaches a given target: step 4 leaves the
target at `reviewable` instead of closing it, and that halt is the end of the run for
that target. So when `ready <id>...` returns no units, the run has finished or jammed.
Inspect each target and its committed descendants with `things show <id> --fields all`
and `things tree <id> --fields all`.

First, two resume checks — a clean run needs neither, a resumed one can need both.

If any NON-target member reads `reviewable` — an interrupted earlier run verified it but
never closed it — run step 4's note move, close the member, and re-query `ready`.
Its goals are already stamped, but if the move carried committed descendants, route it
back through ACCEPT first, for the reason step 4 gives.

If a plan TARGET reads `reviewable` and THIS run never walked its goals — you resumed
after someone landed a blocker an earlier Finish filed, say — run Finish over it before
reporting, all of it: gates and goal walk both, with the green-record rule deciding what
actually re-runs.

- **Every target reads `reviewable`** (and every committed closure member is terminal):
  the run is complete; nothing is left to auto-land. Open notes may remain for
  delivery review. With more than one target, the combined-diff rule above still applies
  before you report — let the diff stop moving, then re-walk every target's goals. Report
  the run and hand the targets over (Merge, below).
- **A target is still nonterminal with nothing pickable:** the run is stuck — a closure
  member could not auto-land and the target is blocked behind it. Find it: for a plan
  target start with `things tree <plan-id> --fields all`, for a unit target `things show
  <unit-id> --fields all`; for every nonterminal member follow its incoming `blocks`
  sources (`things show <id> --fields all`) and their child_of descendants until every
  member is accounted for. Usually the stuck member is a goal still `unmet` after the
  step-3 accept↔implement cap. Stop and surface it: report the exact ids and what blocks
  each, with a recommendation, and put every unmet goal in that report next to the
  artifact it judges, so the human answers them all in one sitting. This is the run
  raising a decision it can't make, not the normal halt.
  The user resolves it and resumes with the original target ids; `things ready <id>...`
  re-derives the now-unblocked work and the loop continues.

## Finish

Finish runs when the loop picks a ready plan target — which is what a plan target becomes
once its last child lands. It runs once per plan-target, not once globally. An independent
unit target has no separate Finish — step 3 already walked its own goals in the loop; step
4 just left it at `reviewable`.

Two artifact-dependent gates run here, and their order is the point: the whole-diff
quality bar FIRST — run it, fix what it finds, challenge the fixes — then the plan's own
goal verification LAST. A quality-bar fix after the stamps voids them, so run the gate most
likely to send work back before the one it would erase.

**First, the project's standing quality bar over the whole diff.** The bar is the
project's own checks — tests, a code review over the whole of what changed — run against
everything this run produced together, not one unit at a time. Read the project's
instructions for what it declares. `things` defines the slot, never the content: a project
that declares no bar gets no invented ceremony, and you run nothing. Run the code review as
ONE broad, genuinely multi-agent pass that collects EVERY finding before any fix resumes —
not a fresh code review cycle per finding. The code review skill expects focused parallel
reviewers; if your harness can't let it spawn children of its own, spawn them yourself; if
it can't spawn at all, run each lens as its own sequential pass in your own context — the
code review skill's documented no-subagent fallback. Either way, don't let one child run its
lenses in sequence and hand back a single issue at a time.

**Keep one green record per diff and reuse it.** Each declared check has a green record for
the CURRENT diff — run only what's missing or stale, where stale means the diff moved since
the recorded run. Record each run as a comment on the plan: what ran, the diff it ran
against, the result — a record someone can read back, not just a claim it passed. While
the diff holds, anyone who would otherwise re-run the suite reads that record instead. The
moment the diff moves — a checkpoint commit, a fix, even a pure artifact edit with no
`things` graph write — every record for the old diff is void. "The
diff" is the whole working state, committed plus uncommitted — a dirty worktree at the same
HEAD is already a different diff, so a record keyed to the HEAD sha alone would be reused
against edits it never saw.

**Batch every finding into one reroute.** All surviving findings go back together as a
single implement pass, not a new task, verify, and code review per finding. Rerouting governs
how each fix lands; what Finish adds is that the code review's findings reroute at once.

**Then challenge the fixes over just the changed areas.** After the batch lands, run an
adversarial pass over what the fix touched — challenge the serious findings the way the
code review skill does — scoped to the changed areas, not an unrestricted restart. Don't
rerun a full migration audit for a prose-only correction. The broad pass plus these delta
challenges compose the current code review record: the broad pass still covers everything
the fix didn't touch, so you don't re-run it — only the changed areas earn a fresh look.

**Last, re-walk every goal in the target's closure** — the plan's own
(`things show <plan-id> --fields all`) and every nested plan's under it — once the diff has
stopped moving. Nothing in the store un-achieves a goal when later work lands on the same
artifacts, and nothing here decides which walks may be skipped: an earlier stamp says the
check held against the diff it was walked on, and this is the first moment the final diff
exists. Re-walking is cheap where the checks run, which is why planning steers goals that
way. A check you walked green earlier in THIS pass, uninterrupted, need not be walked
again — read the stamp you wrote rather than running it twice. That bound is the whole
licence: a stamp records no diff, so one you did not write this pass tells you nothing
about the state in front of you. Resuming a run is not this pass. Walk it again.

The target's OWN goals are the ones getting their first walk: nothing upstream ever checked
them, and a green closure can still miss them. The route morphed unit by unit, so all-green
children don't prove the plan met its outcome — the decomposition can drift until every
committed child is done and the plan still misses what it was for. Walk them against what
actually shipped, per `things prime goal-verification`, on the same budget call step 3 makes —
in-context by default, spawned (**standard** tier) when the checks would flood your window.
Report per-goal, and stamp each `achieved` or `unmet` exactly as step 3 does. An
`unmet` stamp on a plan that already closed `done` reopens that plan to `open`;
its stamp history remains intact. A direct parent is then blocked by its
open child. Deeper parents expose the reopened plan as an `open_descendant`, and
their done gate refuses to close over it.

**Bound the loop the way step 3 bounds accept↔implement.** A fix from the challenge pass or
an unmet goal moves the diff and sends it back through these gates. Cap that at 2 gate↔fix
cycles — the same cap step 3 puts on accept↔implement — then stop instead of looping again.
With every goal stamped achieved and only non-blocking findings left, the plan reads
`reviewable` and those findings surface as comments, the uncertainty named. A blocking
finding is different — but a comment can't gate the frontier, which derives `reviewable` from
achieved goals and terminal children alone, so merely noting the blocker wouldn't hold the
plan back. Make the block real: file the surviving blocker as a task under the target —
growing a captured note in place if one already describes it, per Rerouting. That open
task is a non-terminal child, so the target reads `blocked`, not `reviewable` — the honest
state.

Nothing in THIS run re-runs Finish, though — only a later invocation on the target does, by
tripping the Empty-frontier resume check. Closing that task flips the target to `reviewable`,
still carrying stamps this run walked against the pre-fix diff, and `ready` never surfaces a
`reviewable` row for a loop to pick up. So surface it the way Empty frontier surfaces a goal
still unmet past step 3's cap — the ids and what blocks each, with a recommendation, the run
raising a decision it can't make — and say plainly that whoever lands the blocker re-walks
the target's goals against the new diff before treating it as reviewable. Don't re-query
`ready` and re-enter the loop yourself. A run whose batch clears in one pass never reaches
the cap.

A run that does end at `reviewable` got there on current-diff evidence, and the two kinds of
check compose it differently: the executable ones — tests, vet, whatever the project runs —
re-run green wholesale on the final diff, while the code review record is the broad pass
plus the delta challenges above. A fix in the last cycle moves the diff, so its executable
checks re-run and its changed area gets a challenge before you declare `reviewable` — never
on evidence from a superseded diff.

**Leave notes for delivery review.** Execution captures discoveries as notes under
the plan (see Rerouting and `things prime implementing`). Step 4 moves notes out of
non-target tasks and plans before those members close; notes already under a
given target stay there. They aren't committed work, so an open note doesn't hold
the target out of `reviewable` and Finish doesn't disposition it. The human reviews those
notes with the artifact; `things prime delivery-review` sorts each one as fixed, refined,
deferred, or dismissed before the target closes. The unchanged `done` gate refuses the
close while any `child_of` note reachable from the target remains open — shared
with another live parent or not — so none can slip past delivery review.

Once every goal on the plan is stamped achieved, and each direct task/nested plan -- plus
the first one reached through any note-only path -- is terminal, the plan derives
`reviewable` even with open note-only branches. The quality-bar runs live as
comments on the plan: evidence the human reads at delivery review, not a gate the tool
enforces. That `reviewable` is where delivery review happens; the human can review the
notes, land the plan, or send it back. The autonomous run stops before that human
decision.

You do not spin up a fresh agent for that delivery review. The run halts, but you are still the
session holding the diff and the notes it captured -- when the human comes back
with feedback, you continue into `things prime delivery-review` from right here and keep all of
it. A fresh load of that topic is only for a human returning cold to a `reviewable` plan
later.

**Merge:** do NOT merge automatically. Read `frontier_reasons` on the target before you
write the summary: an `open_descendant` row is a note the `done` gate will refuse to close
over, so name those notes as the next step and stop there — merge commands are noise while
something is holding the close. When nothing is, surface the commands for the user to
integrate + clean up. Switch back to the default-branch checkout
(the directory you created the worktree from, not the worktree itself), then run:

```bash
# run from the default-branch checkout
git merge <branch>
git worktree remove ../<branch>
git branch -d <branch>
```

Merging to the default branch is the user's call.

## Constraints

- **Why the implementer is a subagent:** to keep every unit's implementation out of your
  context window, not because the implementer's judgment is suspect. That is also why the goal
  walk is a separate spawn only when the checks are expensive — running a check returns
  the same answer whatever is in your context.
- **Validation and code review** are the project's own, discovered from its instructions,
  never hardcoded — the same suite and configured code review skill an implementer runs
  per unit (`things prime implementing`), here run over the whole diff at Finish. One green
  record per diff carries across roles: reuse it while the diff holds, void it the moment
  the diff moves.
- **No invented ordinals.** Reference units by id/title; the `blocks` edges carry
  order.
- **Model — you pick it, before each spawn, from where the demand sits.** The spawns
  above don't all deserve the same model. Reason in functional tiers so this doesn't
  rot as models ship: cheap = the fastest small model, standard = the default
  workhorse, deep = the most capable. Where the demand is: IMPLEMENT, and ACCEPT when
  you spawn for it, run mostly against a spec the plan already reasoned through —
  execution and a goal check, not open-ended comprehension — so standard carries them; a
  genuinely hard unit earns deep, and you read the spec before spawning, so you know
  which. The executor loop itself is dispatch and judgment, not comprehension load,
  so it runs on whatever your session is on; prime doesn't pin it. You hold the knob: decide
  the model before each spawn and pass one your harness is actually configured for.
  When you can't confidently name a configured model for a tier, let the spawn inherit
  your session's model and say so. Inheriting is a fallback, not a free default: an
  expensive session that inherits everywhere runs the whole per-unit fan-out at that
  price. So prefer a cheaper configured model for the mechanical steps (IMPLEMENT,
  ACCEPT) when you can name one — and when you can't, inheriting is still the right
  call. Pass the tier's model through your harness's spawn-tool model parameter; if there
  is no such lever, run that step in the executor's own session and say so.
