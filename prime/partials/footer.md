
## Tools

Procedures write a call as a tool name and its JSON input: call that tool with that input
as its arguments. `<id>`, `<plan-id>`, and the like stand for a thing's integer id, sent as
a number, not a string. `apply` takes its ops as an `ops` array, in order, each a write
tool's input with `op` naming the tool and no `token`; a `token` goes beside `ops`.

Load a procedure with the `prime` tool.
