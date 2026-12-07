rotta tracks notes, tasks, and plans. Load procedures with `prime`.

## Tools

Reads: `show`, `list`, `tree`, and `ready`, the unclaimed work that can start now.
Writes: `create`, `update`, `close`, `reopen`, `move`, `delete`, `link`, `unlink`,
`add_comment`, `delete_comment`, and for goals `add_goal`, `edit_goal`, `remove_goal`,
`approve_goals`, `reject_goal`, `mark_goal_achieved`, `mark_goal_unmet`. `apply` runs
several writes in one transaction. A claim marks work as in use: `claim`, `release`.

## Model

A thing is a `note`, `task`, or `plan`, with status `open`, `done`, or `canceled`. A note
is something noticed, not adopted as work. A task is a step under a plan or task,
its `child_of` parent. A plan is a task with goals; things under it read its body by
`show`ing their ancestors.

A goal pairs an `outcome` with a `verification`. It is approved before work starts and
marked achieved or unmet after its verification runs.

`frontier` is `ready`, `blocked` (`frontier_reasons` says why), `reviewable` (a plan with
work finished and goals achieved), `open` for a note, `done`, or `canceled`.

{{> claims}}

## Writing things

Write what is true now and what to do; the reader missed the session. Leave out how you
found it and what was rejected. Name a file or command only if the reader needs it. Keep
exact terms and limits. Sizes: plan body 250 words, task 120, note 60, comment 50.
To the human, name a thing by id and title.

## Project

Calls use Current context. Pass `project` if it has none or you mean another; `projects`
lists them. `create_project` starts one if the human asks.

## Procedures

`planning`, `implementing`, `executing`, `goal-verification`, `delivery-review`,
`triage`, and `reference`.
