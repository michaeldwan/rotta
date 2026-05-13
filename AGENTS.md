# things — agent instructions

## What this is

A structured, queryable, syncable task system for agents and humans.
See `DESIGN.md` for the full design.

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
