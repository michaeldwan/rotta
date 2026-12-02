# things -- agent instructions

## What this is

How to work in this codebase. How to use `things` comes from the MCP server's
instructions and its `prime` tool. See `README.md` for the product thesis,
`docs/WORKFLOW.md` for the model and cycle, and `docs/ARCHITECTURE.md` for the
implementation.

## Tooling and checks

mise manages Node 24, pnpm, bun and the task runner (`mise.toml`). bun only
compiles and runs the `things` executables, released or installed; development and tests run on Node. Dependencies
install through mise's `deps.js` provider with the frozen pnpm lockfile.

- `mise run compile -- [--production] [--out <dir>] [<target>...]` compiles standalone `things`
  executables with bun, the same files built in, for darwin-arm64, darwin-x64,
  linux-x64, linux-arm64 or `all` (default this machine's, into
  `dist/release`): `<target>/things` and the release tarball with its `.sha256`.
  Darwin targets build only on macOS. A clean tree at a release tag's exact
  commit gets the tag's version and is production; anything else is a dev
  build, development unless `--production`. Don't pass it to test a branch.
- `mise run test:compiled` compiles this machine's executable in a temporary
  directory and runs the black-box MCP suite against it.
- `mise run lint` typechecks the workspace and runs oxlint.
- `mise run test` runs package, workerd, Worker and dashboard tests, and the black-box
  MCP suite against both the Node server and the Worker under `cf dev`
  (`test:mcp:hosted`).
- `mise run fmt` formats with oxfmt; `mise run fmt-check` checks without writing.
- `mise run ci` runs the MCP suite against the linked Cloudflare and Node
  examples, then lint, test, fmt-check and test:compiled,
  as CI does. Each example is installed outside the workspace in a temporary
  directory. The Cloudflare example runs first so it builds its own assets
  and embedded prime from a fresh checkout.
- `mise run check` runs lint and test.
- `mise run release`, run only by the human, cuts the next release from a clean
  `main` up to date with origin: it sets the next `YYYY.M.N` in
  `packages/cli/package.json`, `harness/claude-code/.claude-plugin/plugin.json`,
  `harness/codex/.codex-plugin/plugin.json` and `harness/pi/package.json`, commits, tags `v<version>` and pushes both.
  The tag starts `.github/workflows/release.yml`, which builds and tests each
  platform on its own runner and publishes the GitHub release; a suffixed tag
  publishes a prerelease.

Put multi-step scripts in `scripts/`. `effect` and every `@effect/*` package
share one exact version, set in the `pnpm-workspace.yaml` catalog; packages
depend on them as `catalog:`. The core, server, CLI and dashboard tests use
`@effect/vitest` on vitest 5. The dashboard's Stories, Scenes and Plays run in
Node with no DOM, by `mise run web-test` rather than `test:packages`. `tests/workerd` and
`packages/worker` (`mise run test:worker`) use vitest 4 for
`@cloudflare/vitest-pool-workers` compatibility.

## Stores and safety

**Spec from live, behavior verified against a dev or scratch store.** This
project's backlog is the live `things` project. Read task specs with MCP `show`.
Never create test records there: deletion is irreversible, not cleanup with undo.

The installed `~/bin/things serve` serves the live store on port 7720 by
default. Run it under a supervisor of your choice to keep it running.
The store defaults to `$THINGS_DIR`, else `~/.config/things`. One project
is one database in `projects/`; backups are in
`backups/<project>/`. A slash in a project name becomes `+` in both file paths.
`directory.db` holds the store's users, projects and aliases; its backups are in
`backups/@directory/`. `backups/@hosted/<project>/` holds the hosted rows a
`things push --replace` replaced.

The build fixes the CLI's environment (`packages/cli/src/environment.ts`),
which picks the store without `--dir`. A release build, or one compiled with
`--production` as binstall does, is production: `$THINGS_DIR`, else
`~/.config/things`. Source and any other build are development: the build
checkout's `storage/dev`, ignoring `THINGS_DIR`. Under vitest it's test, with no
default. `--dir` isn't permission to pass a live path:
opening an existing database can migrate it or replace its derived views.
Never open live project databases with branch code. Backups, not live database
files or WAL sidecars, are the source for dev copies.

