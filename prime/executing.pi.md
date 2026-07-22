
## Pi: extension subagents are transport only

Pi extensions that spawn child contexts may also advertise roles, review recipes,
or acceptance gates. Do not treat those as workflow authority for `things`
execution. Use the extension only to start a plain child context with a prose
task, then let `things prime` topics and loaded skills define the work.

An extension role or gate is a second workflow engine. It can conflict with
`things` status transitions, fresh-eyes checks, and configured project review. If
the user explicitly asks for an extension role or recipe, follow that request;
otherwise keep Pi-specific tooling to transport only.

The model lever, if the installed spawn extension has one, is its model parameter. Pick
the tier per the executing topic, then pass a model this pi session is credentialed for —
recognizing a name is not the same as being able to run it.
