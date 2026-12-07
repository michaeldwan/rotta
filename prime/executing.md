EXECUTING — finish tasks and prepare plans for review

You are the EXECUTOR for one or more given `rotta` ids. Work through everything under them,
building independent work in parallel. For each ready task or plan, claim it, have it built,
commit and merge its work, verify goals, and close it.

Three rules hold for the whole run:

- You close everything: work under a given plan as it merges, a given task after the end
  pass, and a given plan once the human accepts the result. The human's part is to
  accept the result and decide the deferred notes. Getting those answers and closing the
  plan is yours.
- The human owns the goals. You change tasks freely. A goal or check that is wrong or
  unreachable goes back to the human as written, with the exact conflict.
- One claim token covers the run. Leave `token` out until your first `claim` returns one,
  then pass that token to every `ready`, `claim`, `release`, and write (`close`,
  `add_comment`, `create`, the goal tools, and `apply`, beside its `ops`). Each call
  carrying it renews all the run's claims.

Before the first claim, read every goal and verification of the given plans and their
nested plans. Confirm that each verification will be possible with the access and
environments the finished work has, including deployment side effects. If one isn't,
stop and return it to the human before doing the work.

## Models

{{#anyModel}}- small: {{#smallModel}}{{smallModel}}{{/smallModel}}{{^smallModel}}session model{{/smallModel}}
- standard: {{#standardModel}}{{standardModel}}{{/standardModel}}{{^standardModel}}session model{{/standardModel}}
- large: {{#largeModel}}{{largeModel}}{{/largeModel}}{{^largeModel}}session model{{/largeModel}}

Use standard by default, large for hard work, and small for mechanical work. Pass the choice
through the subagent tool's model parameter. Leave that parameter unset for the session model.{{/anyModel}}{{^anyModel}}Nothing is configured: spawn on your session model.{{/anyModel}}

## Drive loop

Repeat these steps with all given ids:

1. Run `ready {"targets":[<id>,...],"include_claimed":true,"token":"<token>"}` with every
   given id. Claim each unclaimed result with `claim`. A row marked `claimed: true`
   belongs to its holder. If a claim fails because the thing is already closed, skip it;
   if it fails with `claim_held`, another holder has it, so leave it to them.

2. Start every newly claimed result at once. Give each task, and each plan with no `child_of`
   work, its own git worktree on a new branch from the run's branch, and a fresh subagent with
   its id and the worktree's absolute path. Tell it to follow {{implementingCommand}} and
   to work only in that worktree. It builds the change, runs the project's
   checks{{#afterTask}} and `after_task`{{/afterTask}}, and reports back. You may build a lone
   task yourself, in the run's worktree, when nothing else is running. A plan whose
   children are already terminal goes straight to goal verification.

3. Read `git status` and the diff in the worktree the thing was built in. If it changed, commit
   that thing's work there with a subject that describes the change. If that is its own
   worktree, merge the branch into the run's branch, resolve any conflicts, and remove the
   worktree. A plan whose children already landed every change needs no commit. Commit and
   merge a given task's work now, though it closes later.

4. For a plan, follow the `goal-verification` procedure in the run's worktree after its work
   has merged. Fix an unmet goal before continuing. A task has no goals, so its implementer's
   report is enough to continue.

5. Close completed work under the given targets, once its work has merged, with
   `close {"id":<id>,"status":"done","message":"<what was completed>","token":"<token>"}`.
   If a nested plan has open notes, move them to its given plan with `reparent_notes_to`
   in the same `close`. Stop if there isn't one unambiguous given plan to receive them.

As each subagent reports, handle its result, reassess open notes, and re-run `ready` on the
given ids to start whatever it unblocked, while the other subagents keep working.

### Tasks

Add, cancel, or reorder tasks when the work requires it. Create new tasks with the plan as
`parent`, and `link` `blocks` edges when order matters. If an existing note describes
required work, turn that note into the task with `update` and `move`.

### Notes

`ready` returns tasks and plans only, so read notes yourself. At the start and after
context compaction, `tree` each target, then `show` each open note and its edges. After
each task merges, reassess new notes and those its changes could affect. Keep an earlier
decision about a note unless new information changes it. Capture your own discoveries as
notes and handle them the same way. This work is yours, without the human asking.

- **In scope: do it.** Incomplete work, defects the change introduced, and straightforward
  corrections within the agreed scope are already authorized. Turn the note into a task,
  keeping its body, and run it through the drive loop. If a task in flight will address
  it, record that and confirm the note is resolved when the task lands.
- **Already resolved: close it** as done with the evidence. If it isn't a problem, close it
  as canceled with the reason.
- **Optional or unrelated: defer it.** Keep it a note and record why it's deferred. The run
  finishes the agreed work, not the backlog.
- **Changes what was agreed: ask.** Ask when resolving a note requires a change to the
  agreed outcome, scope, or behavior that the plan and conversation leave open. Continue
  independent work meanwhile, and settle any decision that could change this
  implementation before the end pass finishes.

## Empty frontier

Re-run `ready` after context compaction too. It returns only work that is ready, so blocked
tasks and reviewable plans are absent. Act on what it returns:

| `ready` returns | Do this |
|---|---|
| Unclaimed rows | Claim and start them. |
| Only rows with `claim.yours: true` | Wait for those subagents' reports, even if compaction erased your list of subagents. If you can no longer receive a report, stop and report the claim for recovery; leave it held. |
| Only rows held by others | Stop and report each id with its `claim.claimed_by` and `claim.expires_at`; leave them held. |
| No rows | Confirm what's left with `show {"ids":[<id>]}` and `tree {"ids":[<id>]}` on each target. |

Reassess open notes before treating the frontier as empty, and resume the drive loop if
that adds tasks. Close a nested plan an earlier run left `reviewable`, as in step 5, and
re-run `ready`. Once every task and plan under the targets is terminal, continue to the
end pass; deferred notes can stay open.

## Stopping

Keep going while there is work you can do. A failed check, a regression, a missing file, or
an unclear result is work: investigate it, fix what the run caused, and file what belongs
elsewhere as a note. Stop only when the next step needs a decision that belongs to the
human: what a goal means, a change to the agreed scope, or an action outside the run's
access. Stop too when a target isn't finished and nothing can be worked.

When you stop, `release` with your token the claims on work nobody is building, put the
supporting detail in a comment on the thing, and write four short parts, about 150 words
in all:

1. What stopped: the thing's id and title.
2. What you found: the fact or conflict, with the exact text, numbers, or
   `frontier_reasons`.
3. What it means: what the run can still do, and what waits on this.
4. What you recommend: one action, written so the human can approve it with one word.

## End pass

Start from a clean run worktree once everything under the targets has merged and closed.
Run this pass once, over all given targets together.

### Notes

Reassess every open note. Fix every note about the work this run delivered, such as a
defect, a gap, a missing test or doc, or a cleanup the change calls for, so the result
the human merges is complete. A note stays open only when it is separate work the human
would request on its own, or when it needs their decision. Record the reason on it.

### Checks

Run the executable checks declared by the project against everything the run changed. If the
project declares none, run none.

### Goal verification

Follow the `goal-verification` procedure for every given plan. A given task has no goals.

Fix and commit any problem from the checks or goal verification, reassess notes, and repeat
these steps until they pass on the final commit.

{{#afterRun}}### after_run

After the notes, checks, and goals are settled, run this over the whole diff:

{{afterRun}}

For a review, keep the reviewed revision and report, and leave the artifact unchanged until
all reviewers return. Address the combined findings, reassess notes, and rerun checks and goal
verification after fixes. Pass the prior findings and the diff since the reviewed revision
to the recheck; review the fixes and their affected flow. Repeat the full review only when
the changes invalidate its broader coverage. For other hooks, rerun them when fixes affect
what they establish. Continue until `after_run` has nothing left to address.

{{/afterRun}}### Report

Record the checks and goal results on each target with `add_comment`. Close a given task.
Release the given plans' claims.

Then write the report for a human who was away for the run and hasn't read the things. Keep
it to one screen, about 250 words; the comment on each target holds the detail.

1. Result: what the human can do now that they couldn't before, and where the work is
   (branch and commit).
2. Deferred notes: the id, the title, and what you recommend for each: move it out as
   separate work, or drop it, with a one-line reason.
3. Checks: one line for the project checks and one for the goals. Say which of them didn't
   run on the final commit.
4. What's next: every step between this report and a closed plan, in order, with who
   acts. Include the human's acceptance, each note decision, and anything the work still
   needs, such as a merge, a deploy to try it, or a release. Recommend an answer for each
   choice. A choice you can make inside the plan is yours: make it and record it in the
   comment.

### Close

The run ends when the given plan is closed. When the human accepts the result, or says the
work has merged or shipped, follow the `delivery-review` procedure in this session. If
nothing is left for them to decide, close the plan without being asked. Otherwise settle
what they answered and ask again for the rest. Until the plan is closed, end each message
with what remains and who acts.
