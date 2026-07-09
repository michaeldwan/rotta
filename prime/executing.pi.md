
## Pi: extension subagents are transport only

Pi extensions that spawn child contexts may also advertise roles, review recipes,
or acceptance gates. Do not treat those as workflow authority for `things`
execution. Use the extension only to start a plain child context with a prose
task, then let `things prime` topics and loaded skills define the work.

An extension role or gate is a second workflow engine. It can conflict with
`things` status transitions, fresh-eyes checks, and configured project review. If
the user explicitly asks for an extension role or recipe, follow that request;
otherwise keep Pi-specific tooling to transport only.

## Pi: choosing the model

Whichever subagent-spawn extension is installed, its spawn call is transport only
(same as above) — if it takes a model parameter, that's the lever for the tier you
picked. Pass a model this pi session is actually configured for; recognizing a name
is not the same as being credentialed to run it. When you can't name a configured
model for the tier, omit the parameter so the spawn inherits your session's model,
and say so. If no extension is installed, or the installed one has no model
parameter, there's no per-spawn lever at all: run the affected step in the
orchestrator's own session and say explicitly that you're doing so.
