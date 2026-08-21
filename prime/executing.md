EXECUTING — drive every given target's closure to done

You are handed one or more `things` ids. Each is a plan with work under it, or a single
UNIT. A unit is the smallest unit of work: a task, or a plan with nothing open under it —
what `things ready` hands you. Drive them as far as an autonomous run can. You are the
EXECUTOR: for each unit, claim it, hand the engineering to an implementer, then — for a
unit that carries goals — walk them. Handing the engineering to an implementer keeps each
unit's implementation out of your context window — with a lone unit there is nothing to
keep out, so it runs in-context. Everything INSIDE a target's closure is a MEMBER — every
unit, every blocker, every nested sub-plan — and every non-target member auto-lands: once its
goals are stamped achieved, or once the implementer hands back a clean diff on a TASK, which
carries none, you close it to `done` and commit. The stamped walk IS the acceptance;
closing that verified work is the executor's job, not a step you hand back to the user.

Each given target still halts at its OWN `reviewable` — that halt is the human's delivery
review, and landing the target is the one close the executor never makes on its own. But the
end-of-run Finish is ONE run-wide pass, not one per target: after every given target's
interior has landed and the combined diff has stopped moving, you run final validation
{{if .AfterRun}}and `after_run` {{end}}ONCE over the whole diff, then hand the targets back together.
Run `things ready <a> <b>`, and that one pass covers `a` and `b` as the single diff they'll
land — never once for `a` and again for `b`.

The per-unit engineering — what one implementer does to take a claimed unit to a validated
implementation, meaning the project's own checks pass{{if .AfterTask}} and its `after_task` step has
nothing left to address{{end}} — lives in {{.ImplementingCommand}}.
The implementer loads it and follows it; this topic does not restate that loop. The
implementer stops at that clean diff: the goal walk and the unit close are the executor's
(step 3 ACCEPT and step 4 CLOSE below). What lives here is the coordination around the
implementer: resolving the targets, choosing isolation, the fan-out, the caps, the run-wide
Finish pass, and worktree/commit/merge.

## Models — resolved for this harness

{{if .AnyModel}}- small: {{if .SmallModel}}{{.SmallModel}}{{else}}session model{{end}}
- standard: {{if .StandardModel}}{{.StandardModel}}{{else}}session model{{end}}
- large: {{if .LargeModel}}{{.LargeModel}}{{else}}session model{{end}}

Pick per spawn and pass it through your harness's spawn-tool model parameter ("session
model" means leave it unset): standard by default; large for a genuinely hard unit; small
only for work with no judgment in it — a rename, a thoughtless mechanical sweep. If you have
to ask whether it's small, it isn't. The executor loop itself stays on the session model.{{else}}Nothing is configured: spawn on your session model — leave the spawn tool's model
parameter unset.{{end}}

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

## Resolve the targets — and let them pick isolation

Run `things ready <id>...` — one or more target ids, plans and/or units. It
returns the combined actionable frontier across all targets (see the header's
`things ready`). The closure's cardinality, not a user knob, picks isolation:

- **Lone-unit closure** (a single unit with no open prerequisites): run the cycle
  IN-CONTEXT — claim, engineer, walk the goals (step 3). No checkpoint commits beyond
  the single COMMIT that lands it. The run-wide Finish pass still runs over that one
  unit's diff.
- **Multi-unit closure** (a plan with children, a nested sub-plan, a unit gated
  by a blocker, or more than one target given at once — each resolves to more
  than one node): FAN OUT subagent-per-unit, with a checkpoint commit after each
  unit lands.

Re-derive the closure each loop turn — it's correct under change as units land and
the graph shifts. Sequential only; do not run units in parallel.

A user who hands you a unit id explicitly wants that unit even if `ready` would hide
it behind a blocker — but if it's blocked, say so and confirm before overriding.

