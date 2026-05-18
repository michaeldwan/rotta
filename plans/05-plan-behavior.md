# Plan 05: Plan behavior + context inheritance

**Status:** ready
**Goal:** The core differentiator. `things show` on a child surfaces inherited context from `type:plan` ancestors and a sibling list. `things next` returns the next actionable thing. `things prime` outputs a stable session-context blob agents can load once.

## Dependencies

Plans 01 (DB scaffold), 02 (CRUD CLI), 03 (properties + provenance), 04 (edges + tree). All landed.

## Design context

This is the feature that dissolves plan-rot. An agent picking up a child task sees the parent plan's body automatically — no re-stating, no stale handoff docs. The plan body is a living artifact; its children are real work units; context flows down `child_of` edges.

DESIGN.md §"Plans are first-class via behavior, not schema" and the motivating "plan-rot" loop are the canonical references.

## Decisions locked in during revision

- **Show output shape: a wrapper struct, not new `Thing` fields.** `cmd/things/show.go` builds a response containing the bare `Thing` plus `inherited_context` and `siblings`. The `Thing` struct stays narrow — these fields are show-specific and would muddy list/tree output (and would force `omitempty` gymnastics).
- **`inherited_context` is an ordered list of `{id, title, body}` entries.** Walk up `child_of` edges from the target; for each ancestor where `type == "plan"`, append its trimmed `Thing`. Order is nearest-ancestor-first (closest plan first; the original task can then read top-down for high-to-low specificity by reversing, but ordering is *bottom-up to make near-context win in skim reads*). One entry per plan ancestor; multiple plans stack.
- **`siblings` are other children of the same direct `child_of` parent**, ordered by `seq` then `created_at` (same as `GetChildren`). Each entry is `{id, title, status}`. The target itself is excluded. If the thing has no `child_of` parent, `siblings` is empty/omitted.
- **Multi-parent**: a thing can have multiple `child_of` edges. Iterate all parents; for siblings, union across all parents (dedup by ID). For inheritance, walk each chain; dedup plans by ID, preserving first-seen order.
- **`next` ordering:** `seq` ascending then `created_at` ascending, restricted to `status = "open"` things with no unfinished blockers. Topological satisfaction is implicit: a thing with an unfinished `blocks` predecessor isn't "actionable." Priority is *not* implemented in plan 05 — no `priority` property handling exists yet; defer until usage demands.
- **`next --scope <id>`** restricts to descendants of `<id>` via `child_of` (any depth). Without `--scope`, considers all open things globally — narrow filters land later with smart-context defaults (deferred to plan 06).
- **`next` output is the same shape as `show`** — bare thing plus `inherited_context` and `siblings`. One command bootstraps an entire agent session: "what's next, with all the context I need."
- **Empty `next` result** prints nothing and exits 0. Not an error. Agents check stdout.
- **`prime` is minimal in v1**: usage summary (commands + JSON input convention) and provenance hints (cwd / git_remote / worktree as detected by `provenance.Detect`). No active-plan listing, no project-config-driven additions — those land with smart-context defaults / config (deferred to plan 06+).
- **Output format for `prime`**: plain text on stdout, *not* JSON. It's session-prompt material for an agent's system prompt, not data to parse. This is the one command that breaks the "JSON everywhere" rule, deliberately.

## Critical files

- `internal/db/inherit.go` — **new.** `WalkPlanAncestors(conn, thingID) ([]Thing, error)` and `GetSiblings(conn, thingID) ([]Thing, error)`.
- `internal/db/inherit_test.go` — **new.** Inheritance walk, sibling enumeration, multi-parent dedup, `relates_to` non-inheritance.
- `internal/db/next.go` — **new.** `NextActionable(conn, scopeID string) (*Thing, error)`. Empty scope = global.
- `internal/db/next_test.go` — **new.** Ordering, blocker satisfaction, scope filter.
- `cmd/things/show.go` — wrap response in a show struct with `thing`, `inherited_context`, `siblings`. Currently emits the bare `Thing`.
- `cmd/things/next.go` — **new.** `things next [--scope <id>]`.
- `cmd/things/prime.go` — **new.** `things prime`.
- `cmd/things/main.go` — register `next` and `prime`.
- `tests/testdata/show_inheritance.txtar` — **new.** Plan → task → subtask; show subtask, verify inherited context and siblings.
- `tests/testdata/next.txtar` — **new.** Mixed open/done/blocked children; verify ordering and blocker satisfaction.
- `tests/testdata/prime.txtar` — **new.** Sanity-check that prime runs and includes the command list.
- `AGENTS.md` — append `next` and `prime` to the command list. Recommend `things prime` for agent onboarding.