**No branch installs over the live installation.** `mise run binstall` refuses
outside `main`; it replaces the shared `~/bin/things` with a fresh compile.
`mise run dogfood` also updates harness integrations for agents on PATH,
naming and skipping absent agents without changing
their integration files, and `scripts/install-codex` alone rewrites `~/.codex/config.toml`
unless `CODEX_HOME` names a scratch directory. Don't use any of them to test a
branch. Don't restart or replace the live server to inspect branch behavior. A bounded task can forbid these actions
on `main` too -- follow its boundaries.

For scratch installation verification, `scripts/install-cli` takes an explicit
bin directory. Keep it isolated, and give the installed `things` `--dir` on a
scratch store for every store command, since it defaults to the live store.
The installer refuses an unrelated `things` or a symlink.

**Deploy from the separate deployment repo.** Follow the
[Cloudflare setup skill](skills/things-cloudflare-setup/SKILL.md) and
[deployment guide](docs/CLOUDFLARE.md). Get the human's approval before
each Cloudflare account change, including deployment, Access and binding
changes, and deletion. Confirm the account, Worker, hostname and affected
resources. Protect the hostname with Access before deploying. Use a dry run
from the deployment repo to check the linked build. A hosted restore writes
real data. Get approval for the target project and backup key before calling
`BackupAdmin`.

**`things push` and `things pull` write a real project.** A push creates a
project on the server it names, or with `--replace` replaces one. A pull
creates a local project, or with `--replace` replaces one's rows. Neither
command runs against the live store or a deployed server without the human's go.
Verify them with `--dir` on a scratch store and a Worker under `cf dev` on
loopback, which needs no sign-in.

## Development loops

The dev loop runs the Worker locally under `cf dev`, on loopback only, with
generated data. No account, backup or live store is involved.

**Editing `packages/dashboard/src`? Use `mise run web-dev`.** It serves the
Worker on port 8787, as `mise run worker-dev` does, and Vite HMR on
`127.0.0.1:5173` in front of it, with the Worker's output in
`packages/worker/.wrangler/things-dev-server.log`. Ctrl-C stops both. `--port`
after `--` picks another Worker port. One run at a time serves a checkout's
state: a second `web-dev`, `worker-dev` or `data:reset` refuses while the first
is alive. A Worker or Vite a killed run left behind is stopped and replaced,
never reused, since it runs that run's code. Don't replace this loop with
manual rebuild/restart attempts. Writes from the page and through MCP reach an
open page live, over the Vite proxy's WebSocket.

`mise run worker-dev` serves the Worker alone, for MCP sessions. It keeps
`cf dev`'s state in `packages/worker/.wrangler/state` across restarts. Every
loopback request is the `THINGS_DEV_EMAIL` in `packages/worker/.dev.vars`,
which is written with `dev@example.com` when missing. Only an explicit
`THINGS_DEV_AI=1` in its environment binds Workers AI for summaries, on the
account `cf` is signed in to; without it, things have no summaries. Cron
doesn't fire under `cf dev`.

Both generate dev data through a temporary Worker before opening the serving
port on first run. `mise run data:seed` uses the same generator for the
projects `things`, `acme/web` and `inbox`, written through MCP by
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
scratch store and take a backup:

```sh
scratch="$(mktemp -d)"
bin/things-dev pull things https://<hosted things> --dir "$scratch"
bin/things-dev backup create things --dir "$scratch"
```

Then, with `worker-dev` or `web-dev` running, push that backup over the
generated `things`:

```sh
bin/things-dev push things http://127.0.0.1:8787 --dir "$scratch" --replace \
  --snapshot "$scratch"/backups/things/<backup>.db
```

A push is refused when the branch has migrations the copy lacks.
`mise run data:reset` puts the generated data back.

## MCP and harnesses