**Multiple targets share one Finish.** With several target ids, resolve one combined
frontier via `things ready <id>...` and drive every target's interior through the loop below.
Never synthesize a parent spanning the targets — there is no single row that owns them. Each
target still reaches its own `reviewable` (a plan target once its goals verify, a unit target
as its own lone-unit closure), but they get there together: the drive loop repeats over the
combined frontier until nothing but the given targets themselves remains, then the one Finish
pass runs its gates over the combined diff before any target is reported. Targets can share
artifacts, so a target isn't final while another is still landing — that's exactly why the
Finish waits for the combined diff to settle rather than firing as each target finishes.

## Drive loop

Repeat until `things ready <id>...` returns no units other than the given targets themselves:

1. **Pick and claim the top ready unit.** Take the top frontier unit (don't pre-order
   them yourself — `ready` honors the `blocks` edges, so a blocked unit stays hidden
   until its blocker closes; refer to units by id and title, never by an invented
   ordinal). Claim it immediately: `things claim <id>` — the unit carries the `claimed`
   signal and drops out of `ready`, so a concurrent picker reading the same store won't
   re-grab it. A claim is local runtime state: it stamps session + time in the claims
   table and never touches the unit's own row, so claiming is not an edit.

   The claim is the executor's — an implementer's own PICKUP claim per
   {{.ImplementingCommand}} is then an idempotent no-op. That no-op is what same-session
   reclaim buys: re-claiming a unit your session already holds succeeds, so the implementer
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
   it like any other interior member; a given target-plan is the one exception — it is
   DEFERRED to the Finish pass instead of closing (see step 4). Otherwise, hand the
   engineering to an implementer, given the unit id only — spawned in a fan-out, in-context
   for a lone unit. The implementer reads the spec
   (`things show <id> --fields all` plus the reading-list files) and follows
   {{.ImplementingCommand}} to take the claimed unit to a validated implementation: build,
   simplify, validate{{if .AfterTask}}, then `after_task` — repeated until validation passes and
   nothing is left to address (capped at 3 rounds){{end}}. The implementer reports rather
   than silently skipping a step, and hands back a clean diff — it does not verify or close;
   those are steps 3 and 4 here. If your harness cannot spawn a subagent, follow
   {{.ImplementingCommand}} yourself and say so — in a fan-out that is a real degradation,
   since every unit's work then lands in your window. The claim in step 1 already happened
   either way.

3. **ACCEPT** — walk the unit's goals per `things prime goal-verification`. This step is for a
   unit of `type=plan`; a TASK carries no goals, so there is nothing to walk and nothing
   to stamp — take the implementer's report and go straight to step 4. A step is not graded on
   its own; what is graded is whether the plan holding it achieved its ask, walked when
   that plan's own goals are verified. So a task closing on its implementer's word is the model
   working, not a gap.

   Run the walk where it is cheapest. Running a check returns the same answer whatever
   is in your context, so this is a budget decision, not a correctness one: do it
   in-context by default, and spawn a subagent when the checks would
   flood your window — a browser session, a large suite, verbose output you'd rather read
   summarized. Goals that need the same setup get walked together.

   Every goal gets a verdict stamped in its entry on the unit's `update` payload:
   `things update <id> --body '{"goals":[{"id":"<goal-id>","stamp":{"verdict":"achieved"}}]}'`
   or `things update <id> --body '{"goals":[{"id":"<goal-id>","stamp":{"verdict":"unmet","description":"..."}}]}'`.
   An autonomous run can never close a thing that HAS goals without stamping them this
   way — a goal with no achieved stamp is not done, full stop.

   On any unmet goal, hand the evidence back to step 2. Cap at 2 accept↔implement
   cycles, then surface the unit to the user.

