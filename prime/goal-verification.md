GOAL-VERIFICATION — "is it actually achieved?"

Walking a plan's goals against what shipped. Verification proves the work is done so the
loop can stop, and that it still holds as more work stacks on the branch. It is not an
exam and it is not a second opinion — running a check returns the same answer whatever is
in your context. So the walk happens wherever it is cheapest, and this topic is written to
stand on its own: if it is all you were handed, everything you need is here.

Only a PLAN reaches this topic — a TASK carries no goals to walk. Handed a task to
"verify," say so and stop.

THE WALK. `things show <id> --fields all` gives the plan's goals — each an `outcome` fused
to its `verification`.

  1. Read all of them first, then group the ones that share a setup. A browser session
     confirming both the theme toggle and the system-mode default is one session, not two;
     one suite run is read against every goal it covers. Grouping is why the walk is cheap
     enough to re-run.
  2. Check each `verification` against the ARTIFACT — run the command, run the test, look
     at the file. Against what is actually there, not your memory of doing the work. When
     the verification is a walk over data you seed, build the fixture from where the
     feature would fail, not the smallest shape that makes the goal's words come out true:
     terminal rows if it filters by status, children under non-matching parents if it
     renders a tree, more than one scope if it is scoped. A fixture too thin to show the
     bug lets a broken feature pass.

RECORD WHAT YOU SAW, per goal. Stamp the verdict nested in that goal's entry on the
thing's `update` payload:

    things update <id> --body '{"goals":[{"id":"<goal-id>","stamp":{"verdict":"achieved","description":"<what you checked and saw>"}}]}'
    things update <id> --body '{"goals":[{"id":"<goal-id>","stamp":{"verdict":"unmet","description":"<what is missing>"}}]}'

Every goal gets its own stamp — a sibling passing says nothing about this one. An `unmet`
stamp on a plan already closed `done` reopens it to `open`; the prior stamps remain as
history. Write the description in plain terms a human can skim: what you checked and what
you saw. It
gets read cold by the next person, so make it land in one pass.

You grade the outcome, not the route. The plan was free to reroute on the way here; an
implementation that meets a goal's verification by an unexpected path passes. Stamp a goal
unmet because its verification does not hold — never because the implementer made a choice
you would not have.

WHEN A GOAL WON'T CHECK. Light is not the same as unverifiable. A check may be as light as
the work admits, and is no less a check for being light: where the verification says what to
look at and what would make it wrong, look at the artifact, form the judgment, and stamp what
you saw. That is consistent with everything above — verification is not an exam, and it
happens wherever it is cheapest.

The defect is a verification nobody could act on: "X is robust" with nothing named to run and
nothing named to look at. Stamp that `unmet` and send it back as a spec bug. Same verdict when
the tooling to walk it does not exist — file the missing capability as work and stamp `unmet`;
an unverifiable goal is a gap in the system, surfaced rather than smoothed over. Either way,
say in your report what you could not check.

WHAT HAPPENS AFTER IS NOT YOURS. Stamping the last goal is the end of this job. Verification
doesn't close work. An `unmet` stamp can reopen the plan you walked, but whoever drove you
here decides what closes after the failed check is fixed (`things prime executing`, if that
is the run you are in).
