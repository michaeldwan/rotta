
## Pi: extension subagents are transport only

Use an extension to start a plain child context. Ignore its roles, recipes, and gates unless
the user asks for them; this procedure controls execution.

If the launcher accepts `requiredTools`, pass
`["codemode", "mcp__things__prime", "mcp__things__show"]`.

Include the project named in your Things MCP instructions in each worker handoff. Have the
worker verify that its Things MCP instructions name the same project before reading the
assignment. It must complete the implementation procedure's initial MCP reads before editing.
If startup fails, the project can't be verified, or those reads fail, stop and report the
failure. Workers use the things MCP tools, never a `things` binary.

{{#anyModel}}The model lever is the extension's model parameter, when it has one.{{/anyModel}}
