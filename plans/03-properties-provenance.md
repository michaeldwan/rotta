# Plan 03: Properties + provenance

**Status:** ready
**Goal:** Wire up the `properties` table end-to-end. Auto-capture provenance on `things new`. Properties flow through every payload (`--body`) and filter (`--filter`).

## Dependencies

Plans 01 (DB scaffold) and 02 (CRUD CLI). Both landed.

## Context

The `properties` table already exists from plan 01 with PK `(thing_id, key)` — **single-valued per key**, value as TEXT. No property code is written yet. The CLI's `Thing` struct doesn't carry properties, and `new` doesn't capture any environmental signal.

Decisions locked in during plan revision (after plans 01/02 shipped):

- **Cardinality:** single-valued per key — match the schema, not DESIGN.md's multi-valued shape. Multi-value keys (`tags`) use a JSON array in the value cell. DESIGN.md's `(thing_id, key, value)` PK is deferred.
- **Value storage:** JSON literals stored as TEXT in `properties.value`. Strings, numbers, booleans, nulls, arrays, objects all round-trip.
- **List filtering:** exact match only. Range/prefix/array-contains deferred.
- **Function signatures:** match existing style (`*sqlite.Conn`, no `context.Context`).
- **Actor detection** for `created_by`: nudges into agent-mode vs human-mode territory; this plan captures signal but does not build the mode switch.

## Critical files

- `internal/db/migrations/001_initial_schema.sql` — schema is already correct; no migration.
- `internal/db/thing.go` — extend `Thing`, `CreateParams`, `UpdateParams`, `ListParams`; load/write properties from CRUD funcs.
- `internal/db/property.go` — **new.** Property CRUD.
- `internal/db/property_test.go` — **new.** Round-trip tests.
- `internal/provenance/provenance.go` — **new.** Environment detection.
- `internal/provenance/provenance_test.go` — **new.** Inject env, assert detected map.
- `cmd/things/new.go` — capture provenance, merge with user-supplied properties.
- `cmd/things/list.go` — extend `parseListJSON` to accept `properties` filter.
- `cmd/things/update.go` — `--body` help updated to mention properties (no code change beyond the doc).
- `tests/testdata/*.txtar` — integration tests for provenance and property round-trip.

## Work units

### 1. Property CRUD in the DB layer (`internal/db/property.go`)

```go
// SetProperty upserts a single property. value is a JSON-encoded literal stored as TEXT.
func SetProperty(conn *sqlite.Conn, thingID, key string, value json.RawMessage) error

// SetProperties upserts many in one tx. Used by CreateThing/UpdateThing.
func SetProperties(conn *sqlite.Conn, thingID string, props map[string]json.RawMessage) error

// GetProperties returns all properties for a thing as a JSON-value map.
func GetProperties(conn *sqlite.Conn, thingID string) (map[string]json.RawMessage, error)

// DeleteProperty removes one key. No-op if absent.
func DeleteProperty(conn *sqlite.Conn, thingID, key string) error
```

Storage: `value` column holds the raw JSON literal text. `SetProperty` validates that the bytes are valid JSON before writing (cheap defensive check at the boundary).

`SetProperties` uses `WithTx` from `internal/db/helpers.go` for atomicity. Reuse `Exec`, `Query`, `QueryRow` from the same file.

**TDD (property_test.go):** set/get/overwrite/delete; round-trip each JSON kind — string, number, bool, null, array, object; FK cascade (delete thing → properties gone, already covered by `helpers_test.go` but re-assert from the property API).

### 2. Properties on the Thing struct and core CRUD

Extend `internal/db/thing.go`:

```go
type Thing struct {
    // ... existing fields ...
    Properties map[string]json.RawMessage `json:"properties,omitempty"`
}

type CreateParams struct {
    Title      string                     `json:"title"`
    Body       string                     `json:"body"`
    Properties map[string]json.RawMessage `json:"properties,omitempty"`
}

type UpdateParams struct {
    Title      *string                    `json:"title"`
    Body       *string                    `json:"body"`
    Status     *string                    `json:"status"`
    Properties map[string]json.RawMessage `json:"properties,omitempty"` // merged in, not replaced
}

type ListParams struct {
    Status     []string                   `json:"status"`
    Properties map[string]json.RawMessage `json:"properties,omitempty"` // exact-match filter
}
```

Behavior:
- `CreateThing`: after the row INSERT, call `SetProperties` inside a `WithTx` block so creation is atomic.
- `GetThing` / `GetThingByPrefix` / `ListThings`: load properties (one query per thing in the loop is fine for MVP — premature optimization to batch).
- `UpdateThing`: if `Properties` non-nil, **merge** semantics — upsert keys; a value of JSON `null` deletes the key. Document this on `UpdateParams.Properties`.
- `ListThings` property filter: one EXISTS subquery per filter key for exact match. Combined with the existing status filter.

**TDD:** extend `thing_test.go` to cover properties on create, update merge semantics, null-deletes-key, list filtering by one or more property keys.

### 3. Provenance capture (`internal/provenance/`)

Standalone package so it can be unit-tested without DB or CLI. Single entry point:

```go
type Env struct {
    Getenv func(string) string                  // nil → os.Getenv
    Getwd  func() (string, error)               // nil → os.Getwd
    RunGit func(args ...string) (string, error) // nil → real `git` exec
}

// Detect returns the auto-captured provenance properties for `things new`.
// Missing signals are simply absent from the map (no zero-value noise).
func Detect(env Env) map[string]json.RawMessage
```

Captured keys:
- `cwd` — from `Getwd`.
- `git_remote` — `git remote get-url origin`. Absent if not a git repo or no `origin`.
- `git_dir` — `git rev-parse --git-dir`.
- `worktree` — `git rev-parse --show-toplevel`. (DESIGN.md uses "worktree" terminology.)
- `created_by` — actor identity, see below.
- `agent` — if an AI agent is detected, the agent identifier. Otherwise absent.

**Actor resolution for `created_by`** (first non-empty wins):
1. `$THINGS_ACTOR` — explicit override.
2. `$AI_AGENT` — Claude Code sets this (e.g. `claude-code_2-1-140_agent`); other agents likely too.
3. `$USER` — humans fall through here.
4. `"unknown"`.

**Agent detection** (sets the `agent` property, separate from actor):
- `$CLAUDECODE=1` → use `$AI_AGENT` if available, else `"claude-code"`.
- `$AI_AGENT` non-empty (without `CLAUDECODE`) → use its value verbatim.

Rationale: `created_by` answers "who did this" with a stable string; `agent` answers "was an AI involved, and which one" separately. Both are just regular properties — config can later promote them to typed/displayed fields. The broader "agent-first vs human-first operating mode" concept is deferred; this plan just captures enough signal that a later mode-switcher has something to read.

Shell out to `git`, not a Go library — matches the project's "simple CLI tool" disposition.

**TDD:** inject `Env` with stub `Getenv`/`Getwd`/`RunGit`. Cases: in-repo (all git keys present); not in a repo (git keys absent, no error); actor priority order; agent detection on/off; `THINGS_ACTOR` overrides everything.

### 4. Wire provenance into `cmd/things/new.go`

```go
func (c *NewCmd) Run(conn *sqlite.Conn) error {
    var params db.CreateParams
    if err := json.Unmarshal([]byte(c.JSON), &params); err != nil { /* ... */ }

    auto := provenance.Detect(provenance.Env{})
    if params.Properties == nil {
        params.Properties = map[string]json.RawMessage{}
    }
    for k, v := range auto {
        if _, set := params.Properties[k]; !set {
            params.Properties[k] = v
        }
    }

    thing, err := db.CreateThing(conn, params)
    // ...
}
```

User-supplied properties always win over auto-detected ones.

### 5. Wire properties into `show`, `list`, `update`

- `show.go`: no code change — the `Thing` struct now includes properties; JSON encoding picks them up via `json:"properties,omitempty"`.
- `update.go`: no code change beyond `--body` help text mentioning the `properties` field. The extra `UpdateParams` field flows through automatically.
- `list.go`: extend `parseListJSON` to parse a `properties` object into `ListParams.Properties`. Keep status parsing intact.

### 6. The `type` property

No special schema support — `type` is just a property. But it starts being meaningful here:
- `type: task` (default if not specified; the CLI does **not** auto-set it — leaving it absent means "task" by convention).
- `type: plan` (will get special behavior in plan 05).

Validation of known values is a future concern (config-driven vocabulary).

### 7. Integration tests (`tests/testdata/`)

New `.txtar` scripts:
- `properties_round_trip.txtar` — create with explicit properties, `show` confirms them, `update` merges, `update` with `null` deletes a key.
- `provenance.txtar` — set `THINGS_ACTOR` via `env`, run `things new` inside the test's git repo (testscript can set one up), assert `git_remote`, `worktree`, `cwd`, `created_by` appear. Then re-run with `created_by` in the payload, assert override wins.
- `list_filter_properties.txtar` — create two things with different `type` values, list with property filter, assert only the match comes back.

Testscript can set env vars per-script (`env THINGS_ACTOR=test-actor`), giving deterministic actor values.

## What does NOT get built

- Config-driven property definitions (known keys, validation, display vocabulary).
- Path normalization with `$VAR` expansion (e.g. `/Users/md/...` → `$HOME/...`).
- Smart list defaults driven by properties (e.g. "list defaults to cwd's git repo").
- Multi-valued property keys (DESIGN.md vs schema mismatch; revisit when a real need lands).
- Range, prefix, or array-contains property filtering.
- The agent-mode vs human-mode operating-mode switch.

## Verification

- `mise run test` passes (unit + integration).
- `mise run check` (vet + fmt) clean.
- Manual: in this repo, `go run ./cmd/things new --body '{"title":"plan 03 review"}'` then `things show <prefix>` — confirm `git_remote`, `worktree`, `cwd`, `created_by` (and `agent` if running under Claude Code) appear in output.
- `things new --body '{"title":"x","properties":{"created_by":"manual-override"}}'` — confirm `created_by` is `manual-override`, not `$USER`.
- `things list --filter '{"properties":{"type":"plan"}}'` returns only matching rows.
