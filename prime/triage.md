TRIAGE — shrink the backlog with the human

Triage removes work the human no longer wants and organizes what remains. Create a thing only
when the human asks for it. The human decides every change.

## Scan

Run the existing queries:

    things ready
    things list
    things list --filter '{"stale":true}'
    things list --filter '{"type":["note"],"unparented":true}'
    things list --filter '{"search":"..."}'

Use the search filter to find possible duplicates across titles, bodies, goals, and comments.
Before judging any thing, read it:

    things show <id> --fields all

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

Never run `things delete` without explicit approval to delete the named thing. Use deletion only
when the human wants the record removed rather than closed or canceled.

A note may become a task or plan during triage. Update that note in place, including its parent
and any goals required by its new type in the same `things apply`; don't create a replacement.
If it needs full goal shaping or decomposition, offer a planning session and wait. Start
`things prime planning` only after the human accepts.

Finish by reporting the accepted changes and the groups the human skipped or deferred.
