REVIEW — "did it achieve your objective, and is it what you wanted?"

Execution halts at `reviewable`: every goal is stamped achieved or is waiting on the
human's own judgment, and the standing quality bar is green. That is
where review begins. The human is back at the table, looking at the finished thing —
runnable, demoable, inspectable, with a summary of what changed — and judging it. Two
questions, and neither is "did the agents follow the plan":

  1. Even if the declared goals were achieved exactly as written, did they achieve the
     human's objective?
  2. Now that the human can see and use what they imagined, is it actually what they
     wanted?

Review is not a fresh session someone summons — it is the continuation of the run you are
already in. The agent that drove `things prime executing` is still here, holding the diff it
built and the observations it watched pile up; when the human comes back with feedback, that
same agent continues into review and keeps all of it. Only a human returning cold to a
`reviewable` plan later loads this topic by hand — `things prime review` — then pulls the
plan back up (`things tree <plan-id>`, below) to gather the context. There is no `review`
skill for the same reason there is no `working` one: it is a stage a driver flows into, not
an activity the human invokes by name.

Your job here is to run that review WITH the human present, not to certify the work
yourself. How much ceremony it gets is the human's call and varies by project: run it
locally, cut a beta build, deploy to staging, publish a draft, open a pull request.

## The agenda

Three things are on the table: the goals waiting on the human's judgment, the human's
feedback, and the observations execution piled up under the plan.

**The `human_checkable` goals** are the ones execution deliberately left for this
moment — a look, a taste call, a user-facing decision no agent can make. Take each one next
to the artifact it judges: show the human that artifact, ask the question the goal's
verification asks, and write their answer as a stamp — `achieved` with a note saying they
approved it at review, or `unmet` with what they said was wrong. An `unmet` here is the
written record of the human's "no", not a routing mechanism: the goal drops back to
`approved`, so nothing moves until you file the fix as refine work below, and that
open work is what holds the plan until the fix lands and the human looks again. The goals
are pending, not skipped: `done` refuses to close the plan until every one carries an
achieved stamp. Never stamp one on your own read of the artifact — the verdict is the
human's, and writing it down is all you do.

**The observations** are every discovery that wasn't a goal-blocking task, captured in the
plan's `child_of` subtree (see `things prime executing`), and review is where they get
resolved. An open observation does NOT delay review — it is part of what review looks at.

The plan names them itself: a `reviewable` plan's `frontier_reasons` carries one
`open_descendant` entry per open thing anywhere under it — nested, or filed under a child
that has already closed — with that thing's id as `thing_id`. That set is exactly what
`done` is refused over, so it is the agenda, in the data you already read: `reviewable`
plus achieved goals never reads as "nothing left", you don't re-derive the list from the
tree, and working it to empty is what clears the close. They gate nothing: the plan is
reviewable with them open, which is why they carry an agenda type of their own rather than
one of the blocking reasons.

Read them off `things show <plan-id>`, then pull up the full subtree for the shape and the
titles:

    things tree <plan-id> --fields all

Observation branches can be nested. Before dispositioning one, run `things show
<observation-id> --fields all` and inspect its actual outgoing `child_of` parents — never
assume the review target is its direct parent. Usually process the deepest observations
first, then re-read the tree. Otherwise detaching or canceling an outer observation can
carry an undispositioned inner observation out of this review. Deviate from deepest-first
only when the human explicitly dispositions the whole branch together.

## The four dispositions

Every item — a piece of feedback or an accumulated observation — lands exactly one of four
ways:

- **Fixed on the spot** — real, small, mechanical, and it touches no goal: an unset env
  var, a typo'd flag, a wrong path. Fix it right there in the conversation, then close the
  observation `done` with a message naming the fix. Spin up nothing. If it would move a
  goal, it is not this — it is refine.

