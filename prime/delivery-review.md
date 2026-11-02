DELIVERY-REVIEW — review finished work with the human

Start when the plan is `reviewable`. Review two things with the human: their reaction to the
finished result, and the notes execution explicitly deferred, with the reason for each.
Routine in-scope corrections belong to execution and should already be resolved. If any
were missed, finish them without asking for the same authorization again. The human decides
whether the result is right and what happens to the deferred work.

Read the plan and its open descendants:

    show {"ids":[<plan-id>]}
    tree {"ids":[<plan-id>]}

Before resolving a note, read it and its edges:

    show {"ids":[<note-id>]}

Process nested notes before their parents unless the human resolves the whole branch together.
For each note, choose one outcome:

- **Fix now.** Make a small correction that doesn't change a goal. Close the note with the fix:

      close {"id":<note-id>,"status":"done","message":"<what you fixed>"}

- **Turn it into more work under this plan.** Follow the `planning` procedure with the human.
  Refine the note itself into a task or nested plan instead of creating a replacement. If its
  current parent is a note, put a `move` op naming the plan, or another task or plan, as its
  `parent` in the same `apply` as the `update` op that changes its type.

- **Detach it as separate work.** Keep the note open, remove every `child_of` parent, and retain
  its connection to the plan. Run one `apply` with these ops:

  ```jsonl
  {"op":"move","id":<note-id>,"parent":null}
  {"op":"link","source":<note-id>,"target":<plan-id>,"type":"relates_to"}
  ```

  If the `relates_to` edge already exists, omit the link operation.

- **Close it as not a problem.** Record why no work is needed:

      close {"id":<note-id>,"status":"canceled","message":"<why no work is needed>"}

If review changes the artifact, rerun every project check and verify every plan goal again with
the `goal-verification` procedure. Keep fixing and rechecking until they pass before landing.

The human decides when to merge, publish, or otherwise land the work. Never do that for them.
After the human accepts the result and every note is resolved, they close the plan:

    close {"id":<plan-id>,"status":"done","message":"<what the human accepted>"}
