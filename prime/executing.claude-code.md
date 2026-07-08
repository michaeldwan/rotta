
## Claude Code: the Workflow tool

The Workflow tool is Claude's code-driven equivalent of this prose orchestration:
it drives the same fan-out, just expressed as code rather than narrated steps, and
is roughly token-equivalent for equal fan-out. Plugins cannot bundle a workflow
script as a first-class component — the path is a skill or command that CALLS the
Workflow tool. Prose orchestration as described above is the baseline; reach for
the Workflow tool when you want the run expressed as code.

## Claude Code: setting the model tier

Every subagent spawn above goes through the `Agent` tool. Pass the tier's mapped
model as that call's `model` parameter — it takes precedence over any agent
definition's frontmatter and, left unset, falls back to the parent session's model.
Never leave it unset: an unset `model` is exactly the inheritance the tier policy
forbids.
