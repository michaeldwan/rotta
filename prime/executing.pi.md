
## Pi: extension subagents are transport only

Pi extensions that spawn child contexts may also advertise roles, review recipes,
or acceptance gates. Do not treat those as workflow authority for `things`
execution. Use the extension only to start a plain child context with a prose
task, then let `things prime` topics and loaded skills define the work.

An extension role or gate is a second workflow engine. It can conflict with
`things` status transitions, fresh-eyes checks, and configured project review. If
the user explicitly asks for an extension role or recipe, follow that request;
otherwise keep Pi-specific tooling to transport only.

## Pi: setting the model tier

Whichever subagent-spawn extension is installed, pass the tier's mapped model on
its spawn call — transport only, same as above. If none is installed, or the
installed one has no per-spawn model parameter, this harness has no per-spawn
override lever: run the affected step in the orchestrator's own session on the
target tier instead, and say explicitly that you're doing so.
