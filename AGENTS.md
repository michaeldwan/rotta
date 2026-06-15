# things — agent instructions

## What this is

A structured, queryable, syncable task system for agents and humans.
See `ARCHITECTURE.md` for the full design and `MODEL.md` for the settled model. A `things` row is always `work` (the compiled top-level `type` is `work`-only); behavior comes from status and edges, not type. A comment is the other noun, but it is *not* a `things` row — it lives in the standalone `comments` table with one home (`thing_id`), captured via `things comment`. A plan is just `work` with children (its body inherits via `child_of`); the cosmetic `subtype` labels it — list plans with `things list --filter '{"subtype":["plan"]}'`.

## Philosophy: the DB is a scratchpad, not an archive

`things` is a scratchpad for getting work done. **Source and docs are the artifact.** When work lands terminal (`done`/`canceled`), the durable signal — design rationale, the "why we chose X over Y," the "why we rejected Z" — belongs in source, docs (`MODEL.md`, `ARCHITECTURE.md`, `docs/`), and commit messages, not as sediment in the task DB. A shipped plan's artifact is the code it produced; a canceled plan's artifact, if any, is a line in a decisions doc. The record itself is ephemeral once its durable signal has landed.

Consequences:
- **Terminal records are purgeable.** Don't treat the DB as the permanent ledger of everything ever considered. `git log` is the audit trail of *doing*; docs are the record of *deciding*. The DB holds *active* work.
- **Extract before you purge.** Before clearing terminal records, promote any decision rationale that has no durable home (often the "why-not" on a superseded plan) into docs — then delete. This mirrors the triage rule for draining comments off shipped work (`things prime triage`): promote to durable home, then prune.
- **If a decision is worth remembering, it lives in a doc** — not as a canceled ticket you have to `--filter` for.

## Tooling

- **mise** manages tool versions and task runner. See `mise.toml`.
- Run `mise run <task>` for common operations (build, test, lint, fmt, check).
- Scripts for more complex operations go in `scripts/`.

## Running

Use `things` to run the CLI. The `bin/` wrapper is on `PATH` and runs `go run` against the latest source — no build step, always current.

**Never test against the live DB.** Bare `things` reads/writes the real store at `$THINGS_DB` (default `~/.config/things/things.db`), which is *this project's actual backlog* and syncs to a remote. Manual experiments, scratch records, repro steps, and "let me just try the command" all belong in a throwaway DB — every such invocation must set `THINGS_DB` to a temp path, e.g. `THINGS_DB=$(mktemp -d)/t.db things new ...`. Test records in the live store are not free to undo: a `things` row has no tombstone, so a hard delete is re-inserted from the sync remote on the next pull (see `internal/db/merge.go` `mergeThings`). The only sync-safe purge rewrites local *and* remote together — expensive, manual, ruthless. Don't create the mess: isolate the DB.

## Code style

- Go standard formatting (`gofmt`).
- `go vet` for linting.
- Tests alongside code in `_test.go` files.
- **Tests use `stretchr/testify`** — `require` for preconditions that must hold before the rest of the test makes sense (errors, nil checks, setup), `assert` for the actual claims being verified. Do not use bare `t.Fatal`/`t.Error` + `if err != nil` boilerplate; it's verbose and obscures intent. Existing tests that still use `t.Fatal` predate this rule — convert them opportunistically when you touch the file.

## Project structure

- `cmd/things/` — CLI entry point. Kong for arg parsing. Commands: `new`, `show`, `list`, `update`, `link`, `unlink`, `tree`, `ready`, `log`, `facets`, `prime`, `sync`, `setup`, `version`. All output is JSON to stdout, errors as JSON to stderr. `prime` is the one exception: plain text on stdout, intended as agent system-prompt material. `tui` is a human-only command (read-only terminal UI) and is intentionally absent from `prime`.
- `internal/tui/` — Read-only terminal UI (`things tui`). Bubble Tea root model with side-by-side tree + detail panels and 500ms watermark-based polling. Human-facing; agents should keep using the JSON CLI.
- `internal/db/` — SQLite database layer. `sqlitemigration.Pool` for connection pooling and migrations. Query helpers (`Exec`, `Query`, `QueryRow`, `WithTx`) accept `*sqlite.Conn`. CRUD functions (`CreateThing`, `GetThing`, etc.) are free functions taking a connection. Migrations are embedded SQL files in `internal/db/migrations/`.
- `internal/id/` — ULID generation. Lowercase, monotonic.
- `tests/` — Integration tests using `testscript`. Scripts in `tests/testdata/*.txtar` exercise the real binary end-to-end.

## Architecture notes