## Work units

### 1. Inheritance walk (`internal/db/inherit.go`)

```go
// WalkPlanAncestors returns all ancestors reachable via child_of edges whose
// `type` property is "plan". Order: nearest plan first; dedup by ID
// preserving first-seen order across multi-parent diamonds.
func WalkPlanAncestors(conn *sqlite.Conn, thingID string) ([]Thing, error)

// GetSiblings returns other things sharing any child_of parent with thingID.
// Excludes thingID itself. Order: seq asc, created_at asc; dedup across
// multiple shared parents.
func GetSiblings(conn *sqlite.Conn, thingID string) ([]Thing, error)
```

Implementation:

- **Ancestors**: recursive CTE seeded with the direct `child_of` targets of `thingID`, expanding through more `child_of` edges. Join to `properties` on `key='type' AND value='"plan"'` to filter; SELECT the full thing row only for plan ancestors. Preserve insertion order via a `depth` column in the CTE, then `ORDER BY depth, created_at`. Dedup in Go by ID.
- **Siblings**: `SELECT t.* FROM things t JOIN edges e ON e.source_id = t.id WHERE e.type='child_of' AND e.target_id IN (SELECT target_id FROM edges WHERE source_id = ? AND type='child_of') AND t.id != ? ORDER BY ...`. Order by `seq` property then `created_at`, same expression as `GetChildren`. Use `DISTINCT` on `t.id` for the dedup; for ordering with DISTINCT, wrap in a subquery or use `GROUP BY t.id, MIN(seq), MIN(created_at)`.

`relates_to` edges are not traversed — only `child_of`. Test that explicitly: a `relates_to` to a plan does *not* contribute inherited context.

**TDD:** plan → task → subtask: WalkPlanAncestors(subtask) returns [plan]; plan → task: WalkPlanAncestors(task) returns [plan]; task with no plan parent: returns empty; two parents (plan A, plan B) → returns both; diamond (plan → mid → leaf; plan → leaf): WalkPlanAncestors(leaf) returns [plan] once; `relates_to`-linked plan does *not* appear. GetSiblings: returns peers ordered by seq; excludes self; dedups across shared parents.

### 2. `things show` with inheritance (`cmd/things/show.go`)

Current show.go emits the bare `Thing`. Wrap it:

```go
type showResponse struct {
    *db.Thing
    InheritedContext []inheritedEntry `json:"inherited_context,omitempty"`
    Siblings         []siblingEntry   `json:"siblings,omitempty"`
}

type inheritedEntry struct {
    ID    string `json:"id"`
    Title string `json:"title"`
    Body  string `json:"body"`
}

type siblingEntry struct {
    ID     string `json:"id"`
    Title  string `json:"title"`
    Status string `json:"status"`
}
```

Embedding `*db.Thing` keeps existing fields and JSON keys identical — no breakage to existing tests/scripts. `omitempty` drops `inherited_context` and `siblings` when both are empty.

Build the response by calling `WalkPlanAncestors` and `GetSiblings` after `GetThingByPrefix`. Trim ancestors to `{id, title, body}` and siblings to `{id, title, status}`.

**TDD:** integration only — existing `show_update.txtar` already exercises the bare path; add `show_inheritance.txtar` for the new fields.

### 3. `things next [--scope <id>]` (`internal/db/next.go`, `cmd/things/next.go`)

```go
// NextActionable returns the next actionable thing.
// "Actionable" = status="open" and no incoming `blocks` edges from things
// whose status is not "done" or "canceled".
// If scopeID is non-empty, restrict to descendants of scopeID via child_of
// (any depth). scopeID itself is excluded.
// Returns nil, nil if nothing is actionable.
func NextActionable(conn *sqlite.Conn, scopeID string) (*Thing, error)
```

SQL sketch (no scope):

```sql
WITH unfinished_blockers AS (
  SELECT e.target_id FROM edges e
  JOIN things bt ON bt.id = e.source_id
  WHERE e.type = 'blocks' AND bt.status NOT IN ('done', 'canceled')
)
SELECT t.id, ... FROM things t
LEFT JOIN properties p ON p.thing_id = t.id AND p.key = 'seq'
WHERE t.status = 'open' AND t.id NOT IN (SELECT target_id FROM unfinished_blockers)
ORDER BY
  CASE WHEN p.value IS NULL THEN 1 ELSE 0 END,
  CAST(p.value AS INTEGER),
  t.created_at
LIMIT 1
```

