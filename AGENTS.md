# things -- agent instructions

## What this is

How to work in this codebase. How to use `things` comes from the MCP server's
instructions and its `prime` tool. See `README.md` for the product thesis,
`docs/WORKFLOW.md` for the model and cycle, and `docs/ARCHITECTURE.md` for the
implementation.

## Tooling and checks

mise manages Node 24, pnpm and the task runner (`mise.toml`). Dependencies
install through mise's `deps.js` provider with the frozen pnpm lockfile.

- `mise run build` builds the dashboard and bundles the Node CLI, with its prime
  text, version and dashboard built in, into `dist/cli/main.js`.
- `mise run lint` typechecks the workspace and runs oxlint.
- `mise run test` runs package, workerd, web and black-box MCP tests.
- `mise run fmt` formats with oxfmt; `mise run fmt-check` checks without writing.
- `mise run harness:pi-subagents:check` typechecks and tests the RPC worker package.
- `mise run ci` runs lint, test, fmt-check and the RPC worker check, as CI does.
- `mise run check` runs lint, test and the RPC worker check.

Put multi-step scripts in `scripts/`. `effect` and every `@effect/*` package
share one exact version, set in the `pnpm-workspace.yaml` catalog; packages
depend on them as `catalog:`. The core, server and CLI tests use
`@effect/vitest` on vitest 5. `packages/web` has its own vitest 4 suite, run by
`mise run web-test` rather than `test:packages`. `tests/workerd` uses vitest 4
for `@cloudflare/vitest-pool-workers` compatibility.

## Stores and safety

**Spec from live, behavior verified against a dev or scratch store.** This
project's backlog is the live `things` project. Read task specs with MCP `show`.
Never create test records there: deletion is irreversible, not cleanup with undo.

The installed `~/bin/things` serves the live store on port 7720 under the
`dev.things.serve` LaunchAgent. The store defaults to `$THINGS_DIR`, else
`~/.config/things`. One project is one database in `projects/`; backups are in
`backups/<project>/`. A slash in a project name becomes `+` in both file paths.

A CLI run from a checkout requires `--dir` and ignores the installed CLI's
default, even if `THINGS_DIR` is set. This isn't permission to pass a live path:
opening an existing database can migrate it or replace its derived views.
Never open live project databases with branch code. Backups, not live database
files or WAL sidecars, are the source for dev copies.

**No branch installs over the live installation.** `mise run binstall` refuses
outside `main`; it replaces the shared launcher and bundle and restarts the
LaunchAgent if loaded. `mise run dogfood` also updates the installed harness
integrations. Don't use either to test a branch. Don't restart or replace the
live server to inspect branch behavior. A bounded task can forbid these actions
on `main` too -- follow its boundaries.

For scratch installation verification, `scripts/install-cli` takes explicit
install and bin directories. Keep both isolated, and give its launcher `--dir`
on a scratch store for every store command. The installer refuses an unrelated
launcher, a symlink or a non-install directory; it doesn't preserve another
binary under a second name.

## Development loops

`mise run serve-dev` serves worktree source on `storage/dev`, port 7719, in the
foreground. It seeds first with `mise run data:seed`: copy each project's newest
TS backup snapshot from `$THINGS_DIR` or `~/.config/things` into the isolated dev
store. It lists and copies backups without opening source databases, and copies
neither config nor lockfiles. `seeded-from` records the source snapshots. A
completed seed is left alone.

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
`THINGS_MCP_URL`, default `http://127.0.0.1:7720/mcp`. No project is inferred
from cwd or git. No header means only `prime`; a pi session without
`THINGS_PROJECT` registers no things integration. If tools are missing, check
project selection and server availability -- don't fall back to CLI agent
commands. The Node CLI has none.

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
```

Without the URL override, both use live. Limit shell tools when testing agents.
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
- `packages/server/` -- runtime-agnostic HTTP router, MCP tool registration,
  dashboard API and Mustache prime rendering.
- `packages/cli/` -- Node host using `@effect/sql-sqlite-node` over `node:sqlite`:
  store directories, serve, backups, legacy import and bundling.
- `packages/web/` (`@things/web`) -- SolidJS dashboard. Its build writes
  `dist/assets.js`, the `@things/web/assets` module of the built files, which
  the CLI serves from and the bundle carries in `main.js`.
- `prime/` -- the single source of MCP instructions and procedures, including
  shared partials and optional harness fragments.
- `harness/claude-code/`, `harness/pi/` -- MCP-only integrations and procedure
  entry points. Neither runs CLI agent commands or session-start hooks.
- `harness/pi-subagents/` -- independent pi RPC worker transport and viewer;
  no task policy, commits or worktree management.
- `tests/mcp/` -- black-box HTTP/MCP suite against source on temporary stores.
- `tests/workerd/` -- the core on Durable Object SQLite. This is backend test
  support, not a shipped hosted service.

## Changing behavior

Core behavior belongs in `packages/core/test/`, directly against the operation
or model. Add MCP wiring coverage in `tests/mcp/` when the tool surface changes,
and CLI process coverage in `packages/cli/test/` for serve, backup or import.
Shared core cases run on Node SQLite and workerd; use `@things/core/testing` for
the common frontier fixture. IDs are opaque results in integration tests --
pass them back rather than pinning their format. Don't snapshot error prose or
whole tool outputs.

Use `tests/mcp/launcher.ts` to start/stop test servers, never a live or dev daemon.
`createClient(url, project)` in `client.ts` exposes `tool` for successful setup,
`callTool` for parsed refusals, and `request` for protocol calls. Multi-result
operations return `{items:[...]}`; prime returns text.

Add migrations as next-numbered modules in `packages/core/src/schema/migrations/`
and list them in `index.ts`. Never edit a shipped migration. Change derivations
in `src/schema/views.ts`: migration drops views before pending schema changes,
then `syncViews` recreates them if missing or different. Views are persistent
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
