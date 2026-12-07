# Architecture

rotta is one Cloudflare Worker. Agents reach it over MCP at `/mcp`, people
reach the dashboard at `/`, and every request goes through Cloudflare Access
first. Behind the Worker, each project is a SQLite Durable Object and one more
Durable Object holds the directory of people and projects.

This page is a map of the code for someone about to change it. For what plans,
tasks, notes, and goals mean, read [How it works](how-it-works.md) first --
this page uses those terms without explaining them again.

Everything is TypeScript on [Effect](https://effect.website) 4. Services are
Effect `Context.Service`s provided by layers, and most functions return an
`Effect`. `effect` and every `@effect/*` package share one exact version, set
in the catalog in `pnpm-workspace.yaml`.

- **Overview:** [Packages](#packages) · [A request, start to finish](#a-request-start-to-finish)
- **Core & storage:** [Storage](#storage) · [Derived state: the frontier](#derived-state-the-frontier) · [Writes](#writes) · [Migrations](#migrations)
- **Surfaces:** [The MCP server](#the-mcp-server) · [Prime](#prime) · [The dashboard](#the-dashboard) · [Push and pull](#push-and-pull) · [Identity, config and stored sign-in](#identity-config-and-stored-sign-in) · [The relay and setup](#the-relay-and-setup)
- **Operations:** [Summaries](#summaries) · [Backups and restore](#backups-and-restore) · [Deploying and running locally](#deploying-and-running-locally) · [Packaging and releases](#packaging-and-releases)

## Packages

| Path                                                 | Package                     | What it owns                                                                                                       |
| ---------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `packages/core`                                      | `@rotta/core`               | The model: schema, migrations, SQL views, every operation, tool input and output schemas, snapshots, the directory |
| `packages/server`                                    | `@rotta/server`             | The HTTP app: routing, the MCP server, tool and prompt registration, prime rendering, the dashboard API            |
| `packages/worker`                                    | `@michaeldwan/rotta-worker` | The Cloudflare host: the Worker, the `Project` and `Directory` Durable Objects, backups, summaries, deploy config  |
| `packages/dashboard`                                 | `@rotta/dashboard`          | The dashboard, an Effect UI app built into a module of static files                                                |
| `packages/cli`                                       | `rotta`, `@michaeldwan/rotta-<os>-<cpu>` | The CLI, compiled into one binary per platform: `rotta push` and `rotta pull`, which copy a project between a Worker and local SQLite files; `rotta setup`, which connects a machine's agents; `rotta status` and `rotta doctor`, which inspect and repair setup; `rotta mcp`, the relay they run; `rotta identify`, `rotta config`, `rotta login` and `rotta logout` |
| `prime/`                                             |                             | The text agents read: MCP instructions and procedure topics, as Mustache templates                                 |
| `harness/claude-code`, `harness/codex`, `harness/pi`, `harness/antigravity` | `@michaeldwan/pi-rotta` (`harness/pi`) | Agent integrations: how each agent starts the relay, and the plan, execute and triage entry points |
| `tests/mcp`                                          |                             | Black-box MCP and HTTP suite against a prebuilt Worker                                                             |
| `tests/workerd`                                      |                             | The core's schema, directory and snapshots on Durable Object SQLite                                                |
| `examples/cloudflare`                                |                             | The reference deployment repo, depending on the worker package at the current release                              |

How they depend on each other:

```mermaid
graph LR
  worker --> server
  worker --> core
  worker --> dashboard
  server --> core
  cli --> server
  cli --> core
  dashboard -. schemas .-> core
```

`core` and `server` import no `node:` modules and nothing Cloudflare-specific.
They run on any SQLite `SqlClient` -- the Worker gives them Durable Object
SQLite through `@effect/sql-sqlite-do`, the CLI's binary gives them
`bun:sqlite` through `@effect/sql-sqlite-bun`, and the CLI run under Node and
the core's own tests give them `node:sqlite` through
`@effect/sql-sqlite-node`. A host provides
what the core needs as services: `SqlClient`, `IdCounter`
(`packages/core/src/IdCounter.ts`), `Caller` (who is making the request,
`Caller.ts`), and optionally a `SummaryGenerator` and a `CommitListener`.

The dashboard depends on the core only for the API's schemas
(`@rotta/core/dashboard/schema`), so the browser bundle decodes exactly what
the server encodes.

## A request, start to finish

```
agent or browser
      │
      ▼
Cloudflare Access           signs people in; agents sign in with OAuth
      │
      ▼
Worker fetch                packages/worker/src/index.ts
      │                     /_/health answered here, before auth
      │                     auth middleware → the user's email
      ▼
route()                     packages/worker/src/routing.ts
      ├── /_/me, /_/export, /_/import        answered by the Worker
      ├── /, /_/…, /mcp naming no known project ──► Directory object
      └── /mcp naming a project, /<project>/… ──► Project object "<project>"
                                                  │
                                                  ▼
                                      layerApp from @rotta/server
                                      over this project's SQLite
```

**Authentication.** `createWorker({ auth })` takes an `AuthMiddleware`
(`packages/server/src/Auth.ts`). Deployments use `access()`
(`packages/worker/src/access.ts`), which asks Access's execution context for
the verified identity and accepts the request only when it has a non-blank
email. The email, trimmed and lowercased, is the user. Anything else gets a 401. `noAuth` exists too, and `rottaWorker` warns when a deployment uses a
middleware that allows anonymous requests. For local development, a request
to a loopback host is the user named in `ROTTA_DEV_EMAIL`, and the deploy
config refuses to bind that variable.

**Routing.** `route()` registers the user in the directory on their first
request in each isolate, then dispatches by path. Before forwarding a request
it sets `X-Rotta-User` to the authenticated user, overwriting whatever the
client sent. For a project, it resolves the name the client used -- the
project's own name, an alias, or either in another case -- to the project's
own name through the `Directory` object, then calls
`Project.getByName(name)`. Durable Object names are exact strings, so this
resolution is what makes `Acme/Web` and `acme/web` reach the same object. An
MCP request naming a project the directory doesn't know goes to the
`Directory` object, whose server refuses each call with `unknown_project`;
only `create_project` creates a project.

**The two Durable Objects.** Both run the same app, `layerApp` from
`packages/server/src/router.ts`, built once per object by `appHandler` in
`packages/worker/src/app.ts`. They differ in the `Store` they hand it
(`packages/server/src/Store.ts`), the service that says which projects exist,
gives the app a project's database, and reaches the directory:

- `Directory` (`packages/worker/src/Directory.ts`) is a single object named
  `directory`. Its store has no project of its own. It serves the dashboard
  shell at `/`, the assets under `/_/assets/`, the project list at
  `/_/projects`, `/_/version` and `/_/status`, MCP for a request naming no
  project or one the directory doesn't have, and the redirect or 404 for a dashboard path that isn't a
  project's own name. It also answers RPC calls from the Worker and from each
  `Project` object: `resolveProject`, `listProjects`, `registerProject`,
  `unregisterProject` and `registerUser`.
- `Project` (`packages/worker/src/Project.ts`) is one object per project. Its
  store serves exactly that project from the object's own storage. It answers
  MCP, the project's dashboard pages and API, and the `api/changes`
  WebSocket, and it holds the export, import, backup, restore and summary
  code that touches the project's rows.

**Inside the app.** `layerApp` runs two guards on every request -- the write
guard and, when the host sets one, a `Host` check (the Worker doesn't) -- and
then routes:

- `/mcp` goes to the MCP server for the project in `X-Rotta-Project`
  (`headerProject` in `packages/server/src/project.ts`). Each project's
  server is built on first use and kept in an `RcMap` until it's been idle
  for five minutes. A request with no project header, or naming a project
  the directory doesn't have, gets the server whose operation tools refuse
  the call (`layerUnservedServer`). A header that isn't a usable project name
  gets a 400.
- `/_/version` and `/_/status` report the version. `/_/status` lists a
  host's periodic backups through the `Backups` service, which the Worker
  doesn't provide, so on Cloudflare it lists none.
- Everything else is the dashboard (`packages/server/src/dashboard.ts`).

## Storage

Each project is its own SQLite database: the storage of its `Project` object
on Cloudflare, or a file under `projects/` in a CLI store. The directory is a
separate database with its own migrations. All tables are `STRICT`,
timestamps are Unix milliseconds, and rows are soft-deleted with
`deleted_at` -- nothing undeletes them. The schema is in
`packages/core/src/schema/migrations/`, read in order.

**Things.** `things` holds every note, task and plan: type, status, title,
body, subtype, tags as a JSON array, and `content_digest`, which summaries
use. `properties` holds one JSON value per thing and key; a key naming a
`things` column is refused.

**Ids.** A thing's id is a plain integer from the `things` row of
`counters`. `IdCounter.layer` increments it inside the transaction that
inserts the thing, so a rolled-back insert gives its number back, and a
committed number is never handed out again, even after the thing is deleted.
Ids are per project -- two projects both have a thing 12. Comments and stamps
use SQLite `AUTOINCREMENT` ids.

**Edges.** `edges` is keyed by source, target and type. The types are
`child_of`, `blocks`, `relates_to`, `duplicate_of` and `supersedes`. For
`child_of` the source is the child and the target the parent; for `blocks`
the source is the blocker. A thing can have several `child_of` parents.

**Goals and stamps.** A goal belongs to a plan and is numbered from 1 within
it; a removed goal's number isn't reused, and `position` is the display
order. Each goal stores `content_digest`, the first 128 bits of SHA-256 over
its outcome and verification joined by a NUL byte (`contentDigest` in
`packages/core/src/contentDigest.ts`). A stamp is an append-only verdict on
one goal -- `approved`, `rejected`, `achieved` or `unmet` -- with a
description and `bound_digest`, the goal's digest when the stamp was written.
The latest stamp is the one with the highest id. The `goals_current` view
reads a goal whose digest no longer matches its latest stamp's as declared,
which is how editing a goal's text voids its approval and putting the text
back restores it. An `unmet` stamp is the exception: it never approves
anything, so under one the view compares the goal with the latest stamp that
isn't `unmet`. The goal reads approved when that stamp is `approved` or
`achieved` and its digest matches, and declared otherwise. SHA-256 is written in plain JavaScript there so the digest
is computed synchronously inside the write transaction.

**Comments and history.** `comments` holds each comment's body, and for a
comment written by a status change, `from_status` and `to_status`. A thing's
history is those status comments, its goals' stamps, and the `created_by`,
`updated_by` and `deleted_by` columns on every row.

**Actors.** Every writer column points at a row of `actors`: one distinct
combination of user, host, agent, model and session, with at least one set.
`recordActor` in `packages/core/src/model/actors.ts` finds or adds the row
inside the write that records it.

**Claims.** `claims` holds at most one claim per thing: the token, who
claimed it and when, and `expires_at`. A claim is a 30-minute lease
(`CLAIM_LEASE_MS` in `packages/core/src/model/claims.ts`) that any call
carrying its token renews. An expired claim counts for nothing and stays as a
row until another token takes the thing. Tokens are compared on re-claim and
release and never returned by a read.

**Summaries.** `summaries` holds a thing's generated summary and the digest
of the contents it was made from. `summary_attempts` records failures and
when to retry. Both are covered under [Summaries](#summaries).

**The directory.** `users`, `projects` and `aliases`
(`packages/core/src/directory/migrations/0001_directory.ts`). Project names
and aliases share one namespace and compare ignoring case. A name is one or
more `/`-separated segments of letters, digits, `.`, `_` and `-`, and no
segment can be empty, `.`, `..`, `_` or `-` (`projectNameError` in
`packages/core/src/projectName.ts`) -- `_` and `-` are kept for routes. The
Worker resolves aliases everywhere a project is named, but has no route that
adds one: the core's `addAlias`, `removeAlias` and `renameProject` are only
called from tests today.

## Derived state: the frontier

A thing's frontier and its reasons are computed by SQL views over the
tables, defined in `packages/core/src/schema/views.ts`:

- `things_live`, `edges_live` -- rows that aren't deleted.
- `goals_current` -- each live goal with its state, from its latest stamp and
  digest.
- `ancestor_blockers` -- open blockers inherited down a `child_of` subtree.
- `unapproved_ancestors` -- open plans above a thing with an unapproved goal
  or no goals.
- `things_frontier` -- one row per live thing: `blocked`, `reviewable` or
  `ready` for an open task or plan, its status otherwise.
- `frontier_reasons_related`, `frontier_reasons_goals`, `frontier_reasons` --
  why a blocked thing is blocked, and for a reviewable plan, its open
  descendants (`open_descendant`). The reason types are listed in
  `FrontierReasonType` in `packages/core/src/tools/outputs.ts`.
- `summary_state`, `summary_queue` -- which summaries are current and which
  things need one.

A thing's frontier depends on blockers, parents, children and goal stamps
anywhere in its tree. Storing it would mean finding and updating every
dependent row on each write. As views, every read computes the current answer
from the rows, and writes don't maintain anything.

The views are persistent because Durable Object SQLite has no temporary
views. `syncViews` compares each stored definition with the one in
`views.ts` and recreates them all when any differ; `migrate` runs it every
time it opens a database. So changing a derivation is an edit to `views.ts`,
with no migration.

Durable Object SQLite allows at most five terms in one compound `SELECT`.
That's why the reasons are split across three views. Keep every `UNION`
chain at five terms or fewer -- `tests/workerd` creates the views on Durable
Object SQLite and queries them, and catches a chain that's too long.

## Writes

Every write runs inside `writeTransaction` in
`packages/core/src/model/transaction.ts`. It opens a SQL transaction, runs the
write, checks two type invariants against the final state, brings content
digests up to date, and commits. A write nested inside another joins the
outer one, and the checks run once, when the outermost finishes.

The two invariants:

1. Only a plan has live goals (`goals_require_plan`).
2. An open task has a live, open parent that's a plan or a task
   (`task_parent_required`).

They're checked against the final state so that a compound write can pass
through a state that breaks one. `apply` (`apply` in
`packages/core/src/operations/writes.ts`) runs a list of ops in one
`writeTransaction`, so an agent can turn a note into a task and move it under
a plan in one call. A `create` op can name itself with a `$name` that later
ops use as an id. A refused op rolls back the whole apply, and the refusal
names the op by its index.

The close gates live in `setStatus` in
`packages/core/src/operations/mutations.ts`. Done is refused while anything
under the thing is open (`open_descendants`), except that a task can close
over open notes. A plan closes done only with at least one goal and every
goal achieved (`unachieved_goals`). Canceling cascades to the open tasks and
plans underneath and leaves notes open. A close with `reparent_notes_to`
moves open notes out of the way first, in the same transaction.

**Who made a write.** Each request carries a `Caller` with an actor, and
every row the write touches records it. The parts come from different
places:

- **user** -- the email Access verified. The Worker puts it in
  `X-Rotta-User`, and the app's `Identity` service
  (`packages/server/src/Identity.ts`, provided in
  `packages/worker/src/app.ts`) reads it back.
- **agent** -- the MCP client's `clientInfo.name`, without its version, with
  `codex-mcp-client` recorded as `codex` and `antigravity-client` recorded as
  `antigravity` (`agentOfClient` in `packages/core/src/Actor.ts`). Dashboard
  writes record agent `web`.
- **host, session, model** -- the `X-Rotta-Host`, `X-Rotta-Session` and
  `X-Rotta-Model` headers the relay sends. Codex gives the relay no session
  or model, so without those headers they come from the
  `x-codex-turn-metadata` `_meta` on each tool call, which the relay
  forwards.

`actorOf` in `packages/server/src/mcp.ts` puts the MCP parts together on every
request, since a 2026-07-28 request has no `initialize` to remember them from.

**After the commit.** When the outermost transaction commits it runs the
host's `CommitListener`. The `Project` object's listener bumps the data
version, pushes it to open dashboards, and schedules a summaries pass.

## The MCP server

Each tool is defined once, in the core. `tools` in
`packages/core/src/operations/index.ts` gives each its name, title,
description, whether it's read-only or destructive, and its input and output
schemas (`packages/core/src/tools/inputs.ts` and `outputs.ts`). `operations`
in the same file maps each name to its Effect program.

`packages/server/src/tools.ts` turns those into an Effect `Toolkit` and
handlers. A read runs through `ProjectDatabase.read`, and a write through
`ProjectDatabase.write` (`packages/server/src/ProjectDatabase.ts`). `ready`
counts as a read even though it renews claims.

**Choosing a project.** The request's `X-Rotta-Project` header picks the
project a call runs in. Every tool but `prime`, `projects` and
`create_project` also takes an optional `project` argument, which a local
relay sends as the header; the server refuses a call whose argument names a
different project from the header (an alias of the same project is fine).
`projects` lists the directory's projects. `create_project` is the only way a
project starts: it registers the project in the directory and creates its
database (`Store.createProject`; on the Worker, `Project.create` in the
project's own object). A write never creates a project.

A project registered without a database (one whose creation failed after
registering, say) reads as empty: a read runs on the object's storage
migrated inside a transaction that's then rolled back, so it leaves nothing
behind. A write is tried that way first, so a refused write creates nothing;
if it succeeds there, the object's storage is migrated for real and the write
runs again.

`registerToolkit` in `packages/server/src/mcp.ts` publishes the tools. It
stands in for Effect's `McpServer.registerToolkit` to control exactly what the
model reads:

- Input and output JSON Schemas are closed (`additionalProperties: false`),
  and a field the schema doesn't name is refused.
- A result goes out as `structuredContent` and as the same JSON in a text
  block. `prime` is marked `TextResult`, so its result is text only with no
  output schema.
- A refusal is one JSON object with `code`, `message` and the fields that
  locate it, in an `isError` result. The codes and their fields are the
  core's (`packages/core/src/errors.ts`). Input that fails the schema is a
  `validation` refusal listing each problem by path. Anything unexpected is
  `internal` and logged.
- Results and refusals are encoded strictly: a key the schema doesn't name is
  an internal error, so an output that drifts from its schema fails loudly.

**Protocol revisions.** The server speaks MCP `2026-07-28` and `2025-11-25`
(`protocols` in `mcp.ts`). The newer one is stateless and discovers the
server with `server/discover`; the older one opens a session with
`initialize`. The server doesn't let a client end a session. Instructions are
rendered on each `initialize` and `server/discover` by a middleware in
`layerMcp`, from the request, so one server can describe the project each
request names.

**The server for no project.** An MCP request naming no project, or a project
the directory doesn't have, gets `layerUnservedServer`. It lists every tool,
so a client sees the same tools whatever it names. `prime`, `projects` and
`create_project` work there; every other tool is refused with `no_project`
or with `unknown_project` and the projects there are. Its instructions are
the header with `prime/partials/no-project.md` as the context, or the
header naming the missing project `(unknown)`.

**Prompts.** Each project's server also registers three MCP prompts --
`planning`, `triage`, and `execute` with an `ids` argument -- each returning
its prime topic rendered for the caller (`registerPrompts` in `mcp.ts`).

`tests/mcp/protocol.test.ts` covers both revisions end to end.

## Prime

Prime is the text agents read: the server's instructions and the procedure
topics behind `prime` and the prompts. It all lives in `prime/` as Mustache
templates:

- `header.md` -- the instructions, followed by a "Current context" block
  naming the project.
- `<topic>.md` for each topic: `planning`, `implementing`, `executing`,
  `goal-verification`, `delivery-review`, `triage` and `reference` (the list
  is `primeTopics` in `packages/core/src/tools/inputs.ts`).
- `<topic>.<harness>.md` -- an optional fragment appended for one harness.
  Today there are `executing.claude-code.md`, `executing.pi.md` and
  `executing.antigravity.md`.
- `partials/` -- `claims.md`, included by the header and the `reference`
  topic; `footer.md`, appended to every topic; `no-project.md`.

`renderTopic` in `packages/server/src/prime.ts` picks the harness from the
client's `clientInfo` (`claude-code`, `codex`, `pi` or `antigravity`,
anything else renders the neutral text) and the deployment's config from `Store.config`. The
config, `models` and per-harness overrides of them, comes from the
deployment's `config` option and reaches the Worker as the `ROTTA_CONFIG`
text binding; it fills the model tiers into `executing`. The `after_task` and
`after_run` hooks are the session's, not the server's: a relay resolves them
from the user's local config and sends them as JSON in the `X-Rotta-Hooks`
request header (`parseHooks`), and they fill `implementing` and `executing`.
The planning topic names the harness's question tool. Rendering doesn't
HTML-escape.

The Worker can't read files, so `packages/worker/scripts/primeModule.ts`
writes every `.md` under `prime/` into `packages/worker/src/prime.generated.ts`
(ignored by git), along with the version the Worker reports: the package's
version and the checkout's short commit, such as `2026.10.1 (c130f9d)`. Every
typecheck and test of the Worker, and the dev loop, runs it first. The
published package embeds the same text with the bare release version instead
(see [Packaging and releases](#packaging-and-releases)).

Prime ships to every project that uses rotta, so it never points at this
repo's docs. `packages/server/test/primeContent.test.ts` pins the
instructions under Claude Code's 2048-character limit and checks the topics,
the header's index and tool coverage; `prime.test.ts` renders every topic for
every harness with config set and unset.

## Summaries

A thing with a body gets a short generated summary, shown in lists and to
agents reading the things above their task.

Whether a summary is current comes from digests. `things.content_digest` is a
digest of the title, the body and the live goal outcomes, kept up to date by
`writeTransaction`. A `summaries` row stores the digest it was made from, so
it goes stale on the next write that changes those contents. The
`summary_queue` view lists live things with a body and no current summary.

On Cloudflare, the `Project` object drives the queue with a Durable Object
alarm. Each commit sets the alarm for two seconds out, unless one is already
set sooner, so a burst of writes gets one pass. `alarm()` runs
`generateQueuedSummaries` (`packages/core/src/SummaryGenerator.ts`) for at
most `summaryBatchSize` (six) summaries, `summaryConcurrency` (three) at a time, then sets another alarm if more are
queued. Saving summaries isn't a commit, so the pass pushes the new data
version to open pages itself.

The generator is Workers AI (`packages/worker/src/summaries.ts`), through
the `AI` binding and `SUMMARY_MODEL` (recorded as `workers-ai:<model>`).
Truncated or oversized replies fail and record exponential backoff in
`summary_attempts`. Without an `AI` binding or model, nothing is summarized,
which is the default under `mise run worker-dev` unless `ROTTA_DEV_AI=1` is set.

## Migrations

Project migrations are numbered modules in
`packages/core/src/schema/migrations/`, each with a default export that
applies it, listed in `index.ts`. The directory's are in
`packages/core/src/directory/migrations/`. Effect's `Migrator` records what's
run in `effect_sql_migrations`.

To change the schema, add the next-numbered module and list it. Never edit a
migration that's shipped: deployed databases have already run it and won't
run it again. A migration writes out any rule or constant it depends on
rather than importing it from the core, so it keeps doing what it did if that
code changes later -- see `0002_claim_expiry.ts` and `0004_actors.ts`.

`makeDatabaseMigrate` in `packages/core/src/schema/migrate.ts` checks a
database before migrating it and refuses one that records a migration newer
than this build's (`DatabaseTooNewError`), one this build doesn't have
(`UnknownMigrationError`), or one with a gap (`SkippedMigrationError`). Then,
in one transaction, it drops the views, runs the pending migrations, and
recreates the views -- SQLite re-checks views when a table is renamed, so a
migration that rebuilds a table would fail with them in place.

Migrations run on first open. A `Project` object migrates its storage the
first time it opens the project after a deploy, and keeps the migrated
connection for its lifetime. The `Directory` object migrates in its
constructor, before it takes any call. They only go forward: rolling the
Worker back to an older version doesn't undo a migration, and the older code
refuses the newer database.

## Backups and restore

Backups go to the R2 bucket bound as `BACKUPS`, as JSON snapshots (the
format is under [push and pull](#push-and-pull)). The code is in
`packages/worker/src/backups.ts` and `backupStorage.ts`.

- **Nightly.** A cron trigger at `0 3 * * *` runs `scheduledBackup`, which
  saves the directory and every project the directory lists, then deletes
  every object under `backups/` that's 30 days old or older. Each project is
  read as it is on disk, without migrating it. One project failing doesn't
  stop the others; the run logs `backup failed` for each and fails at the
  end.
- **Before a migration.** Both objects pass a `beforeMigrating` hook to
  `makeMigrate` that saves a `-premigrate-` snapshot before running pending
  migrations on a database that already exists. If the save fails, the
  migration doesn't run.
- **Restore.** `BackupAdmin` is a named Worker entrypoint, reachable only
  through a service binding from another Worker on the account.
  `restoreProject(project, key)` takes the project's own name and a key under
  that project's prefix. The `Project` object checks the backup, requires the
  project to be at this build's migrations, saves a `-prerestore-` snapshot,
  and replaces the rows -- refusing if anything was written while it saved.
  [Cloudflare](cloudflare.md#restore-a-project) has the steps.

Keys are `backups/directory/<time>-scheduled.json` and
`backups/projects/<url-encoded name>/<time>-<reason>.json`.

## The dashboard

`packages/dashboard` is an Effect UI app built with Vite. Its README describes
its layout, its tests and how the Effect UI snapshot is pinned -- Effect UI
installs from pkg.pr.new snapshots, all pinned to one upstream commit.

**Build.** `vite build` writes the site to `dist/site`, then
`scripts/assetsModule.ts` writes `dist/assets.js`, the
`@rotta/dashboard/assets` module: every built file's bytes by its path.
The Worker imports that module and serves it through `DashboardAssets` --
`index.html` for every page, and assets under `/_/assets/`. The published
worker package bundles the module as it was built at pack time. The dev loop
builds it from source first (`mise run web-build`), and a deployment repo that
depends on a checkout instead of the package rebuilds it on every `cf` build
(`packages/worker/src/linkedConfig.ts`, `scripts/buildHost.ts`).

**Reads.** A project's API is under `/<project>/-/api/`: `things` (every
live thing as a list row), `things/<id>` (one thing with its body, comments,
ancestors and goals with their stamps), `search`, `version` and `meta`. The
project list at `/_/projects` comes from the `Directory` object, which asks
each project's object for its counts and last change (`Project.activity()`).
The request and response shapes are in
`packages/core/src/dashboard/schema.ts`, and the reads and writes behind them
in `packages/core/src/dashboard/`.

**Writes.** `POST` routes create things, move them, turn notes into tasks,
close, reopen, approve goals, comment and release claims. Each is recorded as
agent `web` and the signed-in user. A write over things the page has seen
sends the status it saw for each as `from`, and gets a 409 `conflict`,
writing nothing, when one has changed. A batch is all or nothing. The full
route list is at the top of `packages/server/src/dashboard.ts`.

**Live updates.** `/<project>/-/api/changes` is a WebSocket the `Project`
object answers itself, before the app (`#acceptChanges`). It's accepted with
the hibernation API, so an open page costs nothing while nothing changes. The
object sends `{"data_version": n}` on connect and after every commit and
every summaries pass that saved something; the page refetches when the
number moves. The version starts at `Date.now()` when the object starts, so a
restarted object never repeats one a page has seen. The page reconnects with
backoff, and after three failed attempts in a row it also polls
`api/version` until a socket opens (`packages/dashboard/src/domain/Changes.ts`).

**Cross-site protection.** Access sits in front of everything. On top of
that, `refuseWrite` in `packages/server/src/guard.ts` refuses any write a
browser sends from another site -- by `Sec-Fetch-Site`, or `Origin` when
that's missing -- with a 403, and any write whose body isn't JSON with a 415.
A form can't send JSON cross-site without a preflight the server never
answers. WebSockets aren't covered by CORS, so `#acceptChanges` applies the
same cross-site check to the upgrade. The Worker runs `refuseWrite` itself
for `/_/me`, `/_/export` and `/_/import`.

## Push and pull

`packages/cli` is the CLI, compiled into the `rotta` binary (see
[Packaging and releases](#packaging-and-releases)) and run from a checkout as
`bin/rotta-dev`. `push`
copies a project from a local store to a Worker, and `pull` copies one back. [Cloudflare](cloudflare.md#move-a-project-in-or-out)
covers using them.

A local store is a directory of SQLite files, opened through
`packages/cli/src/platform.ts`: `@effect/sql-sqlite-node` under Node, and
`@effect/sql-sqlite-bun` in the binary. On macOS, Bun's SQLite is the
system's. The same module gives the CLI its Effect platform services and
`runMain`, from `@effect/platform-node` or `@effect/platform-bun`. A store
holds `directory.db`, `projects/<project>.db` with each `/` in the name
written as `+`, and backups under `backups/`.
Without `--dir`, the store is the checkout's `storage/dev`
(`packages/cli/src/environment.ts`); the binary has no default and refuses.
Opening an
existing database migrates it, so point `--dir` only at a scratch or dev
store.

Both commands move a **snapshot** (`packages/core/src/snapshot.ts`): every
project row with its ids, plus the migrations the source has run and its
`AUTOINCREMENT` sequences, so a copy never reuses a deleted comment's or
stamp's id.

```
{ migrations: [[id, name], …],
  sequences:  [[table, highest id handed out], …],
  tables:     { <table>: { columns: [name, …], rows: [[value, …], …] } } }
```

A BLOB is `{"$base64": "…"}`. Views aren't data and aren't included, and
aliases live in the directory, so they stay behind.

On the Worker side, `GET /_/export?project=` and `POST /_/import` in
`packages/worker/src/routing.ts` hand the snapshot to the project's object
(`exportSnapshot` and `importSnapshot`). Both ends must be at the same
migrations; the refusal says which end is behind. A destination with things
is refused unless the run is a replace. An export also returns a `state`,
a hash identifying exactly the rows it read, and a replacing import names
that state and is refused if the rows have changed since. That's how the CLI
can save the destination's rows before replacing them and know the save holds
what it replaced. One RPC call carries the whole snapshot, so a project over
Workers RPC's 32 MiB limit gets a 413.

For a server off loopback, each run signs in through the browser with OAuth
and PKCE against Access, using the MCP SDK's client auth
(`packages/cli/src/signIn.ts`), and keeps the token in memory for that run.
A loopback server needs no sign-in, so the commands work against
`mise run worker-dev`.

## Identity, config and stored sign-in

`rotta identify` (`packages/cli/src/identify.ts`) works out, for a
directory, the server URL, the project, the host, the harness with its
session and model, and the hooks. It reads only the environment, git, the
process table and the config file, so it works offline. The relay calls
`identify` in-process with the harness it was registered for.

The config file (`packages/cli/src/config.ts`) is
`$XDG_CONFIG_HOME/rotta/config.json`, else `~/.config/rotta/config.json`. It
holds a `url`, `hooks`, per-harness `harness.<name>.hooks`, and `paths`
rules by directory, each with an optional `url`, `project` and `hooks`. The
longest matching rule wins, per key. `ROTTA_MCP_URL` and `ROTTA_PROJECT`
beat the file. A project comes from `ROTTA_PROJECT`, then a `paths` rule,
then `git config rotta.project`, then the `origin` repository's name. Hooks
merge per key: the global ones, then the harness's, then each matching
`paths` rule's from the broadest to the most specific. `rotta config set`
and `rotta config unset` edit the file.

`rotta login` signs in through the browser as push and pull do, registering
for a refresh token, and stores the sign-in by server origin in
`credentials.json` beside the config file, mode 0600
(`packages/cli/src/credentials.ts`). `authorize` returns the stored access
token, refreshing it when it has expired. Access rotates the refresh token
on every refresh, and several relays can find a token expired at once, so
a refresh holds a lock directory, `credentials.json.lock`, and reads the
file again after taking it. `rotta logout` removes the entry.

## The relay and setup

`rotta mcp` (`packages/cli/src/relay.ts`) is the MCP server every agent
integration runs: a stdio server the agent starts in the session's
directory. For each request it calls `identify` again, so a config, sign-in
or git change applies to the next call. Requests are handled concurrently,
and `identify` runs git as a child process, so a slow git holds up only the
request it resolves. It sends each `tools/call` and
`prompts/get` to the server as one stateless `2026-07-28` request
(`upstream.ts`), with `X-Rotta-Project` set from the call's `project`
argument or else the directory's project, the host, session and model
headers, the resolved hooks as `X-Rotta-Hooks`, and the stored sign-in as a
bearer token, refreshed once when the server refuses it. `initialize` answers
with the server's instructions and a context block naming the session's
project and server, or what's missing and how to fix it. `tools/list` and
`prompts/list` are the server's, or, when it can't be reached, the
definitions built into the CLI (`listTools` and `promptList` from
`@rotta/server`), so a session never loses its tools. After listing those,
the relay asks the server again every 30 seconds and, once it answers, sends
`list_changed`, since a client checks results against the output schemas it
listed and a server of another version may have different ones. Each failure the relay
meets comes back as the call's result, with a `code` and a `fix`.

`rotta setup` (`packages/cli/src/setup.ts`) saves the server URL, signs in,
runs one adapter per harness, and records the command that starts the relay.
The record (`RelayRecord` in `config.ts`) is a `command`, an absolute path,
and optional `args` that come before `mcp`. `runningCli` tells how the CLI
runs. In the compiled binary, a module's URL starts with `file:///$bunfs/`,
so setup copies `process.execPath` to the path `installedBinary` gives,
`$XDG_DATA_HOME/rotta/bin/rotta` else `~/.local/share/rotta/bin/rotta`,
through a temporary file renamed into place, and records that path alone. It
skips the copy when it's running from there or the bytes there are the same.
Run from a checkout under Node, it records Node, through a link that outlasts
upgrades when there is one (`lastingPath`), with the script as the one
argument, and copies nothing. `recordRelay` writes the record as the config file's `relay` and as
`command=` and `arg=` lines in the `relay` file beside it, for a launcher
that can't read JSON. An adapter (`packages/cli/src/harnesses/adapter.ts`,
listed in `harnesses/index.ts`) detects its harness, registers
`<command> [<args>...] mcp --harness <name>` with it (`relayCommand`),
installs its skills or commands, and can remove both. `--from <checkout>`
installs from a checkout's `harness/` instead of the published integrations.
An adapter with an integration of its own also reads its installed version
(`installedVersion`), which `src/integrationVersion.ts` compares with the
CLI's release (`packedVersion`). Setup records the relay last, and keeps the
record it found while an integration's version differs, since an
integration of another release may not read this one's record.
A new harness also needs an entry in `identify.ts`'s `harnesses` table, for its
session and model variables and process detection, which the relay reads.

- **Claude Code** (`harnesses/claude-code.ts`): the plugin's `.mcp.json` runs
  `harness/claude-code/scripts/relay`, a POSIX shell script that reads the
  `relay` file and execs the command and arguments. When the command, or an
  argument that's an absolute path, is gone, it execs the `rotta` on `PATH`.
  When there's no record, an older release's record, or no `rotta` on `PATH`
  to fall back on, it answers as a stand-in MCP server with no tools, whose
  instructions say what's wrong. Setup installs the plugin from the `rotta`
  marketplace.
- **Codex** (`harnesses/codex.ts`): a plugin's `.mcp.json` can't name a file
  in the plugin, so setup registers the relay with `codex mcp add`, and the
  plugin carries only the skills. `harness/codex/README.md` records what
  Codex gives a stdio server.
- **pi** (`harnesses/pi.ts`): the extension (`harness/pi/index.ts`) reads the
  record from the config file (`recordedRelay`) and registers the relay with
  pi's session and model in its environment, again on each model change. It
  has no fallback: without a record it can run, it registers nothing and
  warns once.
- **Antigravity** (`harnesses/antigravity.ts`): Antigravity starts a plugin's
  MCP server in the plugin's own directory rather than the workspace, so setup
  registers the relay with `agy mcp add` and installs the skills-only plugin
  (`harness/antigravity`) with `agy plugin install`. The relay also follows
  Antigravity's MCP `roots/list` so multi-workspace ACP sessions resolve their
  active workspace. `harness/antigravity/README.md` records what Antigravity
  gives a stdio server.
- **generic** (`harnesses/generic.ts`): prints a stdio entry for any other
  agent and installs the skills into `--skills-dir`.

## The CLI's help and output

`packages/cli/src/main.ts` defines the commands with effect/cli. `help.ts`
keeps the built-in `--help`, `--version` and `--completions` flags, dropping
`--wizard` and `--log-level`, and lays out help: a command's subcommands by
group (SET UP and PROJECTS at the top level), its flags and examples. Every
description there is a few words; the detail is in
[Connect agents](connect-agents.md). `identify` and `mcp` are unlisted.

A command's result goes through `printResult` (`output.ts`): JSON with the
global `--json` flag, or when `detectHarness` (`identify.ts`) finds Claude
Code, Codex, pi or Antigravity running the command, else the readable text `readable.ts`
makes of the same result. `--no-json` forces text. The decision never looks
at whether stdout is a terminal. `identify` prints JSON always. Setup's
readable report takes a short `summary` and a failure's `fix` from each
adapter's step results, and an adapter's `next` for what to do afterwards.

`rotta status` (`status.ts`) runs read-only checks: the server, with one
`projects` call and `GET /_/me`; the stored sign-in, sent only while it
hasn't expired, never renewed; the directory's project; the relay record;
and each adapter's `installedVersion`. `inspect` returns the report with what
the checks read. `rotta doctor` (`doctor.ts`) runs `inspect`, adds its own
checks, and pairs each problem it can fix with an Effect that reruns one of
setup's steps or makes `credentials.json` mode 600. It applies them with
`--fix`, asks before each at a terminal, and checks again afterwards.

## Deploying and running locally

A deployment is a small repo outside this one that depends on
`@michaeldwan/rotta-worker` at a release version. `examples/cloudflare` is
the reference copy, and [Cloudflare](cloudflare.md) gives its files:
`worker.ts` calls `createWorker(options)` and exports `Project`, `Directory`
and `BackupAdmin`, and `cloudflare.config.ts` calls
`rottaWorker(options, "./worker.ts")`
(`packages/worker/src/config.ts`). That config declares both Durable Objects
with SQLite storage, the `BACKUPS` R2 binding, `ROTTA_CONFIG`, the nightly
cron and, in `--mode deploy` or `--mode dev-ai`, Workers AI. Keep the Durable
Object class names and storage type the same across deployments -- they're
how a deploy finds its existing data.

Locally, `mise run worker-dev` runs `packages/worker` under `cf dev` on
loopback, with its own config in `packages/worker/cloudflare.config.ts` and
generated sample data. `mise run web-dev` adds Vite with hot reload in front
of it for dashboard work. See [CONTRIBUTING](../CONTRIBUTING.md) for the
loops and checks.

## Packaging and releases

**The CLI's binary.** `mise run cli-build` (`scripts/build-cli.ts`) compiles
`packages/cli/src/main.ts` with Bun, pinned in `mise.toml`, into single-file
binaries named `rotta-<os>-<cpu>`. It builds one for each platform in
`scripts/platforms.ts`: darwin-arm64, darwin-x64, linux-x64 and linux-arm64.
It writes their `SHA256SUMS` beside them. `--host` builds only this
machine's, and `--sign` gives the darwin binaries a fresh ad-hoc signature
with macOS's `codesign`. The build changes three modules as it bundles them:

- `src/packed.ts` gets the CLI package's version, which `rotta --version`
  prints and which makes `--dir` required.
- `src/bundledSkills.ts` gets the skills `rotta setup generic` installs.
- `src/platform.ts` becomes `src/platformBun.ts`, which opens databases
  with `@effect/sql-sqlite-bun` and takes its services and `runMain` from
  `@effect/platform-bun`. The build fails if anything else imports
  `@effect/sql-sqlite-node` or `@effect/platform-node`.

The binaries don't load `.env` or `bunfig.toml` from the directory they run
in, since the relay runs in every project a harness opens. The x64 binaries
use Bun's baseline runtime, for CPUs without AVX2.

These packages publish to npm at one shared `YYYY.M.N` version:

- **`@michaeldwan/rotta-<os>-<cpu>`**: four platform packages, each holding
  one binary at `bin/rotta` and limited to its platform by `os` and `cpu`.
  They have no directory in the repo. `scripts/pack.ts` writes their
  manifests and READMEs at the CLI package's version and packs them with
  `npm pack`, since pnpm's pack drops the binary's executable bit.
- **`rotta`** (`packages/cli`): ships no code of its own. Its `bin` is
  `bin/rotta`, a `#!/bin/sh` script that finds the platform package npm or
  pnpm installed with it and execs its binary. It looks in the package's own
  `node_modules`, as in npm's global layout, and beside the package, as in
  npm's local layout and pnpm's. On an Apple silicon Mac it falls back to the
  darwin-x64 binary, which Rosetta runs. With no binary installed, it names
  the other install routes. `.pnpmfile.mjs` gives the packed manifest its
  optional dependencies, the four platform packages at its version.
- **`@michaeldwan/rotta-worker`** (`packages/worker`): `tsdown.config.ts`
  emits `.`, `./access`, and `./config` with declarations, bundling
  `@rotta/core`, `@rotta/server`, the built dashboard assets, and the prime
  text with the bare release version. `cf` is a peer dependency. Inside the
  workspace, `exports` point at source files and `./config` resolves to
  `src/linkedConfig.ts` (which rebuilds the dashboard and prime on every `cf`
  build).
- **`@michaeldwan/pi-rotta`** (`harness/pi`): published as-is.

`@rotta/core`, `@rotta/server`, and `@rotta/dashboard` stay private. The Claude
Code and Codex plugins install directly from GitHub via
`.claude-plugin/marketplace.json` and `.agents/plugins/marketplace.json`.
`rotta setup` installs them, and pi's extension from npm.

`scripts/pack.ts` (`mise run pack`) builds the binaries, or packs the ones
in `--binaries <dir>`, and packs every package, the platform packages into
`platforms/`. It resolves `catalog:`/`workspace:` versions and rejects
tarballs leaking workspace, catalog, link, file, or `pkg.pr.new` specifiers,
and a `rotta` manifest whose optional dependencies aren't the platform
packages at its version. `scripts/publish.ts` (`mise run publish`) publishes
each package after the ones it depends on, so the platform packages go
before `rotta`.

A release tag runs `.github/workflows/release.yml`. Its CI checks build the
binaries on a macOS runner with `mise run cli-build -- --sign` and run each
one's tests (`mise run test:binary`) on a runner of its platform. The release
publishes those binaries' packages and the others, and creates the GitHub
release. The release carries
the four binaries and `SHA256SUMS`, and the worker's, rotta's and pi-rotta's
tarballs. The darwin binaries are signed ad hoc, not notarized.

`install.sh`, at the repo root, installs a release's binary with no package
manager. It picks `rotta-<os>-<cpu>` for the machine and downloads it and
`SHA256SUMS` from the latest release, or the one `ROTTA_VERSION` names.
`ROTTA_RELEASES_URL` replaces GitHub's releases URL. It refuses a checksum
mismatch, renames the binary into the path `rotta setup` copies to, and links
`~/.local/bin/rotta` to it. mise's `github:` backend installs the same
release asset. See
[CONTRIBUTING.md](../CONTRIBUTING.md#release) for cutting releases and
[CONTRIBUTING.md](../CONTRIBUTING.md#checks-and-tests) for the test suites
and CI sequence.
