---
name: execute
description: "Drive a things plan or single task to done autonomously — for each leaf (in dependency order via `things ready`) implement → validate → code review → fresh-eyes acceptance → close → commit. Use when the user says '/execute <id>', 'execute <plan-id>', 'build out this plan/task end to end', or hands off a things id to run autonomously. Takes a things id (plan or leaf) as argument."
---

# Execute

The full procedure lives in the `execute` skill installed by `things setup`.
Find it at `skills/execute/SKILL.md` relative to the repo root, or at
`~/.local/share/things/plugins/skills/execute/SKILL.md` if running outside
the repo. Read it and follow it.
