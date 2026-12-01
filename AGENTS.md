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
- `mise run test` runs package, workerd, Worker and web tests, and the black-box
  MCP suite against both the Node server and the Worker under `cf dev`
  (`test:mcp:hosted`).
- `mise run fmt` formats with oxfmt; `mise run fmt-check` checks without writing.
- `mise run harness:pi-subagents:check` typechecks and tests the RPC worker package.
- `mise run ci` runs the MCP suite against the linked Cloudflare and Node
  examples, then lint, test, fmt-check, the RPC worker check and test:compiled,
  as CI does. Each example is installed outside the workspace in a temporary
  directory. The Cloudflare example runs first so it builds its own assets
  and embedded prime from a fresh checkout.
- `mise run check` runs lint, test and the RPC worker check.
- `mise run release`, run only by the human, cuts the next release from a clean
  `main` up to date with origin: it sets the next `YYYY.M.N` in
  `packages/cli/package.json`, `harness/claude-code/.claude-plugin/plugin.json`,
  `harness/codex/.codex-plugin/plugin.json` and `harness/pi/package.json`, commits, tags `v<version>` and pushes both.
  The tag starts `.github/workflows/release.yml`, which builds and tests each
  platform on its own runner and publishes the GitHub release; a suffixed tag
  publishes a prerelease.

Put multi-step scripts in `scripts/`. `effect` and every `@effect/*` package
share one exact version, set in the `pnpm-workspace.yaml` catalog; packages
depend on them as `catalog:`. The core, server and CLI tests use
`@effect/vitest` on vitest 5. `packages/web` has its own vitest 4 suite, run by
`mise run web-test` rather than `test:packages`. `tests/workerd` and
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

**Deployment and secrets change a real Cloudflare account.** Ask the human before
running `mise run worker-deploy` (including `--bootstrap`) or `cf workers
secrets update`. `worker-deploy -- --dry-run` and `--bootstrap --dry-run` only
build and touch no account; the bootstrap refusal is tested with a fake
command runner in `packages/worker/scripts/test`, never a real account.

**`things push` and `things pull` write a real project.** A push creates a
project on the server it names, or with `--replace` replaces one. A pull
creates a local project, or with `--replace` replaces one's rows. Neither
command runs against the live store or a deployed server without the human's go.
Verify them with `--dir` on a scratch store and a Worker under `cf dev` on
loopback, which needs no sign-in.

## Development loops

`mise run serve-dev` serves worktree source on `storage/dev`, port 7719, in the
foreground. It seeds first with `mise run data:seed`: copy each project's newest
TS backup snapshot, and the directory's newest, from `$THINGS_DIR` or
`~/.config/things` into the isolated dev store. It lists and copies backups
without opening source databases, and copies neither config nor lockfiles.
`seeded-from` records the source snapshots. A completed seed is left alone.

`mise run data:reset` replaces a marked seed with fresh snapshots, refusing while
a server may serve it. An unmarked nonempty destination must be moved aside,
not deleted or merged. Both tasks accept an explicit destination and
backup-source store for scratch verification:

```sh
mise run data:seed -- "$scratch/dev" "$scratch/source"
mise run data:reset -- "$scratch/dev" "$scratch/source"
```

Here `$scratch` is an isolated directory and its `source` store already has TS
project backups. Never make the destination overlap the source or a live store.

**Editing `packages/web/src`? Use `mise run web-dev`.** Vite HMR on port 5173 proxies to
this worktree's server on the dev store, port 7719. Ctrl-C stops both. The script
can stop a previous server identified by this worktree's dev lock; it doesn't
reuse a stale API. Don't replace this loop with manual rebuild/restart attempts.
`mise run web-build` and `serve-dev` are for checking the built SPA; a server
from source loads the build when it starts, so rebuilding takes a restart.

