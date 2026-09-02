# things — agent instructions

## What this is

How to work in the `things` codebase — the build, the dev conventions, and how the
system is designed now. How to *use* `things` (the model, the commands, the cycle)
is not here: `things prime` loads it live into every session, including this one.
For the product itself, see `README.md` for the problem and the thesis,
`docs/WORKFLOW.md` for the model and the cycle, and `docs/ARCHITECTURE.md` for the
full design.

## Tooling

- **mise** manages tool versions and task runner. See `mise.toml`.
- Run `mise run <task>` for common operations (build, test, lint, fmt, check).
- Scripts for more complex operations go in `scripts/`.

## Running

Two commands, two purposes:

- **`things`** — the installed release binary (`~/bin/things`, built by `mise run binstall`). Use it for all real work: this project's actual backlog, in `$THINGS_DIR` (default `~/.config/things`).
- **`things-dev`** (`bin/things-dev`) — worktree source (`go run`) against an isolated `storage/things-dev/` store, seeded from live on first use and reset with `mise run data:reset`. Use it for all branch testing: manual experiments, scratch records, repro steps, exercising a migration.

From-source builds (`bin/things-dev`, a bare `go run`, or a local `go build` output) refuse to resolve a store unless `THINGS_ISOLATED_DIR` is set — they ignore `THINGS_DIR`/`THINGS_DB`/`--db`/the default entirely, so they can't silently touch the live store. `things-dev` sets `THINGS_ISOLATED_DIR` for you; there's no manual convention to remember. Only the release binary (built with `-tags release`) resolves the live store via `THINGS_DIR`/`THINGS_DB`/`--db`/default.

Test records that do land in the live store are not free to undo: `things delete <id>` soft-deletes the row via `deleted_at`, and there is no undelete. Cleaning up a mistaken write is destructive and irreversible. Don't create the mess: use `things-dev`.

**Editing `web/src`? Use `mise run web-dev`, not a rebuild.** It runs both halves of a dashboard session as one foreground command: a vite dev server for `web/src` in front of a `things web` API server on the dev store, so an edit reaches the open browser with no `mise run web-build`, no Go rebuild, no restart. `mise run web-build` plus `bin/things-dev web` is only for checking the embedded build that ships.

**Judging a layout or a density change? `mise run web-dev` is not enough — use `mise run web-live`.** Same HMR loop on the same `web/src`, but the `/api` proxy points at a `things web` server on the *live* store, so the rows are the ones a year of real use produced rather than the ones the seeder made: the plans that are actually deep, the titles that are actually too long, the counts that are actually large. A layout that looks right on the dev store and wrong on yours has been verified against nothing. It runs on port 5174, so it and `web-dev` (5173) can be up at once and the address bar says which store you are reading.

Two things it deliberately does not do. It never builds the API from this worktree — the server is always the installed `~/bin/things`, because `things` migrates a store on connect and a branch binary on the live store silently upgrades your real database to unreviewed migrations (the hazard `mise run binstall` refuses off main for). So `web-live` shows this branch's frontend over main's API, and warns when the branch changes `cmd/` or `internal/`. And it never stops a live-store server it did not start: a running one is very likely the dashboard you work from. It decides that by whether the lockfile's pid is the pid it launched — an earlier version decided it by inspecting the process, got it wrong once, and killed the running dashboard.

Writes from `web-live` are real. The status control posts to the live database through the same mutation path the CLI uses, and there is no undo. Both loops mark themselves for that reason: a vite page shows a pill beside the `things` wordmark saying which UI you are on and which data is behind it — red `REAL DATA` on the live store, blue `dev data` on the dev one, with the database path in its tooltip. The pill renders only in a dev build, so a page without one is the built UI.

It reads `/api/meta`'s `store` block, which main serves.

Do not judge a frontend change from a server you restarted by hand. `things web` binds one server per database, so a second launch hands off to the running one: it opens a tab, says so, and exits non-zero. It used to exit 0, which cost two sessions a debugging round each — the restart no-opped, the old binary kept serving the previous build, and what got measured was code that had already been fixed (recorded on `bssyjqpdxe8jh3rb`). `pkill -f things-dev` cannot help either: `bin/things-dev` execs `go run`, so the process holding the port is the binary it compiled, whose command line is that binary's path and never contains `things-dev`. `mise run web-dev` stops it by the pid in the dev store's lockfile instead.

