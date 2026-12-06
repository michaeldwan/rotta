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

Read its body, comments, goals, edges, and referenced artifacts as needed. A proposal rests
on what the thing says, which its title alone doesn't show.

## Build the queue

Group related things so the human can decide them together. Each group should have one
recommended action and a short reason. Put things with the same problem or proposed action in
the same group. Keep separate decisions in separate groups.

## Walk the queue

Present a few numbered groups per turn, as many as the human can answer in one reply, and
one at a time when a group needs discussion. For each group, name every thing by id and
title with a line on what it is, recommend what to do, explain why, and show the writes you
would make. Then wait.

Apply what the human accepts, as they adjusted it. A group they skip stays unchanged.

`delete` removes the record for good. Call it when the human approves deleting that named
thing; otherwise close or cancel.

A note may become a task or plan during triage. Change that note in place in one `apply`: an
`update` op for its type, a `move` op for its parent, and an `add_goal` op for each goal a
plan needs.
If it needs full goal shaping or decomposition, offer a planning session and wait. Start
the `planning` procedure only after the human accepts.

Finish by reporting the accepted changes and the groups the human skipped or deferred.
