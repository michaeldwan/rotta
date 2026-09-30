DELIVERY-REVIEW — review finished work with the human

Start when the plan is `reviewable`. Review two things with the human: their reaction to the
finished result, and every open note under the plan. The human decides whether the result is
right and what happens to each note.

Read the plan and its open descendants:

    things show <plan-id> --fields all
    things tree <plan-id> --fields all

Before resolving a note, read it and its edges:

    things show <note-id> --fields all

Process nested notes before their parents unless the human resolves the whole branch together.
For each note, choose one outcome:

- **Fix now.** Make a small correction that doesn't change a goal. Close the note with the fix:

      things update <note-id> --body '{"status":"done","message":"<what you fixed>"}'

- **Turn it into more work under this plan.** Use `things prime planning` with the human. Refine
  the note itself into a task or nested plan instead of creating a replacement. If its current
  parent is a note, include `reparent_to` in the same `things apply` update that changes its
  type, naming the plan or another task or plan as its parent.

- **Detach it as separate work.** Keep the note open, remove every `child_of` parent, and retain
  its connection to the plan:

  ```sh
  things apply --body @- <<'JSON'
  {"op":"update","id":"<note-id>","reparent_to":null}
  {"op":"link","source":"<note-id>","target":"<plan-id>","type":"relates_to"}
  JSON
  ```

  If the `relates_to` edge already exists, omit the link operation.

- **Close it as not a problem.** Record why no work is needed:

      things update <note-id> --body '{"status":"canceled","message":"<why no work is needed>"}'

If review changes the artifact, rerun every project check and verify every plan goal again with
`things prime goal-verification`. Keep fixing and rechecking until they pass before landing.

The human decides when to merge, publish, or otherwise land the work. Never do that for them.
After the human accepts the result and every note is resolved, they close the plan:

    things update <plan-id> --body '{"status":"done","message":"<what the human accepted>"}'
