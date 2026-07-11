# things — agent instructions

## What this is

A structured, queryable, syncable task system for agents and humans.
See `docs/VISION.md` for why `things` exists, `docs/WORKFLOW.md` for the model and the cycle, and `docs/ARCHITECTURE.md` for the full design. A `things` row is always work; behavior comes from status and edges, not from a type field. A comment is the other noun, but it is *not* a `things` row — it lives in the standalone `comments` table with one home (`thing_id`), captured via `things comment`. A plan is just work with children (its body inherits via `child_of`); the cosmetic `subtype` labels it — list plans with `things list --filter '{"subtype":["plan"]}'`.

## The DB is a scratchpad, not an archive

`things` holds *active* work. Source, docs (`docs/VISION.md`, `docs/WORKFLOW.md`, `docs/ARCHITECTURE.md`, `docs/`), and `git log` are the durable record. Terminal (`done`/`canceled`) records are purgeable — if a closed ticket holds rationale with no other home, promote it to a doc, then delete. A decision worth remembering lives in a doc, not as a canceled ticket you have to `--filter` for.

## Tooling

- **mise** manages tool versions and task runner. See `mise.toml`.
- Run `mise run <task>` for common operations (build, test, lint, fmt, check).
- Scripts for more complex operations go in `scripts/`.

## Running

Two commands, two purposes:

- **`things`** — the installed release binary (`~/bin/things`, built by `mise run binstall`). Use it for all real work: this project's actual backlog, in `$THINGS_DIR` (default `~/.config/things`), which syncs to a remote.
- **`things-dev`** (`bin/things-dev`) — worktree source (`go run`) against an isolated `storage/things-dev/` store, seeded from live on first use (sync config/state stripped) and reset with `mise run data:reset`. Use it for all branch testing: manual experiments, scratch records, repro steps, exercising a migration.

From-source builds (`bin/things-dev`, a bare `go run`, or a local `go build` output) refuse to resolve a store unless `THINGS_ISOLATED_DIR` is set — they ignore `THINGS_DIR`/`THINGS_DB`/`--db`/the default entirely, so they can't silently touch the live store. `things-dev` sets `THINGS_ISOLATED_DIR` for you; there's no manual convention to remember. Only the release binary (built with `-tags release`) resolves the live store via `THINGS_DIR`/`THINGS_DB`/`--db`/default.

Test records that do land in the live store are not free to undo: `things delete <id>` exists and is sync-safe (it tombstones the row via `deleted_at`), but the tombstone also syncs to the remote and there is no undelete — so cleaning up a mistaken write is itself a destructive, irreversible change to the shared backlog. Don't create the mess: use `things-dev`.

## Code style

- Go standard formatting (`gofmt`).
- `go vet` for linting.
- Tests alongside code in `_test.go` files.
- **Tests use `stretchr/testify`** — `require` for preconditions that must hold before the rest of the test makes sense (errors, nil checks, setup), `assert` for the actual claims being verified. Do not use bare `t.Fatal`/`t.Error` + `if err != nil` boilerplate; it's verbose and obscures intent. Existing tests that still use `t.Fatal` predate this rule — convert them opportunistically when you touch the file.

## Project structure

