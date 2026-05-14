# things — agent instructions

## What this is

A structured, queryable, syncable task system for agents and humans.
See `DESIGN.md` for the full design. Implementation plans are in `plans/`.

## Tooling

- **mise** manages tool versions and task runner. See `mise.toml`.
- Run `mise run <task>` for common operations (build, test, lint, fmt, check).
- Scripts for more complex operations go in `scripts/`.

## Running

Prefer `go run ./cmd/things` over building a binary. Avoids `bin/` artifact pollution.

## Code style

- Go standard formatting (`gofmt`).
- `go vet` for linting.
- Tests alongside code in `_test.go` files.

## Project structure

- `cmd/things/` — CLI entry point. Kong for arg parsing. Commands: `new`, `show`, `list`, `update`, `link`, `unlink`, `tree`, `next`, `prime`, `version`. All output is JSON to stdout, errors as JSON to stderr. `prime` is the one exception: plain text on stdout, intended as agent system-prompt material.
- `internal/db/` — SQLite database layer. `sqlitemigration.Pool` for connection pooling and migrations. Query helpers (`Exec`, `Query`, `QueryRow`, `WithTx`) accept `*sqlite.Conn`. CRUD functions (`CreateThing`, `GetThing`, etc.) are free functions taking a connection. Migrations are embedded SQL files in `internal/db/migrations/`.
- `internal/id/` — ULID generation. Lowercase, monotonic.
- `tests/` — Integration tests using `testscript`. Scripts in `tests/testdata/*.txtar` exercise the real binary end-to-end.

## Architecture notes

- DB connection is acquired once at the CLI boundary (`main.go`), passed down to all functions. Functions accept `*sqlite.Conn`, not the pool.
- `--json` flag is the input surface for all mutations. Positional args identify targets (IDs/prefixes).
- List output is NDJSON (one JSON object per line).
- Prefix resolution (`GetThingByPrefix`) supports shortest-unique-prefix matching with ambiguity detection.
