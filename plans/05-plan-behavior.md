# Plan 05: Plan behavior + context inheritance

**Status:** pending
**Goal:** The core differentiator. A thing with `type: plan` passes its body as inherited context to its children. `things next` returns the next actionable thing.

## Dependencies

Plan 04 (edges + tree).

## Design context

This is the feature that dissolves plan-rot. When an agent picks up a child task, it sees the parent plan's body automatically — no re-stating, no stale handoff docs. The plan body is a living artifact; its children are real work units; context flows down `child_of` edges.

## Work units

### 1. Context inheritance in `show`

When showing a thing that is a child of a plan, include the plan's body as inherited context in the output:
```json
{
  "id": "...", "title": "implement OAuth callback", "status": "active",
  "inherited_context": [
    {"id": "parent-id", "type": "plan", "title": "Auth refactor", "body": "the plan body..."}
  ],
  "siblings": [
    {"id": "...", "title": "Add JWT lib", "status": "done"},
    {"id": "...", "title": "Migrate session store", "status": "open"}
  ]
}
```

Inheritance walks up `child_of` edges. A task that's a child of a task that's a child of a plan inherits from the plan. Only `type: plan` things contribute their body to inherited context.

Sibling context is also included — the agent should know what else is in the plan and what's already done.

TDD: build a plan with children, show a child, verify inherited context appears. Test multi-level inheritance. Test that `relates_to` edges do NOT inherit context.

### 2. `things next [--scope <id>]`

Returns the next actionable thing — the highest-priority unblocked open thing.

With `--scope`: next within a specific plan's children.
Without `--scope`: next across everything (filtered by context defaults once those exist).

"Actionable" means: status is open, no unfinished blockers.

Ordering per DESIGN.md: topological (blockers first), then seq, then priority, then created_at.

Returns a single JSON object. If nothing is actionable, empty output (not an error).

TDD: create a plan with ordered, blocked children. Verify `next` returns the right thing as blockers are completed.

### 3. `things prime`

Outputs stable session context: how to use the tool, what scope is in focus, conventions. Not live state — this is loaded once at session start and doesn't go stale.

Exact content TBD, but at minimum:
- Tool usage summary (available commands, JSON input convention)
- Current scope context (which repo, which plan is in focus if any)
- Project conventions (from project config, once that exists)

This is the command that goes in AGENTS.md / system prompts.

## What does NOT get built

- Config-driven project conventions for prime
- `next --parallel` (returns set of unblocked things for fan-out)
- Smart context-derived default scope

## Open questions

- How deep does inheritance walk? Only direct parent, or all ancestors? Recommendation: all ancestors, but only `type: plan` things contribute body text. A task-under-a-task-under-a-plan gets the plan's context.
- Should `next` accept `--json` for additional filtering? Probably yes for consistency, but the scope flag might be sufficient for now.
- `prime` content — this will evolve significantly with usage. Start minimal.

## Verification

`mise run test` passes. The self-hosting experience: create a plan for the next feature, add child tasks, `things next` tells you what to work on, `things show` on a task gives you the plan context.
