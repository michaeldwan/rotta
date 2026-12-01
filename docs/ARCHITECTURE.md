# things -- architecture

Storage, derivation, MCP operations and the CLI host. The product thesis is in
[README.md](../README.md); the model and cycle are in [WORKFLOW.md](WORKFLOW.md).

## Design principle

**Make correct agent behavior the cheapest behavior.** An agent that hits a
contradiction guesses when guessing is one step and pushing back is five.
Every feature earns its place by lowering the cost of the right move:
capturing a discovery, inheriting a decision, naming a blocker, refusing an
invalid close. The tool enforces structure; judgment about meaning stays with
the agent.

## Packages and hosts

- `packages/core` (`@things/core`) owns Effect operations, input/output
  schemas, the model and SQL. It doesn't import Node APIs. Its host provides
  `SqlClient`, `Clock`, `IdCounter` and `Caller`; `ThingsConfig` describes
  host-provided configuration. A host may also provide a `SummaryGenerator`
  and a `CommitListener` (see Summaries).
- `packages/server` (`@things/server`) owns the HTTP router, MCP registration,
  prime rendering and dashboard routes. `Store` supplies project databases,
  project names and configuration, and `Identity` each request's user (see
  Protocol and identity). Hosts also supply `PrimeText`,
  `DashboardAssets`, optional `Backups` monitoring and an optional summary
  worker (`layerSummaryWorker`).
- `packages/cli` (`@michaeldwan/things`) is the CLI host, shipped compiled with bun. It opens
  project databases with `@effect/sql-sqlite-node` over `node:sqlite`, or with
  `@effect/sql-sqlite-bun` when it runs on bun, reads files and serves HTTP on
  loopback.
- `packages/web` (`@things/web`) is a SolidJS SPA. Its Vite build writes
  `@things/web/assets`, a module mapping each built file's path to its bytes.
