GOAL-VERIFICATION — check a plan's goals

Use this procedure only for a plan. If you're given a task or note, report that it has no
goals to verify and stop.

1. Read the plan and its goals:

       things show <id> --fields all

2. Run each goal's `verification` against what was built. You may share setup between
   checks, but judge and stamp every goal separately. Check that the evidence establishes
   the goal's outcome in the context of the plan; completing the named steps or passing
   tests that don't establish it isn't enough. Pass or fail is about the result the
   verification shows, not the implementation route taken.

3. Stamp what you checked and saw. Use `unmet` when a verification fails or can't be
   checked, including when it doesn't name an actionable check.

       things update <id> --body '{"goals":[{"id":"<goal-id>","stamp":{"verdict":"achieved","description":"<what you checked and saw>"}}]}'
       things update <id> --body '{"goals":[{"id":"<goal-id>","stamp":{"verdict":"unmet","description":"<what failed or could not be checked>"}}]}'

4. Report the results. Don't close the plan or anything under it.
