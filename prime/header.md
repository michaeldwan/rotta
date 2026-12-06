rotta tracks notes, tasks, and plans. Load procedures with `prime`.

## Tools

Reads: `show`, `list`, `tree`, and `ready`, the unclaimed work that can start now.
Writes: `create`, `update`, `close`, `reopen`, `move`, `delete`, `link`, `unlink`,
`add_comment`, `delete_comment`, and for goals `add_goal`, `edit_goal`, `remove_goal`,
`approve_goals`, `reject_goal`, `mark_goal_achieved`, `mark_goal_unmet`. `apply` runs
several writes in one transaction. A claim marks work as in use: `claim`, `release`.

## Model

A thing is a `note`, `task`, or `plan`, with status `open`, `done`, or `canceled`. A note
captures something noticed but not adopted as work. A task is a step under a plan or task,
its `child_of` parent. A plan is a task with goals; things under it read its body by
`show`ing their ancestors.

A goal pairs an `outcome` with a `verification`. It is approved before work starts and
marked achieved or unmet after its verification runs. A plan can't close until every goal
is achieved.

`frontier` says where a thing stands: `ready` to work now, `blocked` (`frontier_reasons`
says on what), `reviewable` (a plan whose work is finished and goals achieved), `open` for
a note, `done`, or `canceled`.

{{> claims}}

## Writing things

Lead with the purpose. Use active verbs, familiar words, and one idea per sentence.
Keep exact terms, limits, and exceptions. Cut repeated reasons and history.
To the human, name a thing by id and title.

## Project

Calls use Current context. Pass `project` if it has none or you mean another; `projects`
lists them. `create_project` starts one if the human asks.

## Procedures

`planning`, `implementing`, `executing`, `goal-verification`, `delivery-review`,
`triage`, and `reference`.