4. **CLOSE and COMMIT.** A task's `done` gate doesn't count open notes, so a task just
   closes — no note needs to move first, and one left under it still counts against the
   given target the same as before: the target's own `done` gate reaches every open
   `child_of` descendant regardless of which closed task sits between them, so the note
   still reaches delivery review.

   A non-target PLAN — one picked up as a unit, or an interior sub-plan routed here by
   step 2 — is the one case that still gates on its open notes, so closing it needs the
   sweep: name `reparent_notes_to` on the same `update` that closes it (shown below). It
   moves the plan's open note descendants onto the given target in the same transaction
   as the close, so a refusal rolls both back together, and it classifies each note's
   parents by reachability rather than asking you to sort them by hand: a parent inside
   the closing plan's own subtree is unlinked, a parent already under the given target is
   left alone (this is what lets a note shared with a sibling member move without halting
   the run), and any other live parent refuses the whole call, naming the note and that
   parent — a boundary the given target's `done` gate would refuse to close across
   regardless, and there is no unrelated-target delivery review to disposition it. A note
   carrying open non-note work under it refuses the same way: moving it would carry that
   work out of the closing plan's reach, so close or relocate the work first.

   A task-target run has no plan to name as the destination, and a member shared by
   several given targets has no single delivery review that owns it — in either case there
   is no valid target to move notes to, so stop and surface the notes with the candidate
   target ids instead. Never close, cancel, defer, or refine a note here; those are
   decisions for delivery review — with one exception: a note this run filed and then
   fixed in its own diff, where the fix is the whole of it. Close that one, with the
   commit as its evidence. The test is whether a decision is left, not whether the diff
   touched the subject — a note that was fixed and also proposes a convention still
   carries a live ask, and that ask is the human's. If a moved note carried a committed
   (already-closed) descendant along with it, route the member back through step 3 ACCEPT
   before close: some goals verify against the `things` graph itself, and an achieved
   stamp holds only against the shape that graph had when it was walked — nothing
   revalidates it when the shape moves, and a moved committed row changed that shape.

   Then close the member — a task once its implementer hands back, a plan (picked up as a
   unit, or an interior sub-plan routed here by step 2) once every one of its goals is
   stamped `achieved`:
   `things update <id> --body '{"status":"done","message":"<what the walk accepted>"}'`,
   a plan adding `"reparent_notes_to":"<given-plan-target>"` to that same payload when it
   carries open notes. For a plan the achieved stamps are what make the close legal —
   `done` is rejected unless every goal reads `achieved` — and step 3's walk is the
   acceptance behind it. A task has no such gate: the message alone lands it. Either way,
   inside a target's closure the executor closes verified work, it does not hand a
   reviewable unit back to the user. Closing clears the unit's claim on its own, so
   there's no separate `things release`. Then read what you're about to commit — `git
   status` and the full diff in the run's worktree — before committing it with the unit id
   in the message subject and the stamp walk in the body. You are committing on an
   implementer's report, and the report is not the diff: what you should see is this unit's
   work and nothing else. A change you can't trace to the spec, or a clean worktree under a
   report claiming edits, means something landed where you aren't looking. In a multi-unit
   fan-out this is the per-unit checkpoint commit.

   The one thing you do NOT close this way is a GIVEN TARGET, and this step-4 close is
   the only place that distinction bites. A target handed to you as a single unit is picked
   by the loop like anything else — claim it, let its implementer land its diff, walk its
   goals — but leave it open and DEFER its disposition to the Finish pass; a lone unit
   target still gets its Finish pass there. A plan target with work under it surfaces as
   `ready` once its last child lands: claim it, walk its OWN goals, and again defer — a
   container plan needs no implementer, so there's nothing to build, just the deferral. Either
   way the given target stays open and drops out of the loop's next `ready` because you hold
   its claim, so the loop keeps draining the other targets instead of picking it again. A
   closed non-target member falls off `things ready` on its own.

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

The loop halts when `ready <id>...` returns nothing but the given targets themselves (or
nothing at all). At that point every non-target member has landed and every given target is
claimed and open, waiting on the Finish pass. But `ready` returning no units can also mean
the run JAMMED — a member couldn't auto-land and its target is blocked behind it. Tell the
two apart before Finishing. Inspect each target and its committed descendants with
`things show <id> --fields all` and `things tree <id> --fields all`.

If a NON-target member reads `reviewable` — an interrupted earlier run verified it but
never closed it — run step 4's note move, close the member, and re-query `ready`. Its goals
are already stamped, but if the move carried committed descendants, route it back through
ACCEPT first, for the reason step 4 gives.

