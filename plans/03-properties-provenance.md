# Plan 03: Properties + provenance

**Status:** pending
**Goal:** Wire up the properties table. Auto-capture provenance on create. Properties flow through the JSON API.

## Dependencies

Plan 02 (CRUD CLI).

## Work units

### 1. Property CRUD in the DB layer

Functions on `DB`:
- `SetProperty(ctx, thingID, key, value) error` — upsert (JSON value)
- `GetProperties(ctx, thingID) (map[string]json.RawMessage, error)` — all properties for a thing
- `DeleteProperty(ctx, thingID, key) error`

TDD: set a property, read it back, overwrite it, delete it. Test JSON values: strings, numbers, arrays, objects all round-trip correctly.

### 2. Properties in the JSON API

`things new` and `things update` accept properties in the JSON payload:
```json
{"title": "...", "properties": {"type": "task", "priority": "high", "tags": ["backend", "auth"]}}
```

`things show` and `things list` include properties in output:
```json
{"id": "...", "title": "...", "status": "open", "properties": {"type": "task", ...}}
```

`things list` filtering extends to property values — exact shape TBD during implementation, but something like:
```json
{"status": "open", "properties": {"type": "plan"}}
```

### 3. Automatic provenance capture

On `things new`, auto-detect and write properties from the environment:
- `git_remote` — from `git remote get-url origin` (if in a git repo)
- `git_dir` — the `.git` directory path
- `worktree` — if in a git worktree, the worktree root
- `cwd` — working directory at creation time
- `created_by` — agent identifier or username

These are regular properties — nothing special in the schema. They're just written automatically. The user/agent can override any of them via the JSON payload.

TDD: mock or inject the environment detection. Test that provenance properties appear in the created thing. Test that explicit values in the payload override auto-detected ones.

### 4. The `type` property

No special schema support — `type` is just a property. But it starts being meaningful here:
- `type: task` (default if not specified)
- `type: plan` (will have special behavior in plan 05)

Validation of known values is a future concern (config-driven vocabulary). For now, any string is accepted.

## What does NOT get built

- Config-driven property definitions (known keys, validation, display)
- Path normalization with `$VAR` expansion
- Property-based smart filtering for `list` defaults

## Open questions for implementer

- Provenance detection: shell out to `git` or use a Go git library? Shelling out is simpler and sufficient for a CLI tool.
- How deep does property filtering go in this plan? Exact match is the minimum. Range queries, prefix matching, array containment can come later.

## Verification

`mise run test` passes. Create a thing inside this repo, `things show` it, confirm provenance properties are populated.