The two stores split by job when you work this repo's own backlog. An implementer reads its unit spec from the live store (`things show <id>`) — the backlog lives there, and that is the only place the spec is current. `things-dev` is for building and exercising the code you change, nothing else. Verification follows the same split: a goal's verification runs against the dev store, never live — exercise the branch's behavior with `things-dev`. Two verifiers once checked different stores and had to redo the verification to reconcile their verdicts; the rule is spec from live, behavior verified against the dev store.

## Code style

- Go standard formatting (`gofmt`).
- `go vet` for linting.
- Tests alongside code in `_test.go` files.
- **Tests use `stretchr/testify`** — `require` for preconditions that must hold before the rest of the test makes sense (errors, nil checks, setup), `assert` for the actual claims being verified. Do not use bare `t.Fatal`/`t.Error` + `if err != nil` boilerplate; it's verbose and obscures intent. Existing tests that still use `t.Fatal` predate this rule — convert them opportunistically when you touch the file.
- **Core behavior belongs in Go tests, not txtar.** A `_test.go` file in `internal/db` (or wherever the logic lives) is where a DB trigger, a staleness rule, a gate — any core behavior — gets proven, directly against the function or query that implements it. A `tests/testdata/*.txtar` script is for CLI-surface integration: does the binary wire the behavior through end to end. Reaching for a txtar script to cover a core-logic edge case (a trigger predicate, a migration backfill path, a staleness transition) means it's only provable by threading a verbose CLI script down through several layers to something a two-line Go test would pin directly — and a script built to assert CLI plumbing usually doesn't even assert the specific mechanism, so a regression in the core logic can still slip through if the surface-level output happens to look right for the wrong reason. Add the txtar case too if the CLI wiring itself is new, but the core assertion goes in the Go test.

## Project structure

- `cmd/things/` — CLI entry point (Kong for arg parsing). All commands emit JSON to stdout, errors as JSON to stderr. `prime` is the one exception: plain text on stdout, intended as agent system-prompt material (`backup` and `scope`, including `scope list`, `scope rename`, and `scope delete`, are documented in the `things prime operating` topic, not the default header). `tui` and `web` are human-only commands (read-only terminal UI and browser dashboard) and are intentionally absent from `prime`.
- `internal/tui/` — Read-only terminal UI (`things tui`). Bubble Tea root model with side-by-side tree + detail panels and 500ms watermark-based polling. Human-facing; agents should keep using the JSON CLI.
- `internal/web/` — Browser dashboard server (`things web`). Stdlib net/http + ServeMux, peer to internal/tui, consuming internal/db. Binds 127.0.0.1 on a fixed port (7717 by default, `THINGS_WEB_PORT` override, ephemeral fallback when the port is held), with a per-DB lockfile enforcing a single server per database — a second launch opens a tab on the running server and exits non-zero, so a scripted restart can't read a handoff as a fresh start. Serves a JSON API — reads (`/api/forest?scope=` for the scoped tree, `/api/things/{id}` for the composed `view.Detail` — the thing plus its comments, inherited context, and grouped edges, not the bare row — `/api/search?q=&scope=` for selected-forest title-word/ID-prefix matches or all-status recent activity, bounded to 50 in `{items, has_more}`, `/api/things/{id}/scope` for the canonical-entry scope resolution, and `/api/version`) plus a status write (`POST /api/things/{id}/status`, compare-and-swap on the status value, 409 on a stale `from`) — and the SolidJS SPA (source at root `web/`, built by Vite into `web/dist` and embedded in place — `web/` is itself a Go package, `webassets`, exporting an `embed.FS`). Writes go through the same `internal/db` mutation path as the CLI. Freshness reuses the TUI's `db.DB.DataVersion` watermark. Human-facing; agents should keep using the JSON CLI.
- `internal/db/` — SQLite database layer. `sqlitex.Pool` for connection pooling; migrations are embedded SQL files in `internal/db/migrations/`, named `NNN_name.sql`, parsed by filename version, and applied explicitly on a dedicated connection opened before the pool. The views that derive goal state and the frontier (`goals_current`, `ancestor_blockers`, `unapproved_ancestors`, `things_frontier`, `frontier_reasons`) are not migrated schema — they're temp views defined as embedded SQL files in `internal/db/views/` and created on every pooled connection, so changing a derivation is an edit, not a migration. The `*_live` views stay persistent, though nothing requires it since migration 048 dropped the `committed_subtree_*` triggers that named `things_live` and `edges_live` (a main-schema trigger can't name a temp view; no migration statement reads a `*_live` view). All three are persistent by inertia, and whether they can move is open. Query helpers (`Exec`, `Query`, `QueryRow`, `WithTx`) accept `*sqlite.Conn`. CRUD functions (`CreateThing`, `GetThing`, etc.) are free functions taking a connection.
- `internal/id/` — id generation. 16-char lowercase Crockford base32 from crypto/rand, plus a deterministic `Remap` for migration.
- `tests/` — Integration tests using `testscript`. Scripts in `tests/testdata/*.txtar` exercise the real binary end-to-end.
- `prime/manifest.json` — single manifest for the bundled discovery skills. Each skill is a thin `SKILL.md` pointer to a `things prime <topic>` topic; the live procedure lives in the binary, not the file. `scripts/skillgen` reads the manifest and emits one per-harness skill tree per build (claude-code gets bare names like `execute/` under its `things:` plugin namespace; pi/opencode/codex get `things-`-prefixed dirs). Three topics render harness-dependent values: `planning` substitutes the question tool into its own sentences; `implementing` renders the resolved `after_task` prompt from per-install `config.json`; `executing` renders the resolved models, `after_run`, and the harness-preserving implementing command, then appends an optional `<topic>.<harness>.md` fragment (filled with the same values). Those two branch with `{{if}}` on what is configured — a configured value renders its concrete instruction, an unset one renders nothing; review the topic rendered both ways, never the template. Those two execution topics resolve storage lazily; bare prime and static topics must stay store-independent. Every other topic renders the same for every harness. Do not hand-write per-harness `SKILL.md` files — edit the manifest and regenerate.

