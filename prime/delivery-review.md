DELIVERY-REVIEW — "did it achieve your objective, and is it what you wanted?"

Execution halts a plan at `reviewable`: every goal is stamped achieved and Finish's gates
(`things prime executing`) are green on the final diff. That is
where delivery review begins. The human is back at the table, looking
at the finished thing — runnable, demoable, inspectable, with a summary of what changed —
and judging it. Two questions, and neither is "did the agents follow the plan":

  1. Even if the declared goals were achieved exactly as written, did they achieve the
     human's objective?
  2. Now that the human can see and use what they imagined, is it actually what they
     wanted?

Delivery review is not a fresh session someone summons — it is the continuation of the run
you are already in. The agent that drove `things prime executing` is still here, holding the
diff it built and the notes it watched pile up; when the human comes back with feedback,
that same agent continues into delivery review and keeps all of it. Only a human returning
cold to a `reviewable` plan later loads this topic by hand — `things prime delivery-review` —
then pulls the plan back up (`things tree <plan-id>`, below) to gather the context. There is
no `delivery-review` skill for the same reason there is no `implementing` one: it is a stage
an executor flows into, not an activity the human invokes by name.

Your job here is to run that delivery review WITH the human present, not to certify the work
yourself. How much ceremony it gets is the human's call and varies by project: run it
locally, cut a beta build, deploy to staging, publish a draft, open a pull request.

## The agenda

Two things are on the table: the human's feedback on the finished thing, and the
notes execution piled up under the plan.

**The feedback** is the human looking at the artifact and saying whether it's right — the
taste call, the look, the user-facing decision no goal could have captured. This is how
human judgment enters the loop: every run ends here, so a question only a person can answer
never needed a row of its own to reach them. Whatever they say lands as one of the four
dispositions below.

**The notes** are every discovery that wasn't a goal-blocking task, captured in the plan's
`child_of` subtree (see `things prime executing`), and delivery review is where they get
resolved. An open note does NOT delay it; the note is part of the agenda.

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

Note branches can be nested. Before dispositioning one, run `things show
<note-id> --fields all` and inspect its actual outgoing `child_of` parents — never
assume the plan you're reviewing is its direct parent. Usually process the deepest notes
first, then re-read the tree. Otherwise detaching or canceling an outer note can
carry an undispositioned inner note out of this delivery review. Deviate from deepest-first
only when the human explicitly dispositions the whole branch together.

## The four dispositions

Every item — a piece of feedback or an accumulated note — lands exactly one of four
ways:

- **Fixed on the spot** — real, small, mechanical, and it touches no goal: an unset env
  var, a typo'd flag, a wrong path. Fix it right there in the conversation, then close the
  note `done` with a message naming the fix. Spin up nothing. If it would move a
  goal, it is not this — it is refine.

- **Refine** — the plan's value isn't delivered without it. This goes back through
  planning: sometimes one sentence of clarification, sometimes real work extracting what the
  human actually meant. It lands as tasks or nested plans under the same plan, and the next
  iteration executes it. A note folded in this way is converted into that work,
  context and all — you don't leave the note behind and file a fresh row beside it.
  If a nested note's actual parent is another note, carry `reparent_to` alongside the type
  update in the same `things apply` update op, naming the plan or another committed row
  chosen during planning — one call, so the final state (task, live plan-or-task parent),
  not an invalid task-under-note intermediate, is what's checked.

- **Defer** — real, but SEPARATE value; it doesn't block calling this plan good. Detach the
  note from the plan and connect it back by a different edge, in one `things apply`
  transaction so a failed detach can't strand the new connection:

  ```jsonl
  {"op":"update","id":"<note>","reparent_to":null}
  {"op":"link","source":"<note>","target":"<plan-id>","type":"relates_to"}
  ```

  `reparent_to:null` unparents the note — every live `child_of` parent it has, gone in the
  one call, however many there are, so there's nothing to enumerate by hand. `relates_to`
  is the right edge for what's left: a plain associative link that keeps the connection
  without claiming the plan resolved, duplicated, or replaced the note. Check first whether
  that edge already exists and drop the `link` op if it does — a duplicate `link` errors
  and rolls the whole apply back, the detach with it. The note stays open in the inbox as
  its own work; the plan is free to land, since the note is no longer an open `child_of`
  descendant of it.

- **Dismissed** — nothing was actually wrong: a misunderstanding, user error, or not worth
  acting on. Close it with a line saying why, or file nothing at all.
  `things update <note> --body '{"status":"canceled","message":"<why nothing was wrong>"}'`

**After ANY artifact change made during delivery review, re-run Finish before landing.**
This includes "Fixed on the spot". Commit the review edit with the target id in the subject
and a body naming the delivery-review feedback, then re-run Finish's gates over that clean
diff and re-walk every goal. The edit never waits until after those gates and never remains uncommitted for
merge to omit. Nothing in the store un-achieves a goal when the artifact moves — an achieved
stamp says the check held against the diff it was walked on, and that call is yours to make
again.

## Delivery review is planning with the human present

Delivery review and planning are the same posture: the human is here, and goals may move.
What differs is only what's in front of you — planning starts from intent, delivery review
starts from a built thing. That's why refinement "goes back through planning": feedback that
needs scope or intent clarified IS planning, whatever stage the cycle names. When you
refine, you are back in `things prime planning` — shape the change with the human, then
file it.

One rule holds the whole cycle together:

  The goals the human approved change only when the human is present. Planning and
  delivery review are where they get written and corrected — with the human. Everywhere
  between, they hold still and only the path reroutes.

That is why an executing agent can never quietly edit a goal, and why delivery review is
the only place besides planning where a plan's own goals move.

## Iterations

Each trip through execute and delivery review is one iteration. They repeat until the human
calls it good — a refine sends the plan back through planning and execution, delivery review
looks again. The plan persists across all of them: one plan for the work, not a new plan per
round of feedback. The notes clear, the goals settle, and eventually the human says it's
right.

## Land — the human's trigger, and where the tool's job ends

When the human calls it good, the work lands: across whatever completion point the project's
convention names — a commit, an opened PR, a published draft. Crossing that point is
ALWAYS the human's trigger. No earlier approval — not the plan's approved goals, not a
verified `reviewable`, not a green Finish pass — is permission to merge, push, or publish. That
endpoint is where the tool's job ends: `things` runs the loop to completion and stops there.
What happens beyond it — team review, merge trains, releases — is outside its boundary.

Landing is short because the work already did it: discoveries were captured as they
surfaced, and delivery review dispositioned every one. A plan cannot close while an open
`child_of` child hangs off it, so once the sweep is clear the plan closes clean:

    things update <plan-id> --body '{"status":"done","message":"<what the human accepted>"}'
