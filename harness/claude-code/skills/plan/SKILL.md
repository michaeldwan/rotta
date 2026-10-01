---
name: plan
description: "Use only when the human explicitly asks to plan in `things` -- for example, 'plan this', 'let's make a plan', 'write up a plan', or 'turn this into an executable plan'. Carry forward what's settled, propose the whole plan, revise it from feedback, then file and review it. Don't trigger for design, brainstorming, exploration, 'what's involved?', or 'I need to build X' unless the human asks to plan."
---

# things:plan

The procedure lives in the things MCP server. Call its `prime` tool, `mcp__things__prime`,
with this input and follow the procedure it returns:

```json
{ "topic": "planning" }
```

$ARGUMENTS