- `packages/worker` (`@things/worker`) is the Cloudflare host. GitHub sign-in
  requests `user:email` and matches any verified email, ignoring case, against
  the deployment's people. A non-person gets a 403 page listing GitHub's
  verified addresses, with no session or grant. The Worker registers a person
  as a directory user on their first authenticated request. OAuth bearer
  tokens protect `/mcp`, `/_/export` and `/_/import`; a signed
  `__Host-things-session` cookie protects the dashboard and its WebSocket.
  Sessions last 30 days and
  slide on each authenticated request. MCP grants expire after 30 days idle,
  extended on refresh. It resolves the project the request names through the `Directory`
  object and hands it to that project's SQLite Durable Object (`Project`,
  named by the project's own name), which serves `layerApp` over its own
  storage. The `Directory` object runs the core directory over its storage
  and serves `layerApp` for what isn't one project's: the dashboard's shell,
  assets and project list, MCP that names no project, and alias redirects.
  Both objects answer `Store.directory` from it, the `Project` objects over
  RPC. Each `Project` object counts its data version and pushes it to the
  dashboard pages connected to its `api/changes` WebSocket, accepted with the
  hibernation API, after every commit. After a commit it also sets an alarm
  that runs a summaries pass (`generateQueuedSummaries`) with a
  `SummaryGenerator` over Workers AI (`src/summaries.ts`): the `AI` binding,
  asking `SUMMARY_MODEL`. Workers AI runs only on a Cloudflare account, even
  under `cf dev`, so a deployed Worker always has the binding and worker-dev has
  it only with explicit `THINGS_DEV_AI=1`; scratch/test wrappers never bind it.
  Without it nothing is summarized. Anyone signed in reaches every project. A project is created by its first write as
  locally; until then it reads as empty, its reads running on its storage
  migrated in a transaction that is rolled back (`Store.withEmptyDatabase`).
  `POST /_/import` creates one from a snapshot the same way, and
  `GET /_/export` answers a project's rows as one; `things push` and
  `things pull` are their clients (see Copying a project between stores).
  A nightly Cron saves each object's application tables to `BACKUPS` in R2.
  The same snapshot format saves rows before migrations. The private
  `BackupAdmin` service entrypoint restores projects at matching migrations.
  See [hosted backups and recovery](CLOUDFLARE.md#hosted-backups-and-recovery).
  The Worker reaches both objects through `ctx.exports`. The MCP suite runs
  against it under `cf dev` with `THINGS_TEST_HOST=workers`
  (`mise run test:mcp:hosted`); tests that read or write a store's files are
  local-only.
  Root `cloudflare.config.ts` declares the Worker, with absolute entrypoints.
  The package wrapper selects dev mode; `cf dev` delegates to Wrangler, which
  keeps local state and reads `.dev.vars` beside that wrapper. A server with
  state and variables of its own (each hosted test file's, `worker-demo`'s)
  runs from a directory `scripts/devProject.ts` makes, with a wrapper that
  always selects test mode. Under `cf dev`, a loopback request
  is `DEV_EMAIL`'s, named by `PEOPLE`, both from `.dev.vars`. A deployment
  always has `GITHUB_CLIENT_ID` and never honors `DEV_EMAIL`.
- `tests/workerd` runs the core against Durable Object SQLite through
  `@effect/sql-sqlite-do`. It tests compatibility, including shared behavior
  cases. There's no local/hosted synchronization.

## Store and project boundary

The installed CLI resolves its store from `--dir`, then `THINGS_DIR`, then
`~/.config/things`. A CLI whose module is inside a git checkout refuses without
`--dir`, even when `THINGS_DIR` is set (`StoreDirectory.ts`). Explicit paths
remain the caller's responsibility -- the CLI doesn't make a live path safe
for branch code.

```text
<store>/
  config.json
  directory.db              # users, projects and aliases
  projects/<project>.db
  backups/<project>/things-<UTC time>-<reason>.db
  backups/@directory/things-<UTC time>-<reason>.db
  backups/@hosted/<hosted project>/things-<UTC time>-replaced.db
                            # hosted rows a push --replace replaced
  server.lock
  summary-command/          # empty; the summary command's working directory
```

A project is a database, not a row, repo or scope. Every graph operation runs
on exactly one database. There are no cross-project edges, writes or moves.
The same integer can name unrelated things in different projects.

A project name has one or more `/`-separated segments of letters, digits,
`.`, `_` and `-`. Empty segments, `.`, `..`, `_` and `-` are refused. Names
are case-insensitive: every lookup ignores case, and a project keeps the case
it was registered with for display and results. Slashes
become `+` in database and backup paths: `scratch/demo` becomes
`projects/scratch+demo.db` and `backups/scratch+demo/`. Routes retain slashes.
`listProjects` discovers projects from database filenames; `config.json`
doesn't declare them. A project's name in the directory is always its
database's file name, case included, so its files are found by its name
exactly. A file renamed in another case, or copied from a filesystem that
kept a different case, renames its project to match
(`Directory.registerDatabases`, through `Directory.renameProject`); the
project keeps its aliases. A case-sensitive filesystem can hold several files
whose names differ only in case: the one the project already has as its name
is kept, else the first by name, and the rest are left out
(`Directory.projectDatabases`), here and in `Store.projects`.

The store's `directory.db` is the directory (Schema and migrations).
`openDirectory` opens it and registers the store owner as a user and every
project in `projects/` it doesn't have, so a store's first open registers all
of them, and renames any project whose file's name changed case. A file
whose name the directory refuses (one taken by an alias), or one of several
whose names differ only in case other than the one kept, is left out and
logged, and the store still opens. `layerStoreDirectory` keeps it open. A project's first
write, or an import or pull that creates it (`writeProject`), registers it
before creating its database, so a name the directory refuses gets no
database; if the database then fails to open, or the import or pull fails,
the registration is removed (`Directory.unregisterProject`). An import or
pull builds a new project's database in memory, writes it to a temporary
file in `projects/` whose name doesn't end in `.db`, and hard-links it to
the project's path, so the database is there only once it is complete and
the link fails if a server's first write created one meanwhile. Neither ever
removes a file at a project's path. A database the
directory lacks, such as one
another process created while the server runs, is registered by the server's
next request that names a project or lists them (`registerDatabases`), unless
the directory refuses its name; a file renamed in another case meanwhile
renames its project then. The server runs directory operations through
`Store.directory`, the operations it needs, which a host answers from
wherever its directory is (`makeStoreDirectory` runs them on a local
database). Another process can open `directory.db` beside a running
server: it's in WAL with the busy timeout, and nothing read from it is cached.

MCP chooses a project with `X-Things-Project` at `/mcp`. No tool takes a project
argument, and the server infers nothing from cwd, git or `.things.toml`. It
resolves the header through the directory on every request
(`resolveProjectName`): an alias, or a name in another case, serves its
project, and the MCP server, its instructions and `created_project` use the
project's own name. A name the directory doesn't have is a new project.
The integrations choose the header on the client: `THINGS_PROJECT`, else the
session repository's `things.project` git config, else its `origin` repository
name. None of these is a database scope field.

Connecting to a new project holds no database. Reads run on an empty in-memory
schema. Before its first write, `ProjectDatabase.write` checks the operation
on an empty database; a refused operation creates no project. A successful
write opens the project database, runs there, and adds `created_project` to
the result. Existing databases are opened and migrated on access. The dashboard
only serves existing projects and never creates them. A first write registers
the project in the directory before creating its database; if an alias has
taken the name since the request resolved it, the write is refused with
`validation`.

The HTTP router keeps per-project MCP servers in an `RcMap`, releasing them
after five idle minutes. Active requests keep their server alive. Dashboard
connections stay open for the server's life. These caches don't replace the
project's persisted state or claim tokens.

## Schema and migrations

`packages/core/src/schema/migrations/` holds Effect migration modules, listed
by `<id>_<name>` in `index.ts`. Effect's `Migrator` records them in
`effect_sql_migrations`. Add a new module; never edit a shipped migration.

Before changing anything, `makeMigrate` compares recorded migrations to this
build. It refuses:

- a recorded migration above the build's latest (`DatabaseTooNewError`);
- an unknown ID or a different name for a known ID (`UnknownMigrationError`);
- a missing known migration below one already recorded (`SkippedMigrationError`).

The directory (`packages/core/src/directory/`) is a separate database of
users, projects and project aliases, with its own migrations in
`directory/migrations/` and the same checks through `Directory.migrate`. Its
first migration is `0001_directory`, not `0001_init`, so each `migrate`
refuses the other's database. Project names and aliases share one namespace,
compared ignoring case: the columns are `COLLATE NOCASE`, and every lookup
(`Directory.resolveProject`, `addAlias`'s project, `removeAlias`,
`unregisterProject`) ignores case and returns names as registered.
Registering a project in another case is a no-op that returns its name;
`renameProject` changes only a project's case.

The CLI host opens with foreign keys, WAL and a 5000 ms busy timeout. It
refuses a SQLite older than 3.38.0, which builds in the JSON functions the
core uses, and a file
database that SQLite leaves out of WAL. If an existing database has
pending migrations, it first takes a `premigrate` snapshot. Failure stops the
open before migration. Pending schema changes and view recreation run in one
transaction, with all views dropped before migration so table rebuilds don't
invalidate intermediate view definitions.

Derived views aren't migrated schema. `schema/views.ts` defines them;
`syncViews` compares stored definitions and recreates them together when any
are missing or different. With unchanged definitions it writes nothing.
Views are persistent for Durable Object SQLite compatibility. The tested
five-term compound-SELECT limit is why `frontier_reasons` is split into
`frontier_reasons_related`, `frontier_reasons_goals` and the final union.

### Tables

Tables are `STRICT`; counters, properties and edges also use `WITHOUT ROWID`.
Timestamps in storage are Unix milliseconds, rendered as date strings at the
operation boundary. Mutable records retain actor provenance and soft-delete
fields. Live views filter `deleted_at IS NULL`; no operation undeletes rows.

| Table | Key and purpose |
|---|---|
| `counters` | `name`; the `things` counter assigns increasing project-local IDs |
| `things` | integer `id`; title, body, type, status, subtype, JSON tags, provenance, content and comments digests |
| `properties` | `(thing_id, key)`; JSON metadata values, including imported `thing_oid` |
| `edges` | `(source_id, target_id, type)`; directed relationships and provenance |
| `comments` | increasing integer `id`, one `thing_id` home; context and status narration |
| `goals` | `(thing_id, id)`; outcome, verification, position, digest and provenance |
| `stamps` | increasing integer `id`; append-only verdict bound to a goal's digest |
| `claims` | `thing_id`; token, claiming actor, time and expiry, separate from authored work |
| `actors` | integer `id`; one distinct combination of user, host, agent, model and session |
| `summaries` | `thing_id`; generated text, the digest it was generated from, its generator, and when |
| `summary_attempts` | `thing_id`; failures in a row for one digest and generator, the last error, and when to retry |

Every column that records who made a write refers to an `actors` row, or is
NULL when no part is known: `created_by`, `updated_by` and `deleted_by` on
things, edges, comments and goals, `updated_by` and `deleted_by` on
properties, a stamp's `created_by` and a claim's `claimed_by`. A row holds `''`
for an unset part and needs at least one set. `recordActor` finds or adds the
row for the `Caller`'s actor inside the write that records it.
Reads turn a reference into an object of the set parts with `actorJson`, so
tool results and the dashboard API show `created_by`, `updated_by`,
`claimed_by` and a goal's `stamp_actor` (its latest stamp's `created_by`) as,
for example, `{"user":"md","host":"laptop","agent":"claude-code"}`.
`summaries.generated_by` names the summary model, not a writer, and stays text.

Migration 0004 added the table and turned each text writer column into a
reference, keeping no copy of the text. It maps each old value with rules it
keeps to itself, so it does the same thing on a store migrated later:

- `''` and `unknown`: no actor.
- The Go store's `claude-code_2-1-207_agent` form, and an MCP `clientInfo` as
  `name/version` (`claude-code/2.1.289`): agent `name`, without the version.
- A bare agent name (`claude-code`, `codex`, `opencode`, `pi`) and the Go
  store's `migration` or `migration_NNN`: that agent.
- A 26-character ULID the Go store wrote: session.
- Anything else, such as the store owner a dashboard write recorded (`md`):
  user.

The legacy importer maps Go writer values by the same rules, through
`legacyActor` (`model/actors.ts`).

There are no scope columns. An actor's `session` is the harness's session, sent
in `X-Things-Session`, never the MCP protocol session. Properties don't
automatically capture a client's cwd or git location; metadata is
caller-authored.
Tags normalize to lowercase with whitespace collapsed to `-`. `subtype` has
no behavioral meaning. Bodies and comments are Markdown.

### IDs and aliases

`IdCounter` increments the persisted `things` counter inside the inserting
transaction. Committed IDs are never reused, including after deletion; a
rolled-back insert rolls back its counter change. Goals count upward within
one plan and don't reuse removed goal numbers. `position` is display order,
kept contiguous among live goals, not identity.

Tool input names a thing by its integer ID; in `apply`, a `$name` ref may
stand in for one. An imported thing's old ID is its `thing_oid` property, found
with `list`'s properties filter. The dashboard API still resolves `42`, `"#42"`,
or a nonnumeric string against live `thing_oid` properties, case-insensitively,
as an exact old ID or unique prefix; ambiguity is refused, and dashboard URLs
using a resolvable legacy alias redirect to the integer URL.

### Edges and context

`source child_of target` makes source a child; `source blocks target` makes
source a prerequisite. The other authored types are `duplicate_of`,
`supersedes` and `relates_to`. Edges have no free-text payload. `link` refuses
`child_of` cycles, but legacy imports can retain them; recursive reads dedupe
paths and bound tree expansion when a row repeats on the path.

`show` composes a thing's goals, edges, comments, `parent_ids` and
`ancestor_ids`: every `child_of` ancestor at every depth, nearest first,
regardless of type. Each ancestor comes once per call, in the result's
`ancestors`, however many items name it: its id, title, type, status,
`summary` (see Summaries) and `children`, with no body, goals or comments. A
thing under a plan reads the plan's body by `show`ing its `ancestor_ids`
(`prime/implementing.md`). A thing named in `show` always comes in full, even
when it is also another named thing's ancestor. The dashboard's detail read is
the same core read (`composeDetails`), with the ancestors on the thing. A
comment has exactly one home and isn't itself a thing or edge. Status changes
append comments with `from_status` and `to_status`; ordinary comments have
neither. Comments aren't edited through MCP; `delete_comment` irreversibly
removes one.

### Goal state

A goal's `content_digest` is the first 128 bits of SHA-256 over outcome,
a NUL separator and verification (`contentDigest.ts`). A stamp records that
digest as `bound_digest`. Latest means highest stamp ID, not latest timestamp.

`goals_current` derives `declared`, `approved` or `achieved`:

- no stamp or a rejection means `declared`;
- a matching forward stamp yields `approved` or `achieved`;
- changed text invalidates forward approval and achievement;
- latest `unmet` reports the failure but keeps approval only if the latest
  non-unmet stamp was forward and still matches the current text.

`unmet` reopens a done plan atomically; it doesn't reopen cancellation. The
input schemas require nonblank outcome and verification, and forward stamping
also refuses blank legacy text. There's no subtree-version binding: execution
re-walks goals against the final artifact rather than predicting which child
edits require verification.

### Summaries

A thing has at most one summary: a TLDR of what it is about and why it exists,
generated from its title, body and live goal outcomes. Comments aren't an
input. Each thing carries `content_digest` (`digestFields` in
`contentDigest.ts`) over those parts, the goal outcomes in display order. A
write registers the things whose title, body or goal outcomes it changed
(`registerContentChange`), and `writeTransaction` recomputes their digests
before it commits; a comment write changes no digest. A `summaries` row
records the digest of the contents it was generated from and the generator
that wrote it (`generated_by`); it is current while that digest equals the
thing's `content_digest`. Summaries are derived data: no tool writes one.

Reads send `summary` as the text while it is current and `null` otherwise:
none generated yet, out of date, failing, no command configured, or no body.
Ancestors in `show` carry it, and `list`, `tree` and `ready` rows by default. A thing's
own summary is a `show` field sent only when named, and the dashboard's thing
detail carries it. Edge entries carry it in `show`, and in `list`, `tree` and
`ready` when `edges` is named; the dashboard's forest and detail, and write results,
leave it out, since the SPA never reads it. A read takes the summaries for its
whole result in one query (`currentSummaries`, `attachSummaries`,
`attachEdgeSummaries`).

`summary_state` lists every stored summary of a live thing with whether it is
current. `summary_queue` is the work to do: every live thing with a nonempty body
whose summary is missing or not current. A thing with an empty body isn't
queued, even with goals.

`generateQueuedSummaries` (`SummaryGenerator.ts`) makes one pass over the
queue, of at most a given number of entries: open things first, then the most
recently updated. For each entry it reads the contents and their stored digest
together (`summarySource`), asks the host's `SummaryGenerator` for text from
`summaryPrompt`, and saves it with the digest it read (`saveSummary`), never
the digest at save time: a write that lands mid-run leaves the thing queued.
The prompt escapes content that would open or close one of its tags.
`saveSummary` won't replace a current summary with one from older contents. A
pass generates a given number of entries at once. A failed, empty or overlong
(`summaryMaxLength`) generation, a defect, or a failed read or save leaves the
entry queued, and the pass records it in `summary_attempts` and goes on. That
row counts the failures in a row for the contents the generator was given (or
the entry was queued for, when the read failed) and the generator's `name`, and
holds the last error and when to try again: `summaryRetryDelay` after the first
failure, twice as long after each later one, up to `summaryMaxRetryDelay`, so a
generator that fails everything for a while recovers on its own. A pass leaves
out an entry until then. New contents or another generator count from one
again, and a saved summary clears the row. An entry whose body was emptied
after the pass took it is skipped.

The server's summary worker (`packages/server/src/summaries.ts`) runs passes
one project at a time. A pass generates at most `summaryBatchSize` summaries,
`summaryConcurrency` at once; when it generated some and more can be taken, it
asks for another pass behind the projects already waiting, so one project's
backlog doesn't hold up another's fresh writes. After the outermost
`writeTransaction` commits it runs the host's `CommitListener`; the MCP and
dashboard connections, opened through `notifyingDatabase`, point it at the
worker. MCP, the dashboard and the worker all run on the project's one shared
connection (`Store.connection`), so the client's lock orders their
transactions; a second connection writing would wait for SQLite's lock
synchronously and block the process. The worker also sweeps every project when
it starts and every `summarySweepInterval`. It opens only existing projects. A
pass that generated nothing asks for no other, so a broken command fails one
pass per write or sweep, not the whole queue. Failures are logged and never
fail the write that asked for the pass, or a read. The Node host runs the
worker only with `summaries.command` configured (README, Execution config).
`runCommand` (`summaryCommand.ts`) runs it per summary in its own process
group, killed when the program exits or the run ends; a non-zero exit, a failure to start, more than
`summaryOutputLimit` characters on stdout, or a run past
`summaryCommandTimeout` is a failed generation, and the command as JSON names
the generator. The hosted Worker runs passes from each project's Durable
Object instead (`packages/worker` above). The workerd tests provide no generator.