**Judging layout or density? Use `mise run web-live` when authorized.** Vite on
5174 shows this branch's frontend over the installed server already serving the
live store. It reads `server.lock` and never starts, stops or replaces that server.
It warns when the branch changes `packages/` outside `packages/web`, since the
API isn't this branch's.
Status writes from this UI are real and irreversible. Don't use them for tests.
The dev build's pill says `REAL DATA` or `dev data`, with the store path in its
tooltip, from the project's `api/meta`. A built UI has no pill.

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

A test session must explicitly use a dev MCP URL. From this worktree:

```sh
THINGS_PROJECT=things THINGS_MCP_URL=http://127.0.0.1:7719/mcp \
  claude --plugin-dir harness/claude-code
THINGS_PROJECT=things THINGS_MCP_URL=http://127.0.0.1:7719/mcp \
  pi -e ./harness/pi
codex -c 'mcp_servers.things.url="http://127.0.0.1:7719/mcp"'
```

Without the URL override, each uses live. Codex reads neither variable when it
runs: its server URL is the one `scripts/install-codex` wrote, and it finds the
project from git. Limit shell tools when testing agents.
Check for extra MCP configurations pointing at live. `--strict-mcp-config`
isn't a substitute -- it also drops Claude Code's plugin server. The worktree
pi extension claims registration before an installed copy; only one registers.
Add `harness/pi-subagents` separately when workers are needed. Parent-only `-e`
resources aren't copied to workers; configure worker resources in their assigned
project or a scratch agent directory. Never bypass a worker's recursion restriction.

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
- `packages/web/` (`@things/web`) -- SolidJS dashboard. Its build writes
  `dist/assets.js`, the `@things/web/assets` module of the built files, which
  the CLI serves from and a compiled things carries.
- `prime/` -- the single source of MCP instructions and procedures, including
  shared partials and optional harness fragments.
- `harness/claude-code/`, `harness/pi/`, `harness/codex/` -- MCP-only
  integrations and procedure entry points. None runs CLI agent commands or
  session-start hooks. `scripts/install-codex` installs the Codex one, and
  `.agents/plugins/marketplace.json` makes the repo root its marketplace.
- `harness/pi-subagents/` -- independent pi RPC worker transport and viewer;
  no task policy, commits or worktree management.
- `tests/mcp/` -- black-box HTTP/MCP suite against source on temporary stores.
- `packages/worker/` (`@things/worker`) -- the Cloudflare host: a
  Worker, a SQLite Durable Object per project serving `@things/server`, and a
  Directory object running the core directory. GitHub sign-in matches verified
  emails against PEOPLE. OAuth bearer tokens protect MCP, `GET /_/export` and
  `POST /_/import`, which copy a whole project out and in; signed,
  sliding 30-day cookies protect the dashboard and WebSocket. DEV_EMAIL only
  works on loopback without a deployed GitHub client ID.
  It's declared in root `cloudflare.config.ts`, with four required public inputs
  from root `.env.cloudflare` or shell env: `THINGS_WORKER_NAME`, `THINGS_DOMAIN`,
  `GITHUB_CLIENT_ID`, and `PEOPLE` as `[{name,email}]`. Shell values win, including
  blanks, which fail validation. Never read a user's env file into agent output;
  secrets belong only in Cloudflare bindings. Keep retired ignored deployment
  JSON untouched; setup is in `docs/CLOUDFLARE.md`.
  Root `cf` and Wrangler are pinned dev dependencies. `worker-deploy` takes no
  name argument and selects deploy/bootstrap modes. Local development uses the
  package wrapper and `.dev.vars`; test wrappers force test mode. Neither loads
  `.env.cloudflare`, hosted identity or secrets. Only explicit `THINGS_DEV_AI=1`
  in worker-dev enables account-backed AI; tests ignore it.
  `mise run worker-dev` serves it with `cf dev`; `mise run worker-demo`
  serves it on `storage/worker-demo` with a copy of the things project's newest
  backup, loaded by `things push --snapshot` from source. Both use local state
  only.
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
