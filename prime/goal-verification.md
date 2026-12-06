GOAL-VERIFICATION — check a plan's goals

Use this procedure only for a plan. If you're given a task or note, report that it has no
goals to verify and stop.

1. Read the plan and its goals:

       show {"ids":[<id>]}

2. Run each goal's `verification` against what was built. You may share setup between
   checks, but judge and mark every goal separately. Check that the evidence establishes
   the goal's outcome in the context of the plan; completing the named steps or passing
   tests that don't establish it isn't enough. Pass or fail is about the result the
   verification shows, not the implementation route taken.

3. Mark each goal with what you checked and saw. Mark it unmet when its verification fails
   or can't be checked, including when it doesn't name an actionable check.

       mark_goal_achieved {"id":<id>,"goal":<goal id>,"evidence":"<what you checked and saw>"}
       mark_goal_unmet {"id":<id>,"goal":<goal id>,"evidence":"<what failed or could not be checked>"}

4. Report each goal's result in a line: achieved or unmet, and what you saw. Leave the
   plan and everything under it open.
