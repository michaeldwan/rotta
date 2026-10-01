
## Pi: extension subagents are transport only

Use an extension to start a plain child context. Ignore its roles, recipes, and gates unless
the user asks for them; this procedure controls execution.

Start each worker with `requiredTools: ["codemode", "mcp__things__prime", "mcp__things__show"]`,
so a worker without the things tools fails at startup instead of working without them. If one
fails that way, stop and report it. Workers use the things MCP tools, never a `things` binary.

{{#anyModel}}The model lever is the extension's model parameter, when it has one.{{/anyModel}}
