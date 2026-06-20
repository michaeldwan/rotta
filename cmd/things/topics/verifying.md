VERIFYING — "is it actually done?"

Done is a fresh-eyes gate — not a human gate, and not self-certification. The context that
did the work cannot verify it: spawn a subagent or use a separate session. The walk you
produce IS the close message.

THE WALK. For the thing under review (`things show <id>` gives its outcome and conditions):
  1. Take each condition in turn. Check it against the ARTIFACT — run the command, inspect
     the file, run the test. Not against your memory of doing the work; against what is
     actually there.
  2. Record what you observed for each: pass (with the evidence) or fail (with what's
     missing).

You grade the outcome, not the route. The plan was free to reroute on the way here; an
implementation that meets the conditions by an unexpected path still passes. Bounce a thing
because a condition does not hold — never because the implementer made a choice you would
not have. The conditions are the contract; the steps that reached them are not under review.

Write the walk in plain terms a human can skim — what you checked and what you saw, not
jargon-dense self-congratulation. The close message is read cold by the next person; make
it land in one pass.

THREE OUTCOMES:
  - All conditions hold → land it `done`, the walk as the message.
  - A condition fails → BOUNCE: the thing goes back with exactly what failed. No partial
    credit, no "close enough."
  - A condition is HUMAN-CHECKABLE (approval, taste, a user-facing judgment) → halt and
    engage the user. You cannot stand in for them.

A CONDITION YOU CANNOT CHECK is itself a finding. If the tooling to walk a condition does
not exist, do not approximate and do not wave it through — file the missing capability as
work and bounce. An unverifiable condition is a gap in the system, surfaced, not smoothed
over.

The walk is mechanical because the conditions were written walkable at planning time. If a
condition reads "X is robust" with nothing to run against it, that's a planning defect —
bounce it back as a spec bug, not a pass.
