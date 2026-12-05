# rotta -- agent instructions

## What this is

How to work in this codebase. How to use `rotta` comes from the MCP server's
instructions and its `prime` tool. See `README.md` for the product thesis,
`docs/how-it-works.md` for the model and cycle, and `docs/architecture.md` for the
implementation.

## Tooling and checks

mise manages Node 24, pnpm and the task runner (`mise.toml`). Dependencies
install through mise's `deps.js` provider with the frozen pnpm lockfile.

- `mise run lint` typechecks the workspace with tsrs and runs oxlint.
- `mise run test` runs package, workerd, Worker and dashboard tests, and the
  black-box MCP suite against one Worker build in the Cloudflare test server (`test:mcp`).
- `mise run fmt` formats with oxfmt; `mise run fmt-check` checks without writing.
- `mise run ci` runs `test:mcp:example:cloudflare`, then lint, test and
  fmt-check, covering the same checks as CI's parallel jobs. The smoke test
  packs the worker and CLI, installs the
  Cloudflare example and the CLI from the tarballs outside the workspace in
  temporary directories, dry-runs the example's deploy, and runs the
  deployment smoke test and the push and pull tests against it through the
  packed CLI. It runs first so packing builds the dashboard and embedded
  prime from a fresh checkout. The regular test step reuses those dashboard
  assets. Workspace lint typechecks the dashboard and MCP suite once.
  The example depends on the worker at its
  release version; the task fails when the two differ.
- `mise run check` runs lint and test.
- `mise run release`, run only by the human, cuts the next release from a clean
  `main` up to date with origin: it sets the next `YYYY.M.N` in
  `packages/cli/package.json`, `packages/worker/package.json`,
  `harness/pi/package.json`, both plugin manifests and the Cloudflare example's
  worker dependency, commits, tags `v<version>` and pushes both. The tag starts
  `.github/workflows/release.yml`, which runs the CI checks, publishes the
  three packages to npm with `mise run publish` and then the GitHub release
  with the tarballs; a suffixed tag publishes under npm's `next` and as a
  prerelease. Run `mise run publish` yourself only against a local registry.

Put multi-step scripts in `scripts/`. `effect` and every `@effect/*` package
share one exact version, set in the `pnpm-workspace.yaml` catalog; packages
depend on them as `catalog:`. The core, server, CLI and dashboard tests use
`@effect/vitest`. The workspace shares one Vitest version through the catalog.
The dashboard's Stories, Scenes and Plays run in Node with no DOM under
`mise run web-test`. The Durable Object and Worker suites run in workerd
through `@cloudflare/vitest-plugin`.

## Stores and safety

**Spec from live, behavior verified against a dev or scratch store.** This
project's backlog is the `rotta` project on the hosted server. Read task specs
with MCP `show`. Never create test records there: deletion is irreversible, not
cleanup with undo.

The CLI is `rotta push` and `rotta pull`, run from a checkout with
`bin/rotta-dev`, and published as `rotta` for
`npx rotta`. They copy a whole project between a Worker and a local store
directory of SQLite files. One project is one database in `projects/`; backups
are in `backups/<project>/`. A slash in a project name becomes `+` in both file
paths. `directory.db` holds the store's users, projects and aliases; its
backups are in `backups/@directory/`. `backups/@hosted/<project>/` holds the
hosted rows a `rotta push --replace` replaced.

Without `--dir`, the store is the checkout's `storage/dev`
(`packages/cli/src/environment.ts`); under vitest, and in the published
`rotta` package, there is none. Opening an
existing database can migrate it or replace its derived views, so pass `--dir`
only on a scratch or dev store.

**No branch installs over the live integrations.** `mise run dogfood` refuses
outside `main`. It updates the harness integrations for agents on PATH, naming
and skipping absent agents without changing their integration files, and
`scripts/install-codex` alone rewrites `~/.codex/config.toml` unless
`CODEX_HOME` names a scratch directory. Don't use either to test a branch. A
bounded task can forbid these actions on `main` too -- follow its boundaries.

