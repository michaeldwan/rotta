# Plan 04: Edges + tree

**Status:** ready
**Goal:** Wire up the `edges` table end-to-end. Things can be linked with typed relationships. `things show` surfaces edges; `things tree` walks the `child_of` hierarchy.

## Dependencies

Plans 01 (DB scaffold), 02 (CRUD CLI), 03 (properties + provenance). All landed.

## Context

The `edges` table already exists from plan 01:

```
source_id, target_id, type, reason, created_at, created_by
PRIMARY KEY (source_id, target_id, type)
FOREIGN KEYS source_id, target_id → things(id) ON DELETE CASCADE
```

No edge code is written yet. The `Thing` struct doesn't surface edges, and there is no `link`/`unlink`/`tree` command.

Decisions locked in during plan revision (after 01–03 landed):

- **Function signatures:** free functions taking `*sqlite.Conn`, matching `thing.go` / `property.go`. No `context.Context`, no `DB` methods.
- **`seq` is a property, not a column.** Stored as a JSON number literal under the `seq` key on the child. Sibling order uses `seq` ascending; ties break on `created_at`.
- **`seq` auto-assignment:** when creating a `child_of` edge, if the source has no `seq` property, set it to `max(seq among existing children of target) + 1000`, or `1000` if first child. Manual override via the normal property API.
- **Cycle detection:** error at creation time for `child_of` and `blocks` (the two edge types whose semantics break under cycles). Implemented as a reachability check before insertion: would adding `(source → target)` make `source` reachable from `target` via same-type edges? `relates_to`, `duplicate_of`, `supersedes` allow cycles (no ordering semantics).
- **`link`/`unlink` are separate top-level commands**, not flags on `update`. Edges are not properties of a single thing; overloading `update` blurs that boundary.
- **Edges on `show`:** the existing `Thing` struct gets an `Edges` field that `GetThing` / `GetThingByPrefix` populate. `ListThings` does *not* populate edges (kept cheap for the list hot path). `omitempty` keeps list output unchanged.
- **Edge output shape:** grouped by direction and type — `{"outgoing": {"child_of": ["id"], "blocks": ["id"]}, "incoming": {"blocks": ["id"]}}`. Easier to scan than a flat list, and the agent can ask "what blocks me?" without scanning a heterogeneous array.
- **Topological sort by `blocks`:** deferred to plan 05 (`things next`). `tree` orders children by `seq` then `created_at`. Plan 05 will layer topo order on top when it lands.

## Critical files

- `internal/db/migrations/001_initial_schema.sql` — schema already correct; no migration.
- `internal/db/edge.go` — **new.** Edge CRUD, cycle detection, child enumeration.
- `internal/db/edge_test.go` — **new.** CRUD, cascade, cycle rejection, ordering.
- `internal/db/thing.go` — extend `Thing` with `Edges`; populate in `GetThing`/`GetThingByPrefix`.
- `cmd/things/link.go` — **new.** `things link <source> <target> --body '{...}'`.
- `cmd/things/unlink.go` — **new.** `things unlink <source> <target> --body '{"type":"..."}'`.
- `cmd/things/tree.go` — **new.** `things tree <id>` → nested JSON.
- `cmd/things/main.go` — register the three new commands.
- `tests/testdata/link_unlink.txtar` — **new.** End-to-end link, show, unlink.
- `tests/testdata/tree.txtar` — **new.** Multi-level hierarchy → tree output.
- `tests/testdata/edge_cycles.txtar` — **new.** Reject cycles on `child_of` and `blocks`.
- `AGENTS.md` — append `link`, `unlink`, `tree` to the command list.

## Work units

### 1. Edge CRUD in the DB layer (`internal/db/edge.go`)

```go
type Edge struct {
    SourceID  string `json:"source_id"`
    TargetID  string `json:"target_id"`
    Type      string `json:"type"`
    Reason    string `json:"reason,omitempty"`
    CreatedAt string `json:"created_at"`
    CreatedBy string `json:"created_by,omitempty"`
}

type CreateEdgeParams struct {
    Type   string `json:"type"`
    Reason string `json:"reason,omitempty"`
}

// CreateEdge inserts an edge. Both thing IDs must exist (FK enforces).
// For child_of and blocks, rejects edges that would create a cycle.
// For child_of, also auto-assigns a `seq` property on source if absent.
func CreateEdge(conn *sqlite.Conn, sourceID, targetID string, p CreateEdgeParams) (Edge, error)

// GetEdges returns all edges where thingID is source or target, grouped.
func GetEdges(conn *sqlite.Conn, thingID string) (EdgesByDirection, error)

// GetChildren returns things with child_of edge → parentID, ordered by
// seq property (numeric ascending, missing seq sorts last) then created_at.
func GetChildren(conn *sqlite.Conn, parentID string) ([]Thing, error)

// DeleteEdge removes one edge. No-op if absent.
func DeleteEdge(conn *sqlite.Conn, sourceID, targetID, edgeType string) error

type EdgesByDirection struct {
    Outgoing map[string][]string `json:"outgoing,omitempty"`
    Incoming map[string][]string `json:"incoming,omitempty"`
}
```

Valid edge types (validated on `CreateEdge`): `child_of`, `blocks`, `duplicate_of`, `supersedes`, `relates_to`. Unknown types error out — keeps the vocabulary stable before config-driven extension lands.