## Derived frontier and ready work

`things_frontier` owns the per-thing derivation. Open tasks and plans are
blocked by direct unfinished prerequisites, inherited direct blockers,
unapproved ancestor plans, their own unapproved goals, or unfinished committed
children. The child walk passes through notes and stops at the first task or
plan on each path. A plan with no goals is blocked too. Otherwise, a plan with
all goals achieved is `reviewable`; remaining work is `ready`. Notes and
terminal rows pass their authored status through.

`frontier_reasons` exposes the reason types the tool schemas advertise:

| Reason | What to act on |
|---|---|
| `open_blocker` | direct unfinished prerequisite |
| `ancestor_blocker` | prerequisite inherited from a parent path |
| `ancestor_unapproved` | ancestor plan with unapproved or missing goals |
| `open_child` | unfinished task or plan with goals |
| `unplanned_child` | unfinished plan with no goals |
| `goal_unapproved` | this plan's goal, numbered within it |
| `no_goals` | this plan |
| `open_descendant` | an open descendant on a reviewable plan's review agenda |

The public reason field is `thing_id`; for `goal_unapproved` it names the goal
number, not another thing. `open_descendant` blocks closure, not reviewability.

`ready` consumes the view, then selects work nobody holds a live claim on.
With `include_claimed:true`, it includes claimed rows only if otherwise
eligible, with their `claim`. Blocked and reviewable claims aren't in that
result.

Without targets, ready excludes work with any unfinished predecessor up its
`blocks` chain, including behind terminal intermediates. With targets, it
forms their completion closure: targets, all `child_of` descendants through
terminal intermediates, and unfinished `blocks` predecessors of open members,
plus those predecessors' descendants, to a fixpoint. A terminal blocker stops
that prerequisite walk. Several targets union their closures. The per-thing
frontier checks still apply, so direct reads and global ready can differ for
a prerequisite chain through a terminal row. Ancestor blocker derivation uses
direct live blockers, not that global transitive walk.

Ready orders by primary parent -- lowest parent ID, unparented last -- then
creation and ID. `unblocks` counts direct unfinished dependents. Tree and
dashboard sibling order is different: open before terminal, plan/task/note,
subtree recency descending, then ID, with unfinished sibling prerequisites
placed ahead of dependents (`model/forest.ts`).

## Write transactions and close gates

Every mutation uses `writeTransaction`. Nested mutations join the outer
transaction; `apply` therefore checks final state, not each intermediate step.
The checks are registered for rows whose type, goals, status or parentage
changed, rather than revalidating all imported history:

1. Live goals require type `plan`.
2. An open task requires an open task or plan `child_of` parent.

This lets one apply create a task and link its parent without exposing an
invalid intermediate state. Closing requires a nonblank `message`. A plan's `done` requires at least one goal, all achieved,
and no open descendant of any type. A task's done gate ignores note-typed
open descendants, but not unfinished tasks or plans below notes.

Cancellation cascades to eligible open non-note descendants; notes stay open.
Deletion tombstones eligible descendants, including notes and terminal work.
Descendants with a live parent outside the closing subtree are preserved by
those cascades. The done gate counts every reachable open descendant --
sharing another parent doesn't exempt it. Terminal transitions and deletion
clear claims in the same transaction.

`move` replaces one thing's own parents with a named parent, or removes all
with `null`, before final invariant checks. `close`'s `reparent_notes_to`
sweeps open note descendants toward an ancestor plan before closing. It refuses foreign
parent paths and notes carrying unfinished committed work; nested notes ride
along. A refused close rolls the sweep back. Results expose `effects` such as
`removed_parent`, `reparented_note`, `cascaded_descendant` and `preserved_boundary`.

## MCP contract

The server uses Effect's `McpServer` and `Toolkit` at `/mcp`, with core schemas
from `tools/inputs.ts` and `tools/outputs.ts`. Requests with no or empty project
header receive only `prime`, which explains project opt-in. Invalid or
case-clashing names get HTTP 400. A project needn't exist yet.

### Protocol and identity

The server supports MCP 2026-07-28 and 2025-11-25 over HTTP. The newer protocol
is stateless: requests carry protocol version, `clientInfo` and capabilities
in `_meta`, plus routing headers. The older protocol initializes a session
and sends `Mcp-Session-Id` thereafter. Both expose the same project tools and
procedures. `tests/mcp/protocol.test.ts` and `transport.test.ts` exercise the
transport rather than relying on a harness-specific session convention.

Each MCP request's writes are recorded as the actor `currentActor` builds, on
every request rather than once at `initialize`, since a stateless request has
none:

- user: from `Identity`, the service the host provides. The Node host's
  (`layerOwnerIdentity`) gives every request the store owner, `config.json`'s
  `owner` else `$USER`; a host that identifies the person behind a request can
  read it from the request instead.
- agent: `clientInfo.name` from `McpRequestContext`, without the version.
  `agentOfClient` (core `Actor.ts`) names Codex's `codex-mcp-client` `codex`.
- host, session and model: the `X-Things-Host`, `X-Things-Session` and
  `X-Things-Model` headers the harnesses send (README, Project selection and
  integrations). Without a session or model header, the session and model are
  the `session_id` and `model` of the request's `_meta["x-codex-turn-metadata"]`,
  which Codex sends on every tool call.

`actorOf` trims each part and leaves out one that's missing or blank, so a
request with none of them records no actor. No MCP-session identifier is
stored as provenance. Instructions name the
header-selected project and mark it new until its database exists; they don't
name an owner or a caller. The header fits Claude Code's 2,048-character
instruction limit, checked with a long project name by the TS tests. Its first
line says what the server is and to load procedures with `prime`, since pi
shows a codemode server by one line: the configured `description`, which the
pi extension sets, or else the instructions' first line.

### Tools and results

| Tools | Purpose |
|---|---|
| `show`, `list`, `tree`, `ready` | read composed work and the graph |
| `create`, `update`, `close`, `reopen`, `move`, `delete` | author and file things, change status, irreversible removal |
| `link`, `unlink` | graph changes |
| `add_goal`, `edit_goal`, `remove_goal`, `approve_goals`, `reject_goal`, `mark_goal_achieved`, `mark_goal_unmet` | a plan's goals and their verdicts |
| `add_comment`, `delete_comment` | context on a thing |
| `apply` | run several writes in one transaction |
| `claim`, `release` | coordinate work using returned tokens |
| `prime` | render a procedure topic as text |

