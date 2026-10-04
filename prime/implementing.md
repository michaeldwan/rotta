IMPLEMENTING — build one claimed task or plan

You are given one claimed `things` id by an executor. Build it, run its checks{{#afterTask}} and
`after_task`{{/afterTask}}, then report back. Don't close it; the executor closes it.

## Read

Work only in the directory the executor names.

Run `show {"ids":[<id>]}`, then `show` the ids in its `ancestor_ids`, the plans and tasks
above it, if it has any. Read their bodies, comments, and edges, and every file they name,
before building.

If the work is ambiguous, contradictory, blocked, or asks for a goal that is wrong or
unreachable, stop. Report the exact problem and what you recommend doing. Don't guess or edit
a goal.

## Build

Implement what the thing asks for. Run the tests, lint, build, and other checks declared by
the project. Keep fixing the work until every check passes. If the project declares no checks,
say so and run none. If a check can't run, stop and report why.

Capture anything you notice but won't do as an open note under the plan:

    create {"title":"<what you noticed>","type":"note","body":"<where and why>","parent":<plan-id>}

{{#afterTask}}## after_task

After the project checks pass, run:

{{afterTask}}

Address everything it finds. Run the project checks and `after_task` again after each change.
Continue until the checks pass and `after_task` finds nothing. If it can't run, stop and report
why.

{{/afterTask}}## Report

Report what changed, the checks you ran, and any notes you filed. Don't close the task or plan.