- **Every given target is claimed-and-open with all its interior terminal, or reviewable
  itself:** the run is complete through the loop; go run the Finish pass over the combined
  diff, then report.
- **A target is still nonterminal with nothing pickable:** the run is stuck — a closure
  member could not auto-land and the target is blocked behind it. Find it: for a plan
  target start with `things tree <plan-id> --fields all`, for a unit target `things show
  <unit-id> --fields all`; for every nonterminal member follow its incoming `blocks`
  sources (`things show <id> --fields all`) and their child_of descendants until every
  member is accounted for. Usually the stuck member is a goal still `unmet` after the
  step-3 accept↔implement cap. Stop and surface it: report the exact ids and what blocks
  each, with a recommendation, and put every unmet goal in that report next to the
  artifact it judges, so the human answers them all in one sitting. Release every target
  claim before returning. This is the run raising a decision it can't make, not the normal
  halt. The user resolves it and resumes with the original target ids; `things ready
  <id>...` re-derives the now-unblocked work and the loop continues.

## Finish — one run-wide end pass

Finish runs ONCE, after the drive loop drains, over the combined diff of every given
target — a lone task, a lone plan, or several targets at once, all the same. It does not run
per target. Its gates run in a fixed order, and the order is the point: final validation{{if .AfterRun}} and
`after_run`{{end}} FIRST — run, then fix what surfaces — then every target's
goal verification LAST. A fix after the stamps voids them, so run the gates most likely to
send work back before the ones they'd erase.

**First, commit the settled artifact and let the combined diff stop moving.** The per-unit
checkpoint commits already landed the members. Read `git status` and the full branch diff; if
a deferred lone-unit target's own implementation or any carried-in edit is still uncommitted,
commit it now with the target id in the subject. If the worktree is clean, make no empty
commit. Require a clean worktree before the gates run.

**Then validate the whole diff.** Run the project's declared executable checks — tests, vet,
whatever it names — against everything this run produced together, not one unit at a time.
Read the project's instructions for what it declares. `things` defines the slot, never the
content: a project that declares no checks gets no invented ceremony, and you run nothing.

{{if .AfterRun}}**Then `after_run`, once over the whole diff** — with multiple targets, not once per target:

{{.AfterRun}}

{{end}}**Keep one green record per diff and reuse it.** Each gate — the executable checks{{if .AfterRun}} and
`after_run`{{end}} — has a green record for the CURRENT diff.
Run only what's missing or stale, where stale means the diff moved since the recorded run.
Record each run as a comment on every given target: what ran, the diff it ran against, the
result — a record someone can read back, not just a claim it passed. The moment the diff moves
— a checkpoint commit, a fix, even a pure artifact edit with no `things` graph write — every
record for the old diff is void. "The diff" is the whole working state, committed plus
uncommitted — a dirty worktree at the same HEAD is already a different diff, so a record keyed
to the HEAD sha alone would be reused against edits it never saw.

**Last, walk every given target's own goals** against the settled post-fix diff — each plan
target's own (`things show <plan-id> --fields all`) and every nested plan's under it. A task
target carries no goals, so it has nothing to walk; it still reached this pass through the
same gates. Walk the goals once the diff has stopped moving: nothing in the
store un-achieves a goal when later work lands on the same artifacts, and this is the first
moment the final combined diff exists. A check you walked green earlier in THIS pass,
uninterrupted, need not be walked again — read the stamp you wrote rather than running it
twice. That bound is the whole licence: a stamp records no diff, so one you did not write this
pass tells you nothing about the state in front of you. Resuming a run is not this pass. Walk
it again.

