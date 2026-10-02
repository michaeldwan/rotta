things — structured work for agents and humans.

## Tools

`show`, `list`, `tree`, and `ready` read things. `new`, `comment`, `update`, `link`,
`unlink`, and `delete` write them, and `apply` runs several writes in one transaction.
`claim` and `release` hold work. `prime` loads a procedure. Each tool's schemas give its
input and output. A human starts `execute`, `planning`, or `triage` as a prompt.

## Model

A thing is a `note`, `task`, or `plan`, with status `open`, `done`, or `canceled`. A note
captures something noticed but not adopted as work. A task is a step of work under a plan
or task, its `child_of` parent. A plan is a task with goals; its body is inherited by the
things under it.

A goal pairs an `outcome` with a `verification`. It is approved before work starts and
stamped `achieved` or `unmet` once its verification has run. A plan can't close until
every goal is achieved.

`frontier` says where a thing stands: `ready` to work now, `blocked` (`frontier_reasons`
says on what), `reviewable` (a plan whose work is finished and goals achieved), `open` for
a note, `done`, or `canceled`. `ready` lists ready work nobody has claimed.

A claim marks work as in use.
{{> claims}}

## Project

Every call works within the project named under "Current context": `list`, `tree`, and
`ready` search it, and `new` files into it. No tool takes a project. A project marked new
has no things yet: its first write creates it and says so in `created_project`.

## Procedures

Load a procedure with `prime` and its topic: `planning`, `implementing`, `executing`,
`goal-verification`, `delivery-review`, `triage`, or `operating`. `reference` holds the
rules for types, edges, goals, frontier reasons, and claims.
