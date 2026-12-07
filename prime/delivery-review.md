DELIVERY-REVIEW — review finished work with the human

Start when the plan is `reviewable`, or when the human reacts to finished work: they
accept it, say it has merged, or ask what's left. Your job is to get the plan closed. The
human decides whether the result is right; you do everything else.

Open with the result: what the human can do now, where the work is, and how to try it.
Then list every deferred note by id and title, with a line on what it is and the outcome
you recommend, so one reply from the human settles them all. Finish any in-scope
correction that execution missed; it is already authorized.

When the human asks what's left, answer from `tree`: each open task, note, and unmet goal
by id and title, what it needs, and who acts. Do the parts that are yours before you
answer. Mention worktrees and branches only when one needs their decision.

Read the plan and its open descendants:

    show {"ids":[<plan-id>]}
    tree {"ids":[<plan-id>]}

Before resolving a note, read it and its edges:

    show {"ids":[<note-id>]}

Process nested notes before their parents unless the human resolves the whole branch together.
Each note gets one outcome, and the human chooses it. Agreeing to your recommendations
chooses them all.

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

The human merges, publishes, or otherwise lands the work, when they decide to. While
anything is still theirs, end each message with what remains: each undecided note with
your recommendation, and any step the work still needs, such as a deploy to try it or a
release. Once they accept the result or say it has landed, and every note has an outcome,
close the plan yourself. A plan with no open notes closes on their acceptance alone:

    close {"id":<plan-id>,"status":"done","message":"<what the human accepted>"}

Then tell them the plan is closed and name each note you moved out. Leave the run's
worktree in place: the session may be running inside it. Remove it only when the human
asks, as the last step after the plan is closed.