The repo carries no MCP config. `mise.toml` sets `THINGS_PROJECT=things`; the
Claude Code plugin and pi extension send it as `X-Things-Project` to
`THINGS_MCP_URL`, default `http://127.0.0.1:7720/mcp`. Without it, they and the
Codex helper fall back to the repo's `things.project` git config, then the
`origin` repository name -- `things` here (README, "Project selection and
integrations"). No header means only `prime`; a pi session without a project
registers no things integration. If tools are missing, check
project selection and server availability -- don't fall back to CLI agent
commands. The CLI has none.

Claude Code tools are `mcp__plugin_things_things__*`; pi tools are
`mcp__things__*`. `/things:plan`, `/things:execute` and `/things:triage` in
Claude Code, and `/things-plan`, `/things-execute` and `/things-triage` in pi,
load procedures through MCP `prime`. The server also exposes `planning`,
`execute` and `triage` MCP prompts. `.claude/settings.json` denies Bash calls
to the installed `things` CLI; don't reach around that restriction.

A test session must explicitly use a dev MCP URL, such as `worker-dev`'s. From
this worktree:

```sh
THINGS_PROJECT=things THINGS_MCP_URL=http://127.0.0.1:8787/mcp \
  claude --plugin-dir harness/claude-code
THINGS_PROJECT=things THINGS_MCP_URL=http://127.0.0.1:8787/mcp \
  pi -e ./harness/pi
codex -c 'mcp_servers.things.url="http://127.0.0.1:8787/mcp"'
```

Without the URL override, each uses live. Codex reads neither variable when it
runs: its server URL is the one `scripts/install-codex` wrote, and it finds the
project from git. Limit shell tools when testing agents.
Check for extra MCP configurations pointing at live. `--strict-mcp-config`
isn't a substitute -- it also drops Claude Code's plugin server. The worktree
pi extension claims registration before an installed copy; only one registers.
For delegated pi tests, verify that each worker loads the Things extension and
uses the dev MCP URL.

## Project structure

- `packages/core/` -- runtime-agnostic Effect operations, tool input/output
  schemas, the model, migrations and derived SQL views. Host services provide
  `SqlClient`, `Clock`, `IdCounter`, `Caller` and configuration where needed.
  `src/snapshot.ts` reads a project's rows and loads them into another
  database, for `things push`, `things pull` and the Worker's export and
  import.
- `packages/server/` -- runtime-agnostic HTTP router, MCP tool registration,
  dashboard API and Mustache prime rendering.
- `packages/cli/` -- CLI host using `@effect/sql-sqlite-node` over `node:sqlite`
  (`@effect/sql-sqlite-bun` under bun): store directories, serve, backups,
  push and pull (`src/transfer.ts`, with browser sign-in in
  `src/signIn.ts`) and compiling.
- `packages/dashboard/` (`@things/dashboard`) -- the dashboard, on Effect UI.
  Its build writes `dist/assets.js`, the `@things/dashboard/assets` module of
  the built files, which the CLI serves from, a compiled things carries and
  the Worker bundles. Its README describes the app and its tests, and how the
  Effect UI snapshot is pinned and moved.
- `prime/` -- the single source of MCP instructions and procedures, including
  shared partials and optional harness fragments.
- `harness/claude-code/`, `harness/pi/`, `harness/codex/` -- MCP-only
  integrations and procedure entry points. None runs CLI agent commands or
  session-start hooks. `scripts/install-codex` installs the Codex one, and
  `.agents/plugins/marketplace.json` makes the repo root its marketplace.
- `tests/mcp/` -- black-box HTTP/MCP suite against source on temporary stores.
- `packages/worker/` (`@things/worker`) -- the Cloudflare host. It exports
  `createWorker`, the Access middleware and `thingsWorker` for a separate
  deployment repo to link. See `examples/cloudflare/`. The Worker uses the
  identity verified by Access, one SQLite Durable Object per project, and a
  Directory object running the core directory. `GET /_/export` and
  `POST /_/import` copy a whole project. Nightly snapshots go to private R2
  and the `BackupAdmin` service entrypoint restores projects.
  `mise run worker-dev` runs the package's local config with identity from
  `THINGS_DEV_EMAIL` in `packages/worker/.dev.vars`. It applies only on
  loopback. Only explicit `THINGS_DEV_AI=1` in worker-dev enables account-backed
  AI. Scratch and test wrappers keep all bindings local.
  `scripts/dev.ts` runs the dev loop's tasks and `scripts/devData.ts` writes
  its generated data.
- `tests/workerd/` -- the core on Durable Object SQLite, as backend test
  support.

## Changing behavior

Core behavior belongs in `packages/core/test/`, directly against the operation
or model. Add MCP wiring coverage in `tests/mcp/` when the tool surface changes,
and CLI process coverage in `packages/cli/test/` for serve, backup, push
or pull.
Shared core cases run on Node SQLite and workerd; use `@things/core/testing` for
the common frontier fixture. IDs are opaque results in integration tests --
pass them back rather than pinning their format. Don't snapshot error prose or
whole tool outputs.

Use `tests/mcp/launcher.ts` to start/stop test servers, never a live or dev daemon.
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

When things or a bundled skill causes friction, fix it or file it in things.
Don't patch tool behavior through harness memory or per-machine agent rules.
Memory is for genuine local facts, not workarounds that other agents won't see.