## Architecture notes

- DB connection is acquired once at the CLI boundary (`main.go`), passed down to all functions. Functions accept `*sqlite.Conn`, not the pool.
- The CLI interface contract — the `--body` payload sources, JSONL, the goals/comments merge semantics, `list --filter`, and prefix resolution — lives in `docs/ARCHITECTURE.md` (CLI contract), not here.

## Changing the tool

- **When you change a command surface** (add, remove, rename, or change behavior), update `prime` output and grep the repo for stale references (AGENTS.md, docs/ARCHITECTURE.md, tests).
- **`prime` is hand-written but coupled to the code** so it can't silently drift — `TestPrimeTopicsConsistent` pins the topic set and `TestPrimeHeaderCoversCLICommands` asserts every Kong command is documented (or deliberately excluded). It ships into other projects' harnesses, so it stays self-contained: never point `prime` at this repo's docs, only at the tool's own output. If usage guidance is missing or wrong, fix `prime`, and the coupling tests will tell you what else to update.

Prime topics are procedure -- steps, commands, what the tool refuses, and a rule only
where a capable agent would otherwise do the wrong thing. Don't include incidents,
rebuttals, narrated tool errors, or material already explained by another topic.

- **Integration tests** live in `tests/testdata/*.txtar` and exercise the real binary — CLI wiring, not core logic (see Code style). New CLI-surface behavior gets a script; a core-logic edge case a ticket calls out gets a Go test.

## Dogfooding

We build `things` and use it here, so every session is also an eval. When the tool causes friction, or you reach for something that isn't there, file it directly in `things`. Fix the tool, don't codify a workaround.

Never use harness memory (Claude Code memory, agent rules files, per-session notes) to patch a `things` shortcoming — a process correction, a "remember to do X when the tool does Y," a behavior the prime or a skill should have enforced. Harness memory is siloed to one machine and one harness; a fix parked there silently fails on every other machine and every other agent, and it hides the defect from the one place that reaches everyone. If the tool or a skill behaved wrong, fix it in the tool/skill (e.g. `prime`, the bundled skills) or file it in `things`. Memory is only for genuine user facts, not tool behavior.

`docs/JOURNAL.md` is the frozen bootstrap log — the historical record of building `things` with `things`. Read it for the design story; don't append to it.
