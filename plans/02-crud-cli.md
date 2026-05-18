# Plan 02: CRUD CLI (agent-first)

**Status:** pending
**Goal:** `things new`, `things list`, `things show`, `things update`. JSON in, JSON out. Enough to self-host task tracking for this repo.

## Dependencies

Plan 01 (DB foundation). A ULID library (`oklog/ulid` or similar).

## Design decisions

- **Agent-only CLI.** All output is JSON to stdout. Errors are JSON to stderr. No human formatting, no colors, no TTY detection. Human mode is a future layer.
- **Structured JSON for all input.** Every command that accepts a payload reads JSON from `--body` (literal, `@file`, `-`, or piped stdin) or heredoc on mutations, and from `--json` on read-side filters (pending the Phase 2 migration to `--filter`). The JSON payload is the API surface.
- **ID as positional arg, not in JSON payload.** The ID identifies the target (routing). The JSON describes the mutation (payload). Same as REST: resource in path, body in body.
- **Properties and edges accepted in JSON schema but deferred.** The shape includes them so the contract is stable, but they're not persisted until later plans.

## Work units

### 1. ULID generation

A small `internal/id` package. Generate ULIDs, lowercase string representation. Test: IDs are valid, monotonically increasing, lowercase, case-insensitive parsing.

### 2. Thing CRUD in the DB layer

Functions on the `DB` type from plan 01:

- `CreateThing(ctx, CreateParams) (Thing, error)` — insert with generated ULID and timestamps
- `GetThing(ctx, id) (Thing, error)` — exact ID lookup
- `GetThingByPrefix(ctx, prefix) (Thing, error)` — shortest unique prefix match, error on ambiguity, error on not found
- `ListThings(ctx, ListParams) ([]Thing, error)` — filter by status (single value or list of values)
- `UpdateThing(ctx, id, UpdateParams) (Thing, error)` — partial update, only non-nil fields written, returns the full thing after update

`Thing` struct: ID, Title, Body, Status, CreatedAt, UpdatedAt. JSON tags on all fields.

TDD each function against an in-memory DB. Test prefix matching: unique prefix resolves, ambiguous prefix errors with the conflicting IDs, no-match errors. Test partial updates: update title only leaves body unchanged, update status only leaves title unchanged.

### 3. CLI commands

Wire into the existing kong skeleton. Four commands, each its own file under `cmd/things/`:

**`things new --body '{"title": "...", "body": "..."}'`**
- Required: `title`
- Optional: `body` (defaults to empty string)
- Returns: the created thing as JSON
- Errors: missing title, invalid JSON

**`things show <id>`**
- Positional arg: ID or prefix
- Returns: single thing as JSON
- Errors: not found, ambiguous prefix

**`things list [--json '{"status": "open"}']`**
- Optional JSON filter. No filter = open things only.
- `status` accepts a string or array of strings
- Returns: NDJSON (one JSON object per line)
- Empty result: no output (not an empty array)

**`things update <id> --body '{"title": "...", "status": "..."}'`**
- Positional arg: ID or prefix
- JSON payload: any combination of `title`, `body`, `status`
- Returns: the updated thing as JSON
- Errors: not found, ambiguous prefix, invalid status value, empty update

All commands: JSON output to stdout, errors as `{"error": "message"}` to stderr with non-zero exit code.

Test the commands by testing the underlying DB functions — the command layer should be a thin dispatcher that parses args, calls the DB, marshals the result.

### 4. Self-hosting checkpoint

At this point, start tracking remaining work in things itself. Update AGENTS.md to tell agents how to use `things` for task tracking.

## What does NOT get built

- Human output formatting (later)
- Properties read/write (plan 03)
- Edges read/write (plan 04)
- `--dry-run`, schema introspection (later)
- `done`, `edit`, or other convenience commands (human layer)
- Context-derived defaults for list (later — no smart filtering yet)

## Open questions for implementer

- NDJSON vs JSON array for `list` — recommendation is NDJSON for streaming. If there's a strong reason to prefer an array, document why.
- Error JSON shape — `{"error": "message"}` is minimal. Could include `{"error": "ambiguous_prefix", "message": "...", "candidates": ["01jx4a", "01jx4b"]}` for structured errors. Implementer's call on how rich to make it.
- Whether `list` with no `--json` flag defaults to `{"status": "open"}` or shows everything. Recommendation: default to open only, `--all` flag (or `--json '{"status": ["open", "active", "done", "canceled"]}'`) for everything.

## Verification

`mise run test` passes. Can run `things new`, `things list`, `things show`, `things update` end-to-end against a real DB file.