- DB connection is acquired once at the CLI boundary (`main.go`), passed down to all functions. Functions accept `*sqlite.Conn`, not the pool.
- Mutations (`new`, `update`, `link`, `unlink`) take a JSON payload via `--body` (sources: literal, `@file`, `-`, or piped stdin) or a heredoc. Stdin and stdout are NDJSON — one operation per line, positionally aligned. Per-line failures are streamed as `{"error":"...","input":{...}}` objects; process exits non-zero if any line errored. Positional args identify targets (IDs/prefixes) and serve as the singular fast path.
- Filter input on `list` is a literal JSON string passed via `--filter`. No source polymorphism — filters are small inline payloads, not the multi-line bodies that motivated `--body`'s file/stdin support. `tree` and `ready` don't currently accept filters; their filter semantics are an open design question.
- List output is NDJSON (one JSON object per line).
- Prefix resolution (`GetThingByPrefix`) supports shortest-unique-prefix matching with ambiguity detection.

## Working from a ticket

- **Find work** with `things ready` — it lists `effective_status=ready` roots with at least one actionable descendant, with an `unblocks` count per item. No ranking is imposed; you pick based on context and judgment.
- **`effective_status`** is a derived field on `show`/`list`/`ready`: `ready` (work, status `planned`/`active`, with an outcome, no unfinished `blocks` predecessor, no open `child_of` child, not a done-eligible container), `blocked` (unfinished `blocks` predecessor or open child), `done_eligible` (a `planned`/`active` container with ≥1 `contributes_to` contributor, all terminal — a human lands it), `addressed` (evidence whose addressing work all landed `done`), or mirrors raw status otherwise (`observed`, `submitted`, `done`, `canceled`). Use it instead of re-deriving from `status`.
- **The ticket is the spec.** Read the full body before starting (`things show <id>`). If anything's ambiguous, that's a spec bug — flag it and update the ticket. Don't relitigate the design in chat, and don't guess.
- **Landing work at terminal status (`done`/`canceled`) requires `--message` or `"message"` in the payload** — on the update transition and on a direct create at terminal status. (Comments don't take a message: `things comment` captures a note in one call, no status reasoning.)
- **`things log <id>`** returns chronological audit (`create`/`update`/`link`/`unlink` events) plus the comments homed on the thing (the note rows whose `thing_id` is this thing). Reach for it when reconstructing why a thing is in its current state.
- **When you change a command surface** (add, remove, rename, or change behavior), update `prime` output and grep the repo for stale references — AGENTS.md, ARCHITECTURE.md, tests. Plan bodies live in `things` (`type=work subtype=plan`) and may also reference command surfaces — search them via `things list` + `things show` if the change is broad.
- **Integration tests** live in `tests/testdata/*.txtar` and exercise the real binary. New behavior gets a script. Edge cases the ticket calls out get explicit coverage.

## Dogfooding — this tool manages its own work

We are building `things` to improve task management for agents, and we use it on this project. **Every session is also an eval.** Friction with the tool is the most valuable signal for what to fix next; so is what's working, because that's what to defend under future refactors.

The workflow has two surfaces and two phases.

### Two surfaces

- **`JOURNAL.md` — dogfooding feedback on the tool itself.** A user-interview log from a power user. Append-only, chronological (new entries go at the end). Three kinds of entries: **wins** (what worked, what to protect), **friction** (what was painful, what took too many steps), and **feature wants** (what you reached for and it wasn't there). Exclusively about *using* `things`. Not general engineering observations or notes about other tools. If it wouldn't inform a change to `things`, it doesn't belong here. One Edit per entry, no JSON, no triage mid-flow.
- **`things` — curated, prioritized work.** Bugs, features, plans, work units. Status, priority, linkage. This is the backlog the next session will pull from.

The journal feeds `things`, not the other way around.

### Two phases

1. **In-session: capture.** When something is friction or a win, append a journal entry. Don't stop to decide whether it's "really" a bug or what priority. Don't dedupe against existing entries. The cost of capture must stay near zero or under-reporting becomes the dominant bias. Obvious, well-scoped bugs you hit can still go directly to `things` — skip the journal for the trivial cases (e.g. "tree --depth is off by one"). When in doubt, journal.

   **Do not waffle around capture.** Phrases like "want me to log it now, or batch at end of session?", "worth a journal entry," or "I'll note this for next session" are stop-and-defer signals disguised as scheduling questions. They are confirmation requests in disguise — same failure mode as "should I save?" Just append the entry in the same turn, then briefly tell the user it's logged. Action-then-acknowledge, never announcement-without-action, never offer-to-defer. The user has full edit access to JOURNAL.md; over-capture of real signal is cheap to undo, but under-capture is invisible.

2. **End-of-session: reflect and extract.** Before wrapping up, re-read the journal entries added this session and synthesize:
   - Three entries about the same friction → one well-scoped `things` bug, body referencing all three.
   - A vague gripe → a concrete `things` feature with an intent shape ("agent could express X in one call instead of N"), or stay in the journal if the shape isn't clear yet.
   - A win → leave it in the journal. Wins exist as reinforcement signal, not as work. Future sessions scan them before refactoring to identify load-bearing ergonomics.
   - Some entries stay in the journal forever — they are context, not work. That's fine.

   Cross-link both directions: `things` entries reference the journal date/heading they came from; journal entries can mention the `things` ID they spawned.

### Why this split

Filing observations directly in `things` today costs heredoc-quoted JSON plus a separate `link` call per entry. That friction suppresses exactly the signal we want most. Markdown is one append.

Separating capture from extraction also forces synthesis. Most "bugs" filed mid-flow are noisier and narrower than the same observation re-read 30 minutes later alongside two related ones. Extraction is where prioritization actually happens.

**The capture-convergence test** (MODEL.md, "Call economics"): the journal exists because capture costs more than one call. When capture is genuinely one call — `things new` with the minimal required surface, or `things comment` for a process noticing — `JOURNAL.md` retires into comments and this split collapses. If markdown still wins on price after capture is one call, that is the product verdict, not a discipline failure. Watch for it: the day journaling stops feeling cheaper than `things`, say so (in the journal).

### The reinforcement-signal rule

A bug log alone biases the project toward removing pain and away from understanding what is already working. **Capture wins in the journal as deliberately as friction.** The signal is in the *contrast*: "this would have been 4 calls without X" is actionable; "this was nice" is not. When refactoring, scan the journal before changing surface area.

### No persistent workarounds — fix the tool

We are the people building this tool. A workaround that lives in agent muscle memory, in skill files, in prose duplication, or in ad-hoc shell glue is the tool failing. The only acceptable workaround is **temporary scaffolding to unlock the real fix** — and it gets a `things` ticket the moment it's reached for.

When you hit friction and your first instinct is "I'll just do X to get around it":

1. Use the workaround if you must, to keep moving.
2. File the tool bug or feature *that round*. Not later, not maybe — that round.
3. Do not codify the workaround into a skill, doc, or convention. Codifying it makes the failure permanent and removes the pressure to fix the tool.
4. If a reviewer or skill suggests a workaround as the answer ("everyone should remember to do X in prose"), reject it and fix the tool instead.

Examples of this rule in action: the quoting tax (`01krjgbzn`, six-session recurrence) and the edge-hydration gap (`01krqhc2qzf8vg6p7ch6trdr9a`) both surfaced as friction, got documented in the journal, and became tool changes. Neither became "agents should remember to write a temp file" or "plans should inline IDs in prose." The tool grows; the workarounds die.

The journal is where workarounds get logged honestly. `things` is where they get killed.

### Ticket shape: reports vs implementations

A bug report and the implementation that fixes it are **two different artifacts**. Treat them like GitHub issues and PRs:

- The **report** captures observation, evidence, history of when the friction was hit, and the original proposal sketch. It is the audit trail for why the work matters.
- The **implementation ticket** captures what we're actually building, scoped to a reviewable unit.

When a report grows into a real design, do **not** overwrite the report's title/body with the spec. That erases the evidence that justified the priority and leaves no record of how the design relates to the original complaint. Instead:

1. Leave the report in place (file it as `type=work subtype=issue`). Optionally append a short `## Status (YYYY-MM-DD)` block at the bottom linking forward.
2. File a new plan/task whose title describes the *fix*, not the *problem*.
3. Use an `addresses` edge from the new plan → the issue. Reads as "Plan X addresses Issue Y." On the issue, the inverse surfaces as `addressed_by`.
4. Hang implementation work off the plan (`child_of`), not the issue.
5. When the implementation ships, close both the new plan/task and the original issue (with a `--message`, since `done` is terminal).

Reserve `supersedes` for true replacement — one thing entirely supplants another (a v2 plan replacing a v1 plan, a deduped report replacing an earlier one). `addresses` is for the motivation→implementation link; `supersedes` is for "this thing is the new version of that thing." Example: this codebase's current plan `01krz5w6es` *supersedes* the earlier event-log plan it replaced, while implementation tasks *address* the issues that motivated them.

This preserves the "issue + PR" mental model: issues are evidence, plans/tasks are work, `addresses` is the merge link. A reader landing on the issue a year later can see what was hit, what was proposed, and what shipped — without having to reverse-engineer the history.

### When this workflow itself feels wrong

If the extraction step is consistently skipped, or journal entries pile up without becoming `things`, or you find yourself reaching for `things` when you should reach for the journal (or vice versa), **that is a journal entry**. The workflow is part of the dogfooding loop.
