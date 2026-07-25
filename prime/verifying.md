VERIFYING — "is it actually achieved?"

Achievement is a fresh-eyes gate — not a human gate, and not self-certification. The
context that did the work cannot verify it: spawn a subagent or use a separate
session. The walk you produce becomes each stamp's note.

Only a PLAN reaches this topic — a TASK carries no goals to walk. Handed a task to
"verify," say so and stop.

THE WALK. For the plan under review (`things show <id>` gives its goals — each one
an `outcome` fused to its `verification`):
  1. Take each goal in turn. Check its `verification` against the ARTIFACT — run the
     command, inspect the file, run the test. Not against your memory of doing the
     work; against what is actually there.
  2. Record what you observed: achieved (with the evidence) or unmet (with what's
     missing). Stamp that verdict nested in the goal's entry on the thing's `update`
     payload: `things update <id> --body
     '{"goals":[{"id":"<goal-id>","stamp":{"verdict":"achieved","note":"<what you checked and saw>"}}]}'`, or
     `{"goals":[{"id":"<goal-id>","stamp":{"verdict":"unmet","note":"<what's missing>"}}]}`.
     Every goal gets its own stamp — none skipped, none rubber-stamped, none stamped
     on the strength of a sibling goal passing. The one exception is a
     `human_checkable` goal, whose verdict is the human's (see OUTCOMES below).

You grade the outcome, not the route. The plan was free to reroute on the way here; an
implementation that meets a goal's verification by an unexpected path still passes.
Stamp a goal unmet because its verification does not hold — never because the
implementer made a choice you would not have. The goal is the contract; the steps
that reached it are not under review.

Write each stamp's note in plain terms a human can skim — what you checked and what
you saw, not jargon-dense self-congratulation. It's read cold by the next person;
make it land in one pass.

OUTCOMES, per goal:
  - The verification holds → stamp `achieved`.
  - The verification fails → stamp `unmet` and BOUNCE: the thing goes back with
    exactly what failed. No partial credit, no "close enough."
  - The goal is `human_checkable` (approval, taste, a user-facing judgment) → stamp
    nothing and carry on with the rest. Approved and never achieved, it holds nothing
    up: name it in your report, with the artifact the human should look at, and the plan
    carrying it reaches `reviewable` so they find it. Don't halt the run
    over it, and don't stamp it achieved on your own read — you cannot stand in for them.
    Once they've given the verdict, record it: `achieved` with a note saying the human
    approved it at review, or `unmet` with what they said was wrong. One case does hold
    the plan: a goal they already accepted lapses back to `approved` with `is_stale` when
    fresh committed work lands under the plan, and that reads `blocked` until they look
    again.

A GOAL YOU CANNOT CHECK is itself a finding. If the tooling to walk a goal's
verification does not exist, do not approximate and do not wave it through — file the
missing capability as work and bounce (unmet). An unverifiable goal is a gap in the
system, surfaced, not smoothed over.

The walk is mechanical because verifications were written walkable at planning time.
If one reads "X is robust" with nothing to run against it, that's a planning defect —
stamp it unmet and bounce it back as a spec bug, not a pass.

WHEN EVERY GOAL IS ACHIEVED: stamping the last goal achieved is the end of verifying's
job. Whether the plan then reads `reviewable`, and whether to move its status to `done`,
are the orchestrator's calls — see `things prime executing`'s ACCEPT and CLOSE steps.
Verifying never transitions status itself, on a leaf or a plan.