- **Refine** — the plan's value isn't delivered without it. This goes back through
  planning: sometimes one sentence of clarification, sometimes real work extracting what the
  human actually meant. It lands as tasks or nested plans under the same plan, and the next
  iteration executes it. An observation folded in this way is converted into that work,
  context and all — you don't leave the observation behind and file a fresh row beside it.
  If a nested observation's actual parent is another observation, reparent it to the plan or
  another committed row chosen during planning. Put the type update and every `child_of`
  link/unlink in one `things apply` transaction so the final state, not an invalid
  task-under-observation intermediate, is checked.

- **Defer** — real, but SEPARATE value; it doesn't block calling this plan good. State the
  mechanics, because an agent can't infer them. Find every actual `child_of` parent that
  keeps the observation in this plan's subtree. Then use one `things apply` transaction to:
  - unlink the observation from each of those parents, so it stops counting as an open
    descendant — a plan can't close while an open `child_of` descendant hangs off it; and
  - link a `relates_to` edge from the observation back to the review target, unless that live
    edge already exists, so the connection survives.

  For one nested observation, the transaction has this shape:

  ```jsonl
  {"op":"link","source":"<observation>","target":"<review-target>","type":"relates_to"}
  {"op":"unlink","source":"<observation>","target":"<actual-parent>","type":"child_of"}
  ```

  Add an unlink op for every other in-subtree `child_of` parent. Don't run these as separate
  commands — a failed unlink must roll back the new association too. `relates_to` is the
  right edge: a plain associative link that keeps the connection without claiming the plan
  resolved, duplicated, or replaced the observation. Not `blocks`, which would make the
  observation gate the plan instead of freeing it. Not leaving an in-subtree `child_of`
  edge, which makes the unchanged done gate refuse the close. Not `duplicate_of` or
  `supersedes`, which would falsely say the plan stands in for the observation. The
  observation stays open in the inbox as its own work; the plan is free to land.

- **Dismissed** — nothing was actually wrong: a misunderstanding, user error, or not worth
  acting on. Close it with a line saying why, or file nothing at all.
  `things update <observation> --body '{"status":"canceled","message":"<why nothing was wrong>"}'`

**After ANY post-review artifact change, re-verify every goal and re-run the quality bar
against the current diff before landing.** This includes "Fixed on the spot": the store
can stale achievements after graph-visible committed-work changes, but it can't see a pure
artifact edit.

## Review is planning with the human present

Review and planning are the same posture: the human is here, and goals may move. What differs
is only what's in front of you — planning starts from intent, review starts from a built
thing. That's why refinement "goes back through planning": feedback that needs scope or
intent clarified IS planning, whatever stage the cycle names. When you refine, you are back
in `things prime planning` — shape the change with the human, then file it.

One rule holds the whole cycle together:

  The goals the human approved change only when the human is present. Planning and review are
  where they get written and corrected — with the human. Everywhere between, they hold still
  and only the path reroutes.

That is why an executing agent can never quietly edit a goal, and why review is the only
place besides planning where a plan's own goals move.

## Iterations

Each trip through execute and review is one iteration. They repeat until the human calls it
good — a refine sends the plan back through planning and execution, review looks again. The
plan is the unit that persists across all of them: one plan for the work, not a new plan per
round of feedback. The observations clear, the goals settle, and eventually the human says
it's right.

## Land — the human's trigger, and where the tool's job ends

When the human calls it good, the work lands: across whatever completion point the project's
convention names — a commit, an opened PR, a published draft. Crossing that point is
ALWAYS the human's trigger. No earlier approval — not the plan's approved goals, not a
verified `reviewable`, not a clean review — is permission to merge, push, or publish. That
endpoint is where the tool's job ends: `things` runs the loop to completion and stops there.
What happens beyond it — team review, merge trains, releases — is outside its boundary.

Landing is short because the work already did it: discoveries were captured as they surfaced,
and review dispositioned every one. A plan cannot close while an open `child_of` child hangs
off it, so once the sweep is clear the plan closes clean:

    things update <plan-id> --body '{"status":"done","message":"<what the human accepted>"}'
