
## Claude Code: the Workflow tool

The Workflow tool is Claude's code-driven equivalent of this prose orchestration:
it drives the same fan-out, just expressed as code rather than narrated steps, and
is roughly token-equivalent for equal fan-out. Plugins cannot bundle a workflow
script as a first-class component — the path is a skill or command that CALLS the
Workflow tool. Prose orchestration as described above is the baseline; reach for
the Workflow tool when you want the run expressed as code.

The model lever is the `Agent` tool's `model` parameter — it overrides any agent
definition's frontmatter, and left unset inherits your session's model. Pick the tier
per the executing topic, then pass a model Claude Code can run.