The target's OWN goals are the ones getting their first walk: nothing upstream ever checked
them, and a green closure can still miss them. The route morphed unit by unit, so all-green
children don't prove the plan met its outcome. Walk them against what actually shipped, per
`things prime goal-verification`, on the same budget call step 3 makes — in-context by
default, spawned when the checks would flood your window. Report per-goal,
and stamp each `achieved` or `unmet` exactly as step 3 does. An `unmet` stamp on a plan that
already closed `done` reopens that plan to `open`; its stamp history remains intact. A direct
parent is then blocked by its open child. Deeper parents expose the reopened plan as an
`open_descendant`, and their done gate refuses to close over it.

**Bound the loop the way step 3 bounds accept↔implement.** A fix — from validation{{if .AfterRun}}, from
`after_run`,{{end}} or from an unmet goal — moves the diff and sends it back through these
gates. Cap that at 2 gate↔fix cycles — the same cap step 3 puts on accept↔implement — then
stop instead of looping again.
With every goal stamped achieved and only non-blocking findings left, each plan target reads
`reviewable` and those findings surface as comments, the uncertainty named. A blocking finding
is different — but a comment can't gate the frontier, which derives `reviewable` from achieved
goals and terminal children alone, so merely noting the blocker wouldn't hold the plan back.
Make the block real: file the surviving blocker as a task under the target — growing a
captured note in place if one already describes it, per Rerouting. That open task is a
non-terminal child, so the target reads `blocked`, not `reviewable` — the honest state.

Nothing in THIS run re-runs Finish, though — only a later invocation on the target does, by
tripping the Empty-frontier resume check. Closing that task lets the target reach
`reviewable`, still carrying stamps this run walked against the pre-fix diff, and `ready`
never surfaces a `reviewable` row for a loop to pick up. So surface it the way Empty frontier
surfaces a goal still unmet past step 3's cap — the ids and what blocks each, with a
recommendation — and say plainly that whoever lands the blocker re-walks the target's goals
against the new diff before treating it as reviewable. A run whose batch clears in one pass
never reaches the cap.

**Leave notes for delivery review.** Execution captures discoveries as notes under
the plan (see Rerouting and {{.ImplementingCommand}}). A closing task leaves its
notes exactly where they are; step 4 sweeps them out of a closing non-target plan
with `reparent_notes_to` before it closes; notes already under a given target stay
there. They aren't committed work, so an open note doesn't hold the target out of
`reviewable` and Finish doesn't disposition it. The human reviews those notes with the
artifact; `things prime delivery-review` sorts each one as fixed, refined, deferred, or
dismissed before the target closes. The unchanged `done` gate refuses the close while any
`child_of` note reachable from the target remains open — shared with another live parent or
not — so none can slip past delivery review.

Once every goal on a target plan is stamped achieved, and each direct task/nested plan --
plus the first one reached through any note-only path -- is terminal, the plan derives
`reviewable` even with open note-only branches. Finish's gate records live as comments on
the plan: evidence the human reads at delivery review, not a gate the tool enforces. A unit
TASK target has no goals and no `reviewable` frontier, so once the Finish gates pass you
close it `done` on the implementer's report plus the run-wide gate evidence. Then release
every remaining target claim with `things release`, and report the targets together. A run
that reports a target got there on current-diff evidence: executable checks green over the
combined diff{{if .AfterRun}}, `after_run` run against that exact diff{{end}}, and every goal
achieved against it.

That `reviewable` is where delivery review happens; the human can review the notes, land the
plan, or send it back. The autonomous run stops before that human decision. You do not spin up
a fresh agent for that delivery review. The run halts, but you are still the session holding
the diff and the notes it captured -- when the human comes back with feedback, you continue
into `things prime delivery-review` from right here and keep all of it. A fresh load of that
topic is only for a human returning cold to a `reviewable` plan later.

**Merge:** do NOT merge automatically. Read `frontier_reasons` on each target before you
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
- **Validation is the project's own** — its declared executable checks, discovered from its
  instructions, never hardcoded — and runs over the whole combined diff at Finish, ONCE per
  run{{if .AfterRun}}; so does `after_run`{{end}}. One green record per gate per diff carries across
  roles: reuse it while the diff holds, void it the moment the diff moves.
- **No invented ordinals.** Reference units by id/title; the `blocks` edges carry
  order.