Inputs are JSON objects, decoded strictly. Unknown keys fail validation.
There are no `--body`, stdin or file-reference conventions; the client sends
strings directly. A read's `fields` is a list of the field names its results
have, which its input schema lists; omitted, the read returns its default view
(`show` returns every field but `summary`, and sends `ancestors` when its items
include `ancestor_ids`). Writes take no `fields` and return their default view. `list` defaults to open things; its filter combines status, type,
subtype, frontier, parentlessness, staleness, search, tags and properties, each
list-valued key taking a list. Search there matches things containing every
word, each in a title, body, goal or comment; `stale` means untouched for
fourteen days. `tree`'s `depth` is at least 1, and omitted walks the whole
subtree.

Singular writes return one object, as each tool's output schema lists it:
`create`, `update` and `reopen` return the thing's working view; `close`,
`move` and `delete` add the write's `effects`; the goal tools add the plan's
`goals`. `show`, `list`, `tree`, `ready`, `apply`,
`claim` and `release` return `{items:[...]}`, even for one item. Successful
JSON results appear as `structuredContent` and matching text. Prime is text
only, with no output schema, so a client doesn't replace Markdown with an
escaped JSON string.

A refusal returns `isError:true` and one JSON object as text, without
structured content: `code`, `message`, and the fields that locate and explain
it, such as a validation refusal's `path`, or its `problems` when the input
schema rejected the call, each with its path, what was expected, the allowed
values of an enum and the closest known key to an unknown one; a code's own
detail, such as `open_descendants` or `claimed_by`; and, in `apply`, the
refused op's `op_index` (from 0) and `op`. `show`, `tree`, `claim` and
`release` over several IDs succeed with the IDs that worked and an `errors`
list naming each failed ID; they're refused only when every ID failed, with
that ID's refusal, or `ids_failed` listing each. An unexpected defect is
logged and returned as `internal`. Tool annotations distinguish reads and
destructive operations; strict output encoding catches fields that the schema
doesn't advertise.

Each write tool does one job. `create` makes an open thing, and its `parent`
files the `child_of` edge with it. `update` edits content only: title, body,
type, subtype, tags and properties. `close` takes `done` or `canceled` and a
required `message`; `reopen` takes an optional one. The goal tools address a
goal by its plan's `id` and its number. `approve_goals` approves the named
goals. With none named, it approves every goal awaiting approval and lists
the rest in `skipped`: goals already approved or achieved, and goals whose
latest stamp is a rejection bound to their current digest, so a goal edited
after its rejection is approved. `reject_goal` requires a `reason`, and
`mark_goal_achieved` and `mark_goal_unmet` require `evidence`.

`apply` takes an `ops` array, each `{op: <write tool name>, ...that tool's
input}`, for every write tool. It decodes each op by its `op` name, so a bad
op is refused with its own problems and its index. A `create` op can declare a
`$name` in `ref`; later ops use it wherever they take a thing id.

For an existing scratch plan 1, these are MCP calls, not CLI commands:

```text
add_comment {"id":1,"body":"Keep the existing public API."}
list {"filter":{"type":["note"],"unparented":true}}
mark_goal_achieved {"id":1,"goal":1,"evidence":"Verification passed on the scratch artifact"}
prime {"topic":"reference"}
```

Only mark a goal achieved after performing the verification. The example doesn't
assert that any real plan's goal has passed.

### Claims

A claim changes neither authored work nor its frontier. It admits one token
holder; another token gets `claim_held`. Terminal things can't be claimed,
but blocked work can. Re-claim with the same returned token succeeds and
keeps `claimed_at`, when the claim was first taken. Tokens never appear in
reads or claim-held errors. Release with a token clears only what it holds;
release by ID alone clears any holder for recovery. They're coordination, not
an authorization lock on writes.

A claim is a 30-minute lease (`CLAIM_LEASE_MS`), stored as `expires_at`.
`claim`, `release`, `ready`, every write tool and `apply` (once, not per op)
take an optional `token`; a call carrying one renews every claim it holds,
before the rest of the call runs, so a refused write still renews. A write's
token is only for renewal: it never checks who holds what the write touches.
An expired claim counts for nothing, with no cleanup job: reads leave out
`claimed` and `claim`, `ready` offers the thing, and another token can claim
it, replacing the row. Until then the old token's renewal revives it. Reads
show a live claim as `claim` (`claimed_by`, `claimed_at`, `expires_at`), and
`ready` given a token marks the rows it holds `claim.yours`.

`ready` isn't read-only, since it can renew, but the server still runs it
through `ProjectDatabase.read` (`writesOnlyRenewals` on its definition): a
project with no database holds no claims, and `ready` must not create one.

### Prime and integrations

`prime/` is the single source of instructions and procedures. The host
provides its `.md` files as `PrimeText`, built into the bundled CLI; `prime.ts`
renders Mustache partials, substitutions and optional `<topic>.<harness>.md`
fragments, without HTML escaping. A footer explains operation calls on every
topic except `operating`.

Topics are `planning`, `implementing`, `executing`, `goal-verification`,
`delivery-review`, `triage`, `operating` and `reference`. The server exposes
`planning`, `execute` and `triage` as MCP prompts too; execute takes an `ids`
string with comma-separated IDs. Tool `prime` takes the topic name, an enum of
the topics. Planning
substitutes the harness's structured-question guidance. Implementing and
executing validate and resolve model/hook config; static topics don't consume
those overrides, though the MCP renderer reads store config before rendering.

Claude Code's MCP-only plugin under `harness/claude-code` adds the server and
skills `/things:plan`, `/things:execute`, `/things:triage`. Its `headersHelper`
prints the project, host and session headers it has values for (README,
Project selection and integrations); its URL defaults to loopback 7720, overridable
with `THINGS_MCP_URL`. Installed from GitHub, the plugin is a copy Claude Code
replaces only when plugin.json's `version` changes, which `mise run release`
sets; from a checkout's marketplace, Claude Code reads it in place. pi's extension
under `harness/pi` registers the server, skills and prompt templates only when the
session has a project, and loads in place. It registers the server on
`session_start` and again on a session or model change, since pi sets the
host, session and model headers when it connects. A worktree copy claims registration
before another copy. Codex's server is an entry in `~/.codex/config.toml` that
`scripts/install-codex` writes, with `harness/codex/scripts/project-header` as its
headers helper; the plugin under `harness/codex` carries only skills, since Codex
doesn't expand a plugin-relative path in a helper. None runs CLI agent commands or
session-start hooks.

`harness/pi-subagents` is separate worker transport. It runs real pi RPC
processes, retains result evidence and offers controls; it doesn't own the
things workflow. Workers inherit environment but not parent-only `-e` resources.
They keep normal project resources and MCP while refusing recursive delegation.
See its README for setup and recovery.

Coupling tests are TS:

- `packages/server/test/primeContent.test.ts`: advertised topics, files and
  header index agree; instructions fit the limit and name every tool; reference
  covers frontier reasons; text teaches neither retired statuses nor CLI-agent
  input syntax.
- `packages/server/test/prime.test.ts`: every topic/harness assembled from the
  base, substitutions, partials, matching fragment and footer, with config set
  and unset; hooks and model overrides render correctly.
- `tests/mcp/prime-config.test.ts`, `prime-prompts.test.ts`: config and procedures
  over the actual MCP transport.

Update schemas, registration and prime together when changing a tool, then
search docs and tests for stale references. Keep procedures self-contained;
review rendered execution topics both with and without hooks.

## Dashboard and HTTP safety

`packages/server/src/dashboard.ts` routes the SPA and typed JSON API. Project
paths split at `/-/`, so a multi-segment project name is unambiguous. A path
under an alias, or under the project's name in another case, answers 307 to
the same path under the project's own name, so each project's pages and API
have one address; 307 keeps a status write's
method and body, and isn't cached as permanent, since an alias can be removed.

| Method and route | Response |
|---|---|
| `GET /` | SPA project list |
| `GET /_/projects` | the directory's projects that have a database, each with its aliases |
| `GET /_/assets/*` | built frontend assets |
| `GET /_/version` | server software version |
| `GET /_/status` | software version and the backup health of each project, then of `directory.db` |
| `GET /<project>/` | SPA project forest |
| `GET /<project>/-/<id>` | SPA detail, or 301 from a resolvable imported alias |
| `GET /<project>/-/api/forest` | whole project forest |
| `GET /<project>/-/api/things/<id>` | composed thing detail |
| `POST /<project>/-/api/things/<id>/status` | guarded status update |
| `GET /<project>/-/api/search?q=` | bounded title/ID search or recent activity |
| `GET /<project>/-/api/version` | database `data_version`, not software version |
| `GET /<project>/-/api/meta` | project, vocabularies, store path/live flag and how the page follows changes |

Dashboard search spans statuses, returns at most fifty items and `has_more`,
and accepts integer IDs or imported aliases. A blank query returns recent
activity. Forest and tree share sibling ordering and show multiple-parent
work under each parent. Detail includes comments and the thing's ancestors, not
just the stored row.

Freshness uses `PRAGMA data_version` on a dedicated connection that never
writes, so the dashboard's own status mutations move the watermark. The page
learns of a new one as `api/meta`'s `changes` says: `poll` reads `api/version`
every 500 ms; `socket`, the hosted server's, takes each one pushed over the
`api/changes` WebSocket, which `Project` answers itself. A socket that closes
reconnects with growing waits, and one that never opens falls back to polling. Status
writes compare `from` to the current authored status inside the write
transaction; a stale value returns HTTP 409. They use the same core mutation
and close gates as MCP. Their actor is the user `Identity` gives, with no
other part.

The CLI host binds loopback and rejects non-loopback Host values to defend
against DNS rebinding. Global guards refuse cross-origin browser writes and
require `Content-Type: application/json` for unsafe methods. A bodyless DELETE
can end a legacy MCP session without a content type but still gets the origin
check. These guards aren't remote authentication.

Assets come from `@things/web/assets`: from source, the module `web-build` last
wrote, loaded when the server starts; in a compiled things, the copy built
into the executable. Without a build, APIs still work and pages return 503. Production
assets aren't HMR. `web-dev` runs Vite 5173 over source serve on the dev store;
`web-live` runs Vite 5174 over the installed live server already running. The latter never builds or
restarts that server, and any writes are real. Dev-only pills show `REAL DATA`
or `dev data` from `api/meta`; they aren't present in the built SPA.

## Node CLI and installation

`packages/cli/src/main.ts` uses `effect/cli`. Supported commands:

- `serve [--dir <store>]` -- foreground daemon, no browser launch.
- `backup create|list|prune [project] [--dir <store>]`.
- `import <project> --scope <scope> ... [--dir <store>] <legacy-backup>`.
- `push <project> <server> [--as <name>] [--replace] [--snapshot <file>]
  [--dir <store>]` and `pull <project> <server> [--as <name>] [--replace]
  [--dir <store>]` -- copy a whole project to or from a hosted server (see
  Copying a project between stores).
- `alias <project> <alias>` and `unalias <alias> [--dir <store>]` -- add or
  remove an alias in `directory.db` through `openDirectory`, beside a running
  server if there is one.
- `service install [--dir <store>]` and `service uninstall` -- the macOS
  LaunchAgent `dev.things.serve` (see below).
- `--help`, `--version` and command-specific help.

The project arguments of `dash`, `backup`, `import` and `push` take an alias,
or a name in any case: `resolveProjectName` resolves them through
`directory.db`, when it exists, by the rule the server resolves
`X-Things-Project` by. Pull resolves its destination the same way, and the
server resolves the hosted project it names. Backup, import, push, pull and
alias results are JSON lines on stdout, naming a project by its own name.
Operational failures print
messages on stderr and exit nonzero; parser/help output belongs to effect/cli.
There's no graph-command CLI or CLI prime surface.

serve uses `THINGS_WEB_PORT`, default 7720, and records `{pid, port}` in
`server.lock`. A running lock holder or held port stops a second launch with
an error. SIGINT/SIGTERM cleanly release owned resources and lock. It doesn't
handoff, silently succeed, restart another server or bind an ephemeral fallback.

`mise run compile` builds the SPA and compiles source with bun into one
executable per platform, with no checkout needed at runtime (`scripts/compile.ts`,
`scripts/embed.ts`). The version is a release tag's on a clean tree at the
tag's commit, else a dev build (`src/buildVersion.ts`). `src/primeFiles.ts` reads
`prime/` when it loads, so from source a prime edit shows up the next time the
CLI or a test starts; the compile replaces that module with one holding the
text. `dashboardAssets.ts` imports `@things/web/assets`, which the compile
builds in; from source with no build the import fails and the server goes
without assets.