With scope: prepend a recursive CTE `descendants(id)` rooted at `scopeID` over `child_of` edges, then add `AND t.id IN (SELECT id FROM descendants)` to the WHERE clause.

CLI (`cmd/things/next.go`):

```go
type NextCmd struct {
    Scope string `help:"Restrict to descendants of this thing (ID or prefix)."`
}
```

If `--scope` is set, resolve via `GetThingByPrefix` first. Output is the same shape as `show` (wrap with inherited context + siblings); empty result → print nothing, exit 0.

**TDD (unit + integration):**
- Plan with three open children, seq 1000/2000/3000 → returns first.
- Same, but seq-1000 child has unfinished `blocks` from a sibling → returns seq-2000.
- Mark seq-1000's blocker `done` → seq-1000 returns.
- Active and done things are skipped.
- `--scope` excludes things outside the subtree.
- No actionable thing → nil, no error.

### 4. `things prime` (`cmd/things/prime.go`)

```go
type PrimeCmd struct{}

func (c *PrimeCmd) Run(conn *sqlite.Conn) error {
    // plain text to stdout
}
```

Content (text template, hand-curated):

```
things — a structured task system for agents and humans.

Commands:
  things new --body '{"title": "...", "body": "...", "properties": {...}}'
  things show <id>
  things list [--filter '{"status": ["open"], "properties": {...}}']
  things update <id> --body '{"title": "...", "status": "done", ...}'
  things link <source> <target> --body '{"type": "child_of"}'
  things unlink <source> <target> --body '{"type": "child_of"}'
  things tree <id>
  things next [--scope <id>]

Conventions:
  - Mutations take JSON via --body (literal/`@file`/`-`/piped) or heredoc. Positional args are IDs (full or shortest unique prefix).
  - List output is NDJSON.
  - Edge types: child_of, blocks, duplicate_of, supersedes, relates_to.
  - Statuses: open, active, done, canceled.
  - Property `type: "plan"` marks a thing as a plan. Children inherit a plan's body as context via show/next.

Current context:
  cwd:        <cwd>
  git_remote: <remote or "-">
  worktree:   <worktree or "-">
```

Use `provenance.Detect` (or `Detect` + `Actor`) to fill in the context block. If a field is empty, render `-`.

This is deliberately static-ish: the only dynamic part is the provenance block, which is stable for the session. No live data → cannot go stale.

**TDD:** `prime.txtar` runs `things prime`, greps for "Commands:" and `things new`. Don't assert provenance values (CI noise).

### 5. Register commands, update docs

- Add `Next NextCmd` and `Prime PrimeCmd` to the `CLI` struct in `cmd/things/main.go`.
- Append `next` and `prime` to the command list in `AGENTS.md` and `CLAUDE.md`'s "Project structure" → cmd/things bullet.

## What does NOT get built

- Config-driven project conventions / project-config additions to `prime` (deferred, plan 06+).
- `next --parallel` (deferred; design supports it).
- Smart-context-derived default scope for `next` (deferred; needs config).
- Priority in ordering (deferred; no `priority` property handling yet).
- Topological ordering by `blocks` *beyond* simple blocker satisfaction — within the unblocked set we use seq+created_at, not full topo. Sufficient because `seq` is the human/agent-intent signal; `blocks` is the hard constraint.
- Active-plan summary in `prime` — needs smart-context defaults to be meaningful.

## Open questions

None requiring user input pre-build. Items deferred to plan 06+:

- Exact format for project-config-driven `prime` additions.
- Whether `next` accepts arbitrary filters (status, properties) via `--filter`. For now, `--scope` is the only filter.

## Verification

- `mise run test` passes (unit + integration).
- `mise run check` clean.
- `mise run fmt` clean.
- Self-hosting smoke:
  - `go run ./cmd/things new --body '{"title":"plan: 05 plan-behavior","body":"the plan body","properties":{"type":"plan"}}'`
  - `go run ./cmd/things new --body '{"title":"implement inheritance walk"}'`
  - `go run ./cmd/things link <task> <plan> --body '{"type":"child_of"}'`
  - `go run ./cmd/things show <task>` — output includes `inherited_context` with the plan body.
  - `go run ./cmd/things next --scope <plan>` — returns the task with inherited context attached.
  - `go run ./cmd/things prime` — prints usage and provenance.
