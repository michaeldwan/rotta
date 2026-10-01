---
description: Execute things plans or tasks by id
argument-hint: "<id> [<id>...]"
---

The procedure lives in the things MCP server. Call its `prime` tool, `mcp__things__prime`,
with this input and follow the procedure it returns:

```json
{ "topic": "executing" }
```

The ids to execute: $ARGUMENTS. If none are listed, they're the ids the user gave.
