---
name: plan-review
description: "Review a `things` plan for executability — could another agent pick up any leaf and ship it without asking questions? Use when the user says 'review the plan', 'plan-review <id>', or when invoked as a subagent from plan-authoring. Read-only: returns findings, does not modify the plan."
---

# Plan Review

The review checklist — executability per leaf, edge wiring vs body claims, walkable
conditions, the sibling-field check, the settled-surface check — lives in the binary,
in the planning topic, always current with the tool. Run it and apply the checklist
there:

```
things prime planning
```

The "hand to fresh eyes" section of that topic is what this skill executes. Load the
plan (`things show <id>`, `things tree <id>`, and `things show <child>` per leaf), walk
each item, and return findings grouped by severity (blocker / concern / nit) ending in
a one-line verdict (ready / fix blockers / re-shape). This skill is **read-only** — it
returns findings; the author acts on them.

This file is only the discovery pointer. Do not duplicate the checklist here — when it
changes, it changes in the binary.