- `cmd/things/` — CLI entry point. Kong for arg parsing. Commands: `new`, `comment`, `show`, `list`, `update`, `delete`, `link`, `unlink`, `apply`, `tree`, `ready`, `facets`, `schema`, `prime`, `sync`, `backup`, `setup`, `version`. All output is JSON to stdout, errors as JSON to stderr. `prime` is the one exception: plain text on stdout, intended as agent system-prompt material. `backup` is documented in the `things prime operating` topic, not the default prime header. `tui` and `web` are human-only commands (read-only terminal UI and browser dashboard) and are intentionally absent from `prime`.
- `internal/tui/` — Read-only terminal UI (`things tui`). Bubble Tea root model with side-by-side tree + detail panels and 500ms watermark-based polling. Human-facing; agents should keep using the JSON CLI.
- `internal/web/` — Browser dashboard server (`things web`). Stdlib net/http + ServeMux, peer to internal/tui, consuming internal/db. Binds 127.0.0.1 on a fixed port (7717 by default, `THINGS_WEB_PORT` override, ephemeral fallback when the port is held), with a per-DB lockfile enforcing a single server per database. Serves a JSON API — reads (`/api/forest?scope=` for the scoped tree, `/api/things/{id}` for the composed `view.Detail` — the thing plus its comments, inherited context, and grouped edges, not the bare row — `/api/search?q=&scope=` for substring matches across title/body, goals' outcome/verification, and comments, `/api/things/{id}/scope` for the canonical-entry scope resolution, and `/api/version`) plus a status write (`POST /api/things/{id}/status`, compare-and-swap on the status value, 409 on a stale `from`) — and the SolidJS SPA (source at root `web/`, built by Vite into `web/dist` and embedded in place — `web/` is itself a Go package, `webassets`, exporting an `embed.FS`). Writes go through the same `internal/db` mutation path as the CLI. Freshness reuses the TUI's `db.DB.DataVersion` watermark. Human-facing; agents should keep using the JSON CLI.
- `internal/db/` — SQLite database layer. `sqlitex.Pool` for connection pooling; migrations are embedded SQL files in `internal/db/migrations/`, named `NNN_name.sql`, parsed by filename version, and applied explicitly on the first connection. Query helpers (`Exec`, `Query`, `QueryRow`, `WithTx`) accept `*sqlite.Conn`. CRUD functions (`CreateThing`, `GetThing`, etc.) are free functions taking a connection.
- `internal/id/` — id generation. 16-char lowercase Crockford base32 from crypto/rand, plus a deterministic `Remap` for migration.
- `tests/` — Integration tests using `testscript`. Scripts in `tests/testdata/*.txtar` exercise the real binary end-to-end.
- `prime/manifest.json` — single manifest for the bundled discovery skills. Each skill is a thin `SKILL.md` pointer to a `things prime <topic>` topic; the live procedure lives in the binary, not the file. `scripts/skillgen` reads the manifest and emits one per-harness skill tree per build (claude-code gets bare names like `execute/` under its `things:` plugin namespace; pi/opencode/codex get `things-`-prefixed dirs). The `execute` skill points at the `executing` prime topic, which branches on `--harness`. Do not hand-write per-harness `SKILL.md` files — edit the manifest and regenerate.

## Architecture notes

- DB connection is acquired once at the CLI boundary (`main.go`), passed down to all functions. Functions accept `*sqlite.Conn`, not the pool.
- Mutations (`new`, `comment`, `update`, `link`, `unlink`, `apply`) take a JSON payload via `--body` (sources: literal, `@file`, or `@-` for stdin; a heredoc pipes to `@-`). stdin is read only when named explicitly; a literal `--body` always wins and never inspects stdin. Separately, prose fields (`body`; comment `body`) accept `{ "@file": "path" }` as a field value to store that file's raw contents — a goal's `outcome`/`verification` are literal strings only, no `@file` sentinel support yet. Stdin and stdout are JSON Lines (JSONL) — one operation per line, positionally aligned. Per-line failures are streamed as `{"error":"...","input":{...}}` objects; process exits non-zero if any line errored. Positional args identify targets (IDs/prefixes) and serve as the singular fast path. A goal in `new`/`update`/`apply`'s payload merges by id like `properties` merges by key: `{id, outcome?/verification?/position?}` edits that goal in place, no id appends a fresh declared goal, `{id, remove:true}` tombstones it, omission never deletes. Stamping is a nested per-goal object, `{id, stamp:{verdict, note?}}`, folded into the same payload — there is no standalone stamp command.
- Filter input on `list` is a literal JSON string passed via `--filter`. No source polymorphism — filters are small inline payloads, not the multi-line bodies that motivated `--body`'s file/stdin support. `tree` and `ready` don't currently accept filters; their filter semantics are an open design question.
- List output is JSON Lines (one JSON object per line).
- Prefix resolution (`GetThingByPrefix`) supports shortest-unique-prefix matching with ambiguity detection.

## Working the backlog

`things prime` — and `things prime <topic>` (planning · working · executing ·
verifying · triage · operating · start-project) — is the canonical guide to using the tool: commands,
the model, `frontier`, the gates, `ready`. Its text is
hand-written, but tests couple it to the code so it can't silently drift —
`TestPrimeTopicsConsistent` pins the topic set and `TestPrimeHeaderCoversCLICommands`
asserts every Kong command is documented (or deliberately excluded). It's also
installed into other projects' harnesses, so it stays self-contained: never
point `prime` at this repo's docs, only at the tool's own output. If usage
guidance is missing or wrong, fix `prime` (and the coupling tests will tell you
what else to update).

## Changing the tool

- **When you change a command surface** (add, remove, rename, or change behavior), update `prime` output and grep the repo for stale references (AGENTS.md, docs/ARCHITECTURE.md, tests).
- **Integration tests** live in `tests/testdata/*.txtar` and exercise the real binary. New behavior gets a script; edge cases a ticket calls out get explicit coverage.

## Dogfooding

We build `things` and use it here, so every session is also an eval. When the tool causes friction, or you reach for something that isn't there, file it directly in `things` (`subtype=issue` for friction, `subtype=idea` for a want) — one call, and triage drains it. Fix the tool, don't codify a workaround.

Never use harness memory (Claude Code memory, agent rules files, per-session notes) to patch a `things` shortcoming — a process correction, a "remember to do X when the tool does Y," a behavior the prime or a skill should have enforced. Harness memory is siloed to one machine and one harness; a fix parked there silently fails on every other machine and every other agent, and it hides the defect from the one place that reaches everyone. If the tool or a skill behaved wrong, fix it in the tool/skill (e.g. `prime`, the bundled skills) or file it in `things`. Memory is only for genuine user facts, not tool behavior.

`docs/JOURNAL.md` is the frozen bootstrap log — the historical record of building `things` with `things`. Read it for the design story; don't append to it.
