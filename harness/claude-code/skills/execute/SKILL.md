---
name: execute
description: "Drive one or more filed `rotta` plans or tasks autonomously: claim ready work in dependency order, have each task built, close and commit completed work, then run the project checks and configured `after_run` hook across the full change before verifying goals. A given plan closes once the human accepts the result; a given task closes after the end pass. Use when the user says '/rotta:execute <id> [<id>...]', 'build out this plan/task end to end', or hands off one or more rotta ids to run autonomously. Takes one or more rotta ids (plans and/or tasks) as arguments."
argument-hint: "<id> [<id>...]"
---

# rotta:execute

The procedure lives in the rotta MCP server. Call that server's `prime` tool with this
input and follow the procedure it returns:

```json
{ "topic": "executing" }
```

The ids to execute: $ARGUMENTS. If none are listed, they're the ids the user gave.
