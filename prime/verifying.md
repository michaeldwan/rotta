VERIFYING — "is it actually achieved?"

Achievement is a fresh-eyes gate — not a human gate, and not self-certification. The
context that did the work cannot verify it: spawn a subagent or use a separate
session. The walk you produce becomes each stamp's note.

Only a PLAN reaches this topic — goals live on plans, and this walk is a walk of
goals. A TASK carries none: the plan holding it is what verifies it, and it closes
on the executor's own message. Handed a task to "verify," say so and stop.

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
     on the strength of a sibling goal passing.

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
  - The goal is HUMAN-CHECKABLE (approval, taste, a user-facing judgment) → halt and
    engage the user without stamping either verdict. You cannot stand in for them.

A GOAL YOU CANNOT CHECK is itself a finding. If the tooling to walk a goal's
verification does not exist, do not approximate and do not wave it through — file the
missing capability as work and bounce (unmet). An unverifiable goal is a gap in the
system, surfaced, not smoothed over.

The walk is mechanical because verifications were written walkable at planning time.
If one reads "X is robust" with nothing to run against it, that's a planning defect —
stamp it unmet and bounce it back as a spec bug, not a pass.

WHEN EVERY GOAL IS ACHIEVED: the plan becomes eligible to derive frontier
`reviewable` — a read over the stamps you just wrote, not something you author
directly. Stamping the last goal achieved is the end of verifying's job. Whether that
read actually fires (it also needs no open blocker and no open child_of
child of any kind — an observation captured under it holds it back too, since the plan
couldn't be landed over it. A live claim doesn't hold it back: `claimed` is a signal
alongside `reviewable`, not a competing frontier value) and
whether to later move status to `done` are calls this topic does not make — see
`things prime executing`'s ACCEPT and CLOSE steps for what the orchestrator does with a
verified thing. Verifying never transitions status itself, on a leaf or a plan.
