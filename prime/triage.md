TRIAGE — shrink the backlog with the human

Triage removes work the human no longer wants and organizes what remains. Create a thing only
when the human asks for it. The human decides every change.

## Scan

Run the existing queries:

    ready
    list
    list {"filter":{"stale":true}}
    list {"filter":{"type":["note"],"unparented":true}}
    list {"filter":{"search":"..."}}

Use the search filter to find possible duplicates across titles, bodies, goals, and comments.
Before judging any thing, read it:

    show {"ids":[<id>]}

Read its body, comments, goals, edges, and referenced artifacts as needed. Don't propose a
change from its title alone.

## Build the queue

Group related things so the human can decide them together. Each group should have one
recommended action and a short reason. Put things with the same problem or proposed action in
the same group. Keep separate decisions in separate groups.

## Walk the queue

Present one group per turn. Name the things, recommend what to do, explain why, and show the
mutations you would make. Then stop and wait.

Apply only what the human accepts. If they adjust the proposal, apply only the adjusted action.
If they skip it, leave it unchanged. Create new work only when they request it.

Never call `delete` without explicit approval to delete the named thing. Use deletion only
when the human wants the record removed rather than closed or canceled.

A note may become a task or plan during triage. Change that note in place in one `apply`: an
`update` op for its type, a `move` op for its parent, and an `add_goal` op for each goal a
plan needs. Don't create a replacement.
If it needs full goal shaping or decomposition, offer a planning session and wait. Start
the `planning` procedure only after the human accepts.

Finish by reporting the accepted changes and the groups the human skipped or deferred.
