
## Claude Code: the Workflow tool

The Workflow tool is Claude's code-driven equivalent of this prose orchestration:
it drives the same fan-out, just expressed as code rather than narrated steps, and
is roughly token-equivalent for equal fan-out. Plugins cannot bundle a workflow
script as a first-class component — the path is a skill or command that CALLS the
Workflow tool. Prose orchestration as described above is the baseline; reach for
the Workflow tool when you want the run expressed as code.

## Claude Code: choosing the model

Every subagent spawn above goes through the `Agent` tool, whose `model` parameter
sets that spawn's model — it takes precedence over any agent definition's frontmatter
and, left unset, falls back to the parent session's model. Once you've decided a tier
for a spawn, pass a model you know Claude Code can run as `model`. Leaving it unset is
a legitimate choice, not a forbidden one: it inherits your session's model, which is
the right call for a step you're keeping on the orchestrator's tier or one you can't
confidently map to a cheaper model.