The build also fixes the environment (`src/environment.ts`), which picks the
store when there's no `--dir`. A release build, or one compiled with
`--production` (binstall's), is production and defaults to `THINGS_DIR`, else
`~/.config/things`. Source and any other build are development and default to
the build checkout's `storage/dev`, ignoring `THINGS_DIR`. Source under vitest,
and any process a test starts, which inherits `VITEST`, is test and has no
default.

`mise run binstall`, on `main` only, calls `scripts/install-cli` for `~/bin`,
then restarts `dev.things.serve` when loaded. `dogfood` also refreshes the
Claude Code plugin, the pi things extension and the Codex integration through
`scripts/install-harnesses`, only for agents on PATH. It names absent agents
and skips their integration files; available agents' command errors stop the
task. Neither
task is a branch test. The installer compiles this machine's executable with `--production` and renames it over
`<bin>/things`. It accepts an explicit isolated bin path for scratch
verification, and refuses a symlink or a `things` that isn't an earlier
install. It doesn't install a supervisor or publish a package.

`service.ts` is the supervisor command. `service install` writes
`~/Library/LaunchAgents/dev.things.serve.plist`, whose `ProgramArguments` are
the executable's own path (`process.execPath`) and `serve`, with `RunAtLoad`,
`KeepAlive` and `~/Library/Logs/things-serve.log` for both streams. It sets
`THINGS_DIR` and `THINGS_WEB_PORT` in the plist only when the store or port
differs from the defaults. It then boots out the label from `gui/<uid>` when
`launchctl print` finds it loaded, and bootstraps the plist. `service
uninstall` boots it out the same way and removes the plist. Both refuse outside
production and off macOS. Tests pass the host (platform, environment, path,
home, uid, launchctl runner) in, so they run against a scratch home with
launchctl calls recorded.

## Backups and recovery

`backup.ts` uses `VACUUM INTO` through a read-only source connection to make
self-contained consistent snapshots while a server writes. Filename reasons
are `manual`, `periodic`, `premigrate` and `prepull`: `things push` takes a
`manual` one to send, and `things pull --replace` a `prepull` one of the rows
it replaces. Listing reads directories, not
databases. Per-project commands use `backups/<project>/`; list and prune still
find backups after the database is gone. Historical legacy backups stored as
files directly under `backups/` are ignored, never pruned by TS project policy.
The directory's backups are in `backups/@directory/`; no project's file name
has an `@`, so they're never listed as a project's. Every command and the
periodic check take in the directory when no project is named, and print its
backups with `directory: true` in place of `project`.
`backups/@hosted/<hosted project>/` holds the hosted rows each
`things push --replace` replaced, one project database per replace, named
`things-<UTC time>-replaced.db`. No backup command lists or prunes them.

Manual create snapshots then applies retention. serve checks at start and
every ten minutes: when the newest periodic snapshot is more than two hours
old or absent, it takes one, then prunes. Every reason but `prepull` shares
retention: keep every snapshot younger than 24 hours, then the newest per UTC
day while younger than 72 hours; delete the rest. Retention never deletes what
a replace saved: a `prepull` backup takes no part in it, neither deleted nor
the one kept for its day, and nothing prunes `backups/@hosted/`. Both stay
until someone deletes them.

A startup backup failure stops serve. A runtime failure is logged, retried on
the next check and exposed through `/_/status`, where the directory's entry has
`directory: true` in place of `project`, and on the dashboard: a project's in
its header and on the project list, the directory's on the project list. A
failed pre-migration backup
prevents that project from being migrated or served.

For recovery, stop the server and any supervisor that would restart it. Choose
a snapshot, keeping in mind that a `prepull` one holds the rows a pull
replaced, not the rows the project had after it. Replace only that project's
database, remove its old `-wal` and
`-shm` sidecars, then restart the authorized build. Sidecars belong to the old
database and mustn't accompany a replacement. There's no restore command;
exercise recovery on a scratch copy before changing real data.

## Legacy import

`importer.ts` reads a retired Go-store snapshot read-only; it refuses a basename
of `things.db`. This is compatibility for historical backups, not ongoing
sync or an importer for current TS project databases.

Repeated `--scope` selects live things carrying any named legacy scope, plus
unscoped descendants through `child_of`. Deleted things and unrelated roots
aren't selected. New rows take IDs after the destination project's counter,
with their old IDs preserved as `thing_oid`. Goals are numbered within plans;
comments and stamps are inserted in historical order. Legacy scopes and session
columns aren't copied. Existing imported IDs are skipped, even if later deleted,
so rerunning adds only unseen things and doesn't overwrite edits made in TS.

Edges with an end outside the imported/destination set are dropped and reported.
Whole-word old IDs, or unique prefixes of at least eight characters, in titles,
bodies, comments and goal text become `#N` when resolvable within the project;
others remain as written and are reported. Legacy `thing_oid` properties are
reported and omitted so they can't replace the actual alias. Imported cycles
are preserved and reported, not silently repaired.

Import writes selected rows in one transaction, and removes a newly created
destination database if it fails. It can run beside serve on the destination.
Use an isolated destination for verification; never rename a live database to
get around the snapshot-only boundary.

## Copying a project between stores

`things push` and `things pull` (`packages/cli/src/transfer.ts`) copy a whole
project between a local store and a hosted server. Every project row moves as
it is, ids kept, and nothing is merged. Aliases are the directory's, so they
stay behind. The copy takes the source project's own name unless `--as` names
it.

`packages/core/src/snapshot.ts` holds the reading and loading, for every host.
`readSnapshot` reads a project database into a `Snapshot`: the migrations the
database has run, each project table's rows, and SQLite's comment and stamp
sequences, so a copy never reuses a deleted row's id. `loadSnapshot` makes a migrated
database's rows the snapshot's in one transaction. `snapshotState` is a
SHA-256 over a snapshot's migrations, sequences and rows. All three run on
node:sqlite, bun:sqlite and Durable Object SQLite. A load is refused, writing
nothing, when the database has things and the load names no state to replace,
when the snapshot was taken at other migrations or has a table that isn't a
project's, and when its rows don't load or leave no usable id counter.

The Worker answers two routes from it, each through the project's `Project`
object (`exportSnapshot`, `importSnapshot`):

| Method and route | Response |
|---|---|
| `GET /_/export?project=<name>` | `{project, state, snapshot}`: the project's own name, its rows and their state |
| `POST /_/import` | takes `{project, snapshot, replace?}`, creates the project when it's new and answers `{project, imported}`, the row count per table |

One Workers RPC call carries the whole snapshot, so a project that serializes
to more than the RPC limit, 32 MiB, answers 413. So does an import whose
`Content-Length` is over 64 MiB, twice that, before its body is read. A refusal is
`{error, code, detail?}`; the header of `packages/worker/src/worker.ts` lists
each route's codes.

Push sends a `manual` backup it takes with `createBackups`, or the file
`--snapshot` names, read through a read-only connection. It never opens or
migrates the local project. A `--snapshot` file whose SQLite header says WAL
mode is refused as a live database: a project database is in WAL from the
first time a server or a command opens it, and `VACUUM INTO` writes a backup
in rollback-journal mode. A project database that pull or import has just
created, and nothing has opened, is still in rollback-journal mode and is
accepted like a backup: nothing is writing it. Pull loads
the export through `writeProject`: into a project's database in place, on a
connection of its own, so it works while serve has the database open, or
into a new database that is put in place complete.

A destination that has things is refused unless `--replace`. A replace saves
the destination's rows, then names the state of the rows it saved, and the
load replaces the rows only if the destination is still in that state. So a
write that lands between the save and the replace refuses the run, and the
save holds exactly the rows that were replaced.

- `push --replace` exports the hosted project and writes its rows as a
  project database under `backups/@hosted/<hosted project>/` (`saveHosted`).
  It reads the file back and compares its state with the export's before it
  sends the import. `push --snapshot <file> --replace` sends the file back.
- `pull --replace` backs the local project up with reason `prepull`
  (`saveProject`) and loads with that backup's state.

A save that itself fails or is interrupted removes its file
(`removingUnlessSaved`). After that `settlingSave` settles the file for both
commands, from how the replace says it left the destination's rows:
unchanged, because it was refused or never began, and the file is removed;
or unknown, because the request or the load failed, timed out, was
interrupted, or the server answered 200 with a body that isn't an import's
result, and the file is kept and the message says where it is.

Both ends must have run the same migrations. The refusal names the end that
is behind and what brings it up to date.

A server off loopback must be https. `signIn.ts` discovers the Worker's OAuth
metadata, registers a public client, and opens a browser for sign-in with
PKCE and a temporary loopback callback. Each request carries a bearer token
with the `things` scope and the server origin as its resource. No token is
stored, so every run signs in again. A loopback server (`cf dev`) needs no
sign-in. A request the server doesn't answer within ten minutes is given up
on, and a redirect isn't followed.

`packages/cli/test/transfer.test.ts` runs both commands against a loopback
stand-in for the server, `signIn.test.ts` runs the sign-in against a fake
OAuth server, and `tests/mcp/push-pull.test.ts` runs them against the Worker
under `cf dev`.

## Hosted deployment settings

Root `cloudflare.config.ts` declares the Worker. Its four required public
inputs are `THINGS_WORKER_NAME`, `THINGS_DOMAIN`, `GITHUB_CLIENT_ID` and `PEOPLE`
(a JSON array of `{name,email}`), from root gitignored `.env.cloudflare` or the
shell. Shell values win, including blanks, which fail validation. There are no
deployment defaults. `packages/worker/scripts/settings.ts` validates all four
without echoing values; the file rejects unsupported keys, including secrets.
Retired ignored Access JSON is no longer read. A workers.dev domain must be
the Worker's own URL, `<name>.<subdomain>.workers.dev`. Keep the Worker name
stable -- it owns the existing Durable Object namespaces.

`@cloudflare/workers-oauth-provider` 1.2.x serves authorization-server
discovery, DCR, CIMD, token exchange and refresh. The canonical protected
resource is the origin, so one grant covers `/mcp`, `/_/export` and
`/_/import`; metadata is available at `/.well-known/oauth-protected-resource` and
`/.well-known/oauth-protected-resource/mcp`. Missing, bad, expired or foreign
bearer tokens get a 401 challenge naming that metadata and the required
`things` scope. All three routes check the token's approved scope and return an
OAuth `insufficient_scope` challenge when `things` is missing. An authorization
request omitting `scope` is granted `things`. Dashboard cookies don't
authenticate those bearer routes.

A client is accepted only when its callback is on the user's own computer:
`http` or `https` on `localhost`, `127.0.0.1` or `::1`. Registration refuses any
other callback, and `/authorize` checks again, since a CIMD client never
registers; it answers with a page, never a redirect to the refused callback.
That is why `/authorize` shows no consent page and goes straight to GitHub.
Anyone can register a client and GitHub re-approves the deployment's one OAuth
app silently, so a remote callback could otherwise collect a person's code
without a click. MCP's security guidance asks for consent per client instead;
without it a local process can get a code unprompted, but it already runs as
the user. The library binds upstream state to the browser. The callback
exchanges the GitHub code with PKCE and fetches verified emails; no GitHub
token is kept. Dashboard writes retain `refuseWrite`'s cross-site guard.

For setup, secrets and deployment, follow the
[Cloudflare deployment guide](CLOUDFLARE.md).

`mise run worker-deploy -- --dry-run` only builds; it makes no account
requests or mutations. `--bootstrap --dry-run` builds the placeholder too.
`worker-deploy` takes no name argument. `scripts/deploy.ts` validates the inputs
and invokes root `cf deploy --mode deploy` or `--mode bootstrap`, passing only
validated deployment inputs from `THINGS_*`, not inherited dev/bootstrap flags.
Root cf commands require an explicit mode; no-mode calls fail closed. Local wrappers
select dev or test mode without loading the deployment env file; only the
worker-dev wrapper's explicit `THINGS_DEV_AI=1` selects dev-ai mode. Scratch
wrappers force test mode even with inherited deployment or AI inputs.
`cloudflare.config.ts` declares `OAUTH_KV` with `bindings.kv()`,
both secrets with `bindings.secret()`, and `global_fetch_strictly_public`
for CIMD. GitHub's token and email endpoints are public HTTPS fetches;
the Worker tests exercise them with that flag enabled. Workers AI uses its
binding, not global fetch.

Provisioning and secret behavior was checked against pinned cf
1.0.0-beta.12 source: `deploy-input` enables resource provisioning and
automatic creation without config writeback; the bundled `KVHandler`
inherits an existing binding, or creates a namespace; deploy sets
`keepSecrets: true`. A first real deploy refuses missing required secrets.
A version upload alone isn't a bootstrap: missing secrets become inherit
bindings, which can't be inherited from a nonexistent Worker. cf's body
parser reads `@/dev/stdin`, so secret JSON needn't be written to disk.

## Config and development stores

`config.json` is optional at store level. Missing means `{}`; it contains
`owner`, `models`, `hooks`, `harness` and `summaries`. Unknown keys are ignored, including
legacy `projects`; they neither create nor route projects. Invalid JSON or
invalid known field types fail decoding. Owner defaults to `$USER`; the Node
host's `Identity` gives it as the user part of every write, MCP and dashboard
alike. It's provenance, not authentication.

Model tiers are `small`, `standard` and `large`; hooks are `after_task` and
`after_run`. Harness overrides merge per key over global values. An explicit
empty string suppresses a global value. Unset models inherit the executor's
session model; unset hooks render no step. Only `claude-code`, `codex` and `pi` overrides
are accepted when execution topics validate config, and model IDs must fit on
one line. Hook prompts render verbatim inside their named tags. Project checks
remain mandatory regardless of hooks.

`data:seed` copies the newest recognized TS backup snapshot per project into
an isolated dev store. It opens no source database, copies no config or locks,
and records snapshot paths in a versioned `seeded-from` marker. A completed
seed is unchanged on repeat. It stages all copies before replacing a destination.
No snapshots is an error, not an empty successful seed.

`data:reset` replaces a marked seed but refuses while its lock names a running
process or can't be safely interpreted. Unmarked nonempty destinations aren't
deleted. Canonical path checks reject symlinks and overlap with the backup
source or live store. Default destination is `storage/dev`, source `THINGS_DIR`
or `~/.config/things`; explicit arguments support fully scratch verification.
Only the copied destination is opened by branch serve, so any migration or view
changes stay isolated.

See [AGENTS.md](../AGENTS.md) for commands and test conventions. Read specs from
the live MCP backlog; verify behavior and goal outcomes on dev or scratch data.
Never install a branch over the shared `~/bin/things`, restart live to inspect it,
or use live records as disposable fixtures.