`created_by` on the edge comes from the actor resolver (same logic as `provenance.Detect`). Refactor: pull the actor-resolution out of `provenance.Detect` into an exported `provenance.Actor(env Env) string` so `CreateEdge` can call it without reaching for the whole detection map. `Detect` stays the only caller from `things new`.

**Cycle detection** (`child_of`, `blocks`): before insert, ask "is `sourceID` reachable from `targetID` following edges of this type?" Recursive CTE:

```sql
WITH RECURSIVE reachable(id) AS (
  SELECT target_id FROM edges WHERE source_id = ? AND type = ?
  UNION
  SELECT e.target_id FROM edges e JOIN reachable r ON e.source_id = r.id WHERE e.type = ?
)
SELECT 1 FROM reachable WHERE id = ? LIMIT 1
```

If `sourceID` is in the reachable set from `targetID`, reject.

**`seq` auto-assignment** for `child_of`: inside the same tx as the edge insert, check whether `source` has a `seq` property. If not, compute `max(value::int) + 1000` over `seq` properties of existing children of `target`, or `1000`. Store via `SetProperty` as a JSON number literal (`"1000"`).

**TDD:** create/get/delete; cascade on thing delete; FK violation on bad ID; reject unknown edge type; reject cycle on `child_of` and `blocks`; allow cycle on `relates_to`; `seq` auto-assigned on first child, then incremented; `seq` not clobbered if already set; `GetChildren` ordering.

### 2. Edges on the `Thing` struct (`internal/db/thing.go`)

```go
type Thing struct {
    // ...existing fields...
    Edges *EdgesByDirection `json:"edges,omitempty"`
}
```

`GetThing` and `GetThingByPrefix` populate `Edges` (nil if no edges either direction — `omitempty` drops it). `ListThings` leaves `Edges` nil. Reuse the new `GetEdges`.

Pointer (not value) so `omitempty` works cleanly: an empty struct still serializes as `{}`, which we don't want in list output.

**TDD:** extend `thing_test.go`: `GetThing` returns edges populated, `ListThings` returns things with nil edges.

### 3. `things link` / `things unlink` commands

`cmd/things/link.go`:

```
things link <source> <target> --body '{"type":"child_of","reason":"part of auth refactor"}'
```

Resolves both IDs via `GetThingByPrefix`. Parses `--body` into `CreateEdgeParams`. Calls `CreateEdge`. Output is the created `Edge` as JSON.

`cmd/things/unlink.go`:

```
things unlink <source> <target> --body '{"type":"child_of"}'
```

Parses `--body` for the type. Calls `DeleteEdge`. Output is `{}` (consistent shape; the operation succeeded if exit code is 0).

`reason` is optional and informational. It is not used to disambiguate edges — `(source, target, type)` is the unique key.

### 4. `things tree <id>` (`cmd/things/tree.go`)

Walks `child_of` downward from the given root, returning nested JSON:

```json
{
  "id": "...", "title": "Auth refactor", "status": "active",
  "children": [
    {"id": "...", "title": "Add JWT lib", "status": "done", "children": []},
    {"id": "...", "title": "Migrate session store", "status": "open", "children": [
      {"id": "...", "title": "Backfill sessions table", "status": "open", "children": []}
    ]}
  ]
}
```

Output node shape is intentionally minimal — `id`, `title`, `status`, `children`. The agent uses `things show` to drill in. Properties and edges are omitted from tree nodes to keep the structure scannable.

Implementation: one DB pass to load all things reachable from root via `child_of` (recursive CTE), then assemble the tree in Go. Order children by `seq` then `created_at` (the same ordering `GetChildren` returns).

`--depth N` flag, optional, default unlimited. Useful sanity guard on huge trees.

**TDD (integration):** create a 3-level hierarchy via `link`, run `tree`, assert nesting and ordering. Verify `seq` controls sibling order by linking children out of creation order.

### 5. Integration tests (`tests/testdata/`)

- `link_unlink.txtar` — create two things, link `child_of`, `show` the child includes parent in `edges.outgoing.child_of`, `show` the parent includes child in `edges.incoming.child_of`, `unlink`, edges gone.
- `tree.txtar` — build a multi-level tree, `things tree <root>` returns the expected nested shape and ordering. Verify `seq` auto-assignment by inspecting properties.
- `edge_cycles.txtar` — A `child_of` B, then try B `child_of` A → error. Same for `blocks`. `relates_to` cycle is allowed.

## What does NOT get built

- Context inheritance via `child_of` (plan 05).
- `things next` and topological sort by `blocks` (plan 05).
- `--parallel`, `claim`, `release` (deferred).
- Manual `reorder` command — agents can update `seq` via `things update --body '{"properties":{"seq":2500}}'`.
- `seq` rebalancing when gaps close. The 1000-wide spacing buys ~999 insertions between siblings; a real rebalancer can wait.
- Edge metadata table (`edge_properties`). Deferred per DESIGN.md.

## Verification

- `mise run test` passes (unit + integration).
- `mise run check` clean.
- Manual smoke:
  - `go run ./cmd/things new --body '{"title":"plan: auth refactor","properties":{"type":"plan"}}'`
  - `go run ./cmd/things new --body '{"title":"add JWT lib"}'`
  - `go run ./cmd/things link <child> <plan> --body '{"type":"child_of"}'`
  - `go run ./cmd/things show <child>` — `edges.outgoing.child_of` contains the plan; child has `seq:1000`.
  - `go run ./cmd/things tree <plan>` — plan with one child node.