**Deploy from the separate deployment repo.** Follow the
[Cloudflare setup skill](skills/rotta-cloudflare-setup/SKILL.md) and
[deployment guide](docs/cloudflare.md). Get the human's approval before
each Cloudflare account change, including deployment, Access and binding
changes, and deletion. Confirm the account, Worker, hostname and affected
resources. Protect the hostname with Access before deploying. Use a dry run
from the deployment repo to check the build. A hosted restore writes
real data. Get approval for the target project and backup key before calling
`BackupAdmin`.

**`rotta push` and `rotta pull` write a real project.** A push creates a
project on the server it names, or with `--replace` replaces one. A pull
creates a local project, or with `--replace` replaces one's rows. Neither
command runs against a deployed server without the human's go.
Verify them with `--dir` on a scratch store and a Worker under `cf dev` on
loopback, which needs no sign-in.

## Development loops

The dev loop runs the Worker locally under `cf dev`, on loopback only, with
generated data. No account, backup or hosted data is involved.

**Editing `packages/dashboard/src`? Use `mise run web-dev`.** It serves the
Worker on port 8787, as `mise run worker-dev` does, and Vite HMR on
`127.0.0.1:5173` in front of it, with the Worker's output in
`packages/worker/.wrangler/rotta-dev-server.log`. Ctrl-C stops both. `--port`
after `--` picks another Worker port. One run at a time serves a checkout's
state: a second `web-dev`, `worker-dev` or `data:reset` refuses while the first
is alive. A Worker or Vite a killed run left behind is stopped and replaced,
never reused, since it runs that run's code. Don't replace this loop with
manual rebuild/restart attempts. Writes from the page and through MCP reach an
open page live, over the Vite proxy's WebSocket.

`mise run worker-dev` serves the Worker alone, for MCP sessions. It keeps
`cf dev`'s state in `packages/worker/.wrangler/state` across restarts. Every
loopback request is the `ROTTA_DEV_EMAIL` in `packages/worker/.dev.vars`,
which is written with `dev@example.com` when missing. Only an explicit
`ROTTA_DEV_AI=1` in its environment binds Workers AI for summaries, on the
account `cf` is signed in to; without it, things have no summaries. Cron
doesn't fire under `cf dev`.

Both generate dev data through a temporary Worker before opening the serving
port on first run. `mise run data:seed` uses the same generator for the
projects `rotta`, `acme/web` and `inbox`, written through MCP by
`packages/worker/scripts/devData.ts`. They cover deep nesting, long titles and
bodies, goals in every state, comments from several agents, every edge type,
tags, and a claim whose lease each start of the loop extends. `data:seed` leaves
generated data alone and never writes into state it didn't generate, such as
state from before this loop. `mise run data:reset` clears generated state,
including projects and things added since, and generates again. It refuses
state it didn't generate. Both take `--size small|large` and
`--seed <n>` after `--`; `large` adds enough plans and notes to judge layout and
density. The same arguments give the same things, ids included.

To look at a real project, copy it in rather than pointing a dev UI at it. From
a `main` checkout, so the copy matches the hosted migrations, pull it into a
scratch store:

```sh
scratch="$(mktemp -d)"
bin/rotta-dev pull rotta https://<hosted rotta server> --dir "$scratch"
```

Then, with `worker-dev` or `web-dev` running, push it over the generated
`rotta`:

```sh
bin/rotta-dev push rotta http://127.0.0.1:8787 --dir "$scratch" --replace
```

A push is refused when the branch has migrations the copy lacks.
`mise run data:reset` puts the generated data back.

## MCP and harnesses

