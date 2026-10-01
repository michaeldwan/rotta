---
name: execute
description: "Drive one or more filed `things` plans or tasks autonomously: claim ready work in dependency order, have each task built, close and commit completed work, then run the project checks and configured `after_run` hook across the full change before verifying goals. Given plans stay open for human review; given tasks close after the end pass. Use when the user says '/things:execute <id> [<id>...]', 'build out this plan/task end to end', or hands off one or more things ids to run autonomously. Takes one or more things ids (plans and/or tasks) as arguments."
argument-hint: "<id> [<id>...]"
---

# things:execute

The procedure lives in the things MCP server. Call its `prime` tool, `mcp__things__prime`,
with this input and follow the procedure it returns:

```json
{ "topic": "executing" }
```

The ids to execute: $ARGUMENTS. If none are listed, they're the ids the user gave.
