things tracks this project's notes, tasks, and plans. Load the procedure for planning, building, review, or triage with the `prime` tool.

## Tools

Reads: `show`, `list`, `tree`, and `ready`, the unclaimed work that can start now.
Writes: `create`, `update`, `close`, `reopen`, `move`, `delete`, `link`, `unlink`,
`add_comment`, `delete_comment`, and for goals `add_goal`, `edit_goal`, `remove_goal`,
`approve_goals`, `reject_goal`, `mark_goal_achieved`, `mark_goal_unmet`. `apply` runs
several writes in one transaction. A claim marks work as in use: `claim`, `release`.

## Model

A thing is a `note`, `task`, or `plan`, with status `open`, `done`, or `canceled`. A note
captures something noticed but not adopted as work. A task is a step of work under a plan
or task, its `child_of` parent. A plan is a task with goals; its body is inherited by the
things under it.

A goal pairs an `outcome` with a `verification`. It is approved before work starts and
marked achieved or unmet after its verification runs. A plan can't close until every goal
is achieved.

`frontier` says where a thing stands: `ready` to work now, `blocked` (`frontier_reasons`
says on what), `reviewable` (a plan whose work is finished and goals achieved), `open` for
a note, `done`, or `canceled`.

{{> claims}}

## Project

Every call works in the project named under "Current context"; no tool takes a project. A
project marked new has no things until its first write creates it, which says so in
`created_project`.

## Procedures

`prime` topics: `planning`, `implementing`, `executing`, `goal-verification`,
`delivery-review`, `triage`, `operating`, and `reference`, the rules for types, edges,
goals, frontier reasons, and claims.