The repo carries no MCP config. The Claude Code plugin and pi extension send
the project as `X-Rotta-Project` to `ROTTA_MCP_URL`, which has no default: without it Claude Code reports the
server's missing variable, pi registers nothing, and `scripts/install-codex`
refuses. The project is `ROTTA_PROJECT`, else the repo's `rotta.project` git
config, else the `origin` repository name (`docs/connect-agents.md`, "Choose a
project"). This repo sets neither, so its project is its repository name,
`rotta`.
No header gets every tool, with each project call refused until one names a
project; a pi session without a project registers no rotta integration. If tools are missing, check
project selection and server availability -- don't fall back to CLI agent
commands. The CLI has none.

Claude Code tools are `mcp__plugin_rotta_rotta__*`; pi tools are
`mcp__rotta__*`. `/rotta:plan`, `/rotta:execute` and `/rotta:triage` in
Claude Code, and `/rotta-plan`, `/rotta-execute` and `/rotta-triage` in pi,
load procedures through MCP `prime`. The server also exposes `planning`,
`execute` and `triage` MCP prompts. `.claude/settings.json` denies Bash calls
to a `rotta` command on PATH; don't reach around that restriction.

A test session must explicitly use a dev MCP URL, such as `worker-dev`'s. From
this worktree:

```sh
ROTTA_PROJECT=rotta ROTTA_MCP_URL=http://127.0.0.1:8787/mcp \
  claude --plugin-dir harness/claude-code
ROTTA_PROJECT=rotta ROTTA_MCP_URL=http://127.0.0.1:8787/mcp \
  pi -e ./harness/pi
codex -c 'mcp_servers.rotta.url="http://127.0.0.1:8787/mcp"'
```

Without the URL override, Claude Code and pi use the `ROTTA_MCP_URL` in your
environment, which is the hosted server's. Codex reads neither variable when
it runs: without `-c` it uses the URL `scripts/install-codex` wrote, also the
hosted server's, whatever the shell exports, and it finds the project from
git. Limit shell tools when testing agents.
Check for extra MCP configurations pointing at the hosted server. `--strict-mcp-config`
isn't a substitute -- it also drops Claude Code's plugin server. The worktree
pi extension claims registration before an installed copy; only one registers.
For delegated pi tests, verify that each worker loads the rotta extension and
uses the dev MCP URL.

## Project structure

- `packages/core/` -- runtime-agnostic Effect operations, tool input/output
  schemas, the model, migrations and derived SQL views. Host services provide
  `SqlClient`, `Clock`, `IdCounter`, `Caller` and configuration where needed.
  `src/snapshot.ts` reads a project's rows and loads them into another
  database, for `rotta push`, `rotta pull` and the Worker's export and
  import.
- `packages/server/` -- runtime-agnostic HTTP router, MCP tool registration,
  dashboard API and Mustache prime rendering.
- `packages/cli/` -- the push and pull CLI (`src/transfer.ts`, with browser
  sign-in in `src/signIn.ts`), and the local store directories and backups
  they use, on `node:sqlite` through `@effect/sql-sqlite-node`. `rotta
  identify` (`src/identify.ts`) resolves a directory's server URL, project,
  host, harness and hooks from the environment, git, the process table and
  the config file (`src/config.ts`), which `rotta config set` and `unset`
  edit. `rotta login` and `logout` keep sign-ins in `credentials.json`
  beside it (`src/credentials.ts`). Tests of these run in a scratch home
  (`test/home.ts`). It publishes
  as `rotta`: its build (`tsdown.config.ts`) bundles core and
  server into a JS `rotta` bin that prints the package's version.
- `packages/dashboard/` (`@rotta/dashboard`) -- the dashboard, on Effect UI.
  Its build writes `dist/assets.js`, the `@rotta/dashboard/assets` module of
  the built files, which the Worker bundles. Its README describes the app and its tests, and how the
  Effect UI snapshot is pinned and moved.
- `prime/` -- the single source of MCP instructions and procedures, including
  shared partials and optional harness fragments.
- `harness/claude-code/`, `harness/pi/`, `harness/codex/` -- MCP-only
  integrations and procedure entry points. None runs CLI agent commands or
  session-start hooks. Users install Claude Code's and Codex's from the GitHub
  repo, whose root `.claude-plugin/marketplace.json` and
  `.agents/plugins/marketplace.json` make it a marketplace for each, and pi's
  from npm as `@michaeldwan/pi-rotta` (`harness/pi`). Codex's `config.toml` entry runs
  `scripts/project-header` from Codex's plugin cache, not from a checkout.
  `scripts/install-codex` writes that entry and installs the plugin from a
  checkout, for dogfooding. `docs/connect-agents.md` has the user commands.
- `tests/mcp/` -- black-box HTTP/MCP suite against one Worker build in the
  Cloudflare test server, with fresh local storage per file.
- `packages/worker/` (`@michaeldwan/rotta-worker`) -- the Cloudflare host. It
  exports `createWorker`, the Access middleware and `rottaWorker` for a
  separate deployment repo to depend on. It publishes built JS
  (`tsdown.config.ts`) with core, server, the dashboard's assets and prime
  bundled, reporting the release version; the published `rottaWorker` builds
  nothing. In the workspace, `./config` is `src/linkedConfig.ts`, which builds
  the dashboard and prime from the checkout first. See `examples/cloudflare/`,
  which depends on the package at the release version. The Worker uses the
  identity verified by Access, one SQLite Durable Object per project, and a
  Directory object running the core directory. `GET /_/export` and
  `POST /_/import` copy a whole project. Nightly snapshots go to private R2
  and the `BackupAdmin` service entrypoint restores projects.
  `mise run worker-dev` runs the package's local config with identity from
  `ROTTA_DEV_EMAIL` in `packages/worker/.dev.vars`. It applies only on
  loopback. Only explicit `ROTTA_DEV_AI=1` in worker-dev enables account-backed
  AI. Scratch and test wrappers keep all bindings local.
  `scripts/dev.ts` runs the dev loop's tasks and `scripts/devData.ts` writes
  its generated data.
- `tests/workerd/` -- the core on Durable Object SQLite, as backend test
  support.

## Changing behavior

Core behavior belongs in `packages/core/test/`, directly against the operation
or model. Add MCP wiring coverage in `tests/mcp/` when the tool surface changes,
and CLI process coverage in `packages/cli/test/` for push or pull. A case that
edits a project's or the directory's storage directly runs in
`packages/worker/test/`, through `runInDurableObject` or `onDirectory`.
Shared core cases run on Node SQLite and workerd; use `@rotta/core/testing` for
the common frontier fixture. IDs are opaque results in integration tests --
pass them back rather than pinning their format. Don't snapshot error prose or
whole tool outputs.

Use `tests/mcp/launcher.ts` to start/stop test servers, never a hosted server or a dev loop.
`createClient(url, project)` in `client.ts` exposes `tool` for successful setup,
`callTool` for parsed refusals, and `request` for protocol calls. Multi-result
operations return `{items:[...]}`; prime returns text.

Add migrations as next-numbered modules in `packages/core/src/schema/migrations/`
and list them in `index.ts`; the directory's go in
`packages/core/src/directory/migrations/`. Never edit a shipped migration.
Change derivations in `src/schema/views.ts`: migration drops views before
pending schema changes, then `syncViews` recreates them if missing or different. Views are persistent
for DO SQLite compatibility. Keep compound SELECT chains within the tested
five-term limit.

When changing a tool, update its core schemas, server registration and MCP prime
text, then search the repo for stale guidance. `packages/server/test/primeContent.test.ts`
pins topic files and the header index to advertised topics, instruction length,
tool and frontier-reason coverage, retired statuses and absence of CLI-agent
syntax. `prime.test.ts` checks substitutions, fragments, partials and footer for
every harness with config set and unset. `tests/mcp/prime-config.test.ts` and
`prime-prompts.test.ts` check the wire surface. Review execution topics rendered
both with and without hooks, not just templates.

Prime is procedure, not an incident log: steps, calls, refusals, and only rules a
capable agent would otherwise miss. It ships to other projects, so never point
it at this repo's docs.

## Dogfooding

When rotta or a bundled skill causes friction, fix it or file it in this
repo's backlog.
Don't patch tool behavior through harness memory or per-machine agent rules.
Memory is for genuine local facts, not workarounds that other agents won't see.
