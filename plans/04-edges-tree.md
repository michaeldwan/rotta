# Plan 04: Edges + tree

**Status:** pending
**Goal:** Wire up the edges table. Things can be linked with typed relationships. A `tree` command shows hierarchy.

## Dependencies

Plan 03 (properties — specifically `type` and `seq` for ordering).

## Work units

### 1. Edge CRUD in the DB layer

Functions on `DB`:
- `CreateEdge(ctx, sourceID, targetID, edgeType, reason) error`
- `GetEdges(ctx, thingID) ([]Edge, error)` — all edges where thingID is source or target
- `GetChildren(ctx, thingID) ([]Thing, error)` — things with `child_of` edge to this thing, ordered
- `GetBlockers(ctx, thingID) ([]Thing, error)` — things that block this thing
- `DeleteEdge(ctx, sourceID, targetID, edgeType) error`

Edge types: `child_of`, `blocks`, `duplicate_of`, `supersedes`, `relates_to`.

TDD: create edges, query them, verify cascade delete when a thing is deleted. Test that invalid thing IDs are rejected (foreign key constraint).

### 2. Edges in the JSON API

`things link <source> <target> --json '{"type": "child_of", "reason": "part of auth refactor"}'`
`things unlink <source> <target> --json '{"type": "child_of"}'`

`things show` includes edges in output:
```json
{"id": "...", "title": "...", "edges": {"child_of": ["parent-id"], "blocks": [], "blocked_by": []}}
```

Exact output shape TBD — the key question is whether edges are grouped by type, listed flat, or both.

### 3. Ordering

Children of a thing are ordered by:
1. Topological order by `blocks` edges (dependencies first)
2. `seq` property (auto-assigned on creation as a child, widely spaced for cheap insertion-between)
3. `created_at`

TDD: create a plan with children, add blocks edges, verify ordering. Test reordering via `seq` property update.

### 4. `things tree <id>`

Display the hierarchy rooted at a thing. JSON output: nested structure showing children, their status, and their children recursively. Something like:
```json
{"id": "...", "title": "...", "status": "open", "children": [
  {"id": "...", "title": "...", "status": "done", "children": []},
  {"id": "...", "title": "...", "status": "open", "children": [...]}
]}
```

Test: build a multi-level hierarchy, verify tree output matches.

## What does NOT get built

- Context inheritance (plan 05)
- `next` command (plan 05)
- `--parallel` mode (later)
- `claim` / `release` (later)
- `reorder` command (later — agents can update `seq` directly)

## Open questions for implementer

- Cycle detection for `blocks` edges — needed for topological sort. Error on creation of a cycle, or detect and warn at query time?
- `seq` spacing — start at 1000, increment by 1000? Allows ~999 insertions between any two siblings before needing rebalancing.
- Whether `link`/`unlink` are separate commands or part of `update --json`.

## Verification

`mise run test` passes. Can create a plan, add child tasks, link blockers, and `things tree` shows the correct hierarchy.
