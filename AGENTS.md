# things -- agent instructions

## What this is

How to work in this codebase. How to use `things` comes from the MCP server's
instructions and its `prime` tool. See `README.md` for the product thesis,
`docs/WORKFLOW.md` for the model and cycle, and `docs/ARCHITECTURE.md` for the
implementation.

## Tooling and checks

mise manages Node 24, pnpm and the task runner (`mise.toml`). Dependencies
install through mise's `deps.js` provider using the pnpm lockfile.

- `mise run lint` typechecks the workspace and runs oxlint.
- `mise run test` runs package, workerd, Worker and web tests, and the black-box
  MCP suite against both the Node server and the Worker under `cf dev`
  (`test:mcp:hosted`).
- `mise run fmt` formats with oxfmt; `mise run fmt-check` checks without writing.
- `mise run harness:pi-subagents:check` typechecks and tests the RPC worker package.
- `mise run ci` runs lint, test, fmt-check and the RPC worker check, as CI does.
- `mise run check` runs lint, test and the RPC worker check.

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

The Cloudflare Worker is the production server. The Node CLI defaults to this
checkout's `storage/dev`. Tests must pass a scratch `--dir`. Opening a database
can migrate it or replace its derived views. Verify against local dev or scratch
stores. Install harness integrations into scratch configuration when testing an
installer.

**Deployment and secrets change a real Cloudflare account.** Ask md before
running `mise run worker-deploy` (including `--bootstrap`) or `cf workers
secrets update` against his account. `worker-deploy -- --dry-run` and `--bootstrap --dry-run` only
build and touch no account; the bootstrap refusal is tested with a fake
command runner in `packages/worker/scripts/test`, never a real account.

**`things push` and `things pull` write a real project.** A push creates a
project on the server it names, or with `--replace` replaces one. A pull
creates a local project, or with `--replace` replaces one's rows. Neither
command runs against the live store or a deployed server without md's go.
Verify them with `--dir` on a scratch store and a Worker under `cf dev` on
loopback, which needs no sign-in.

## Development loops

`mise run serve-dev` serves worktree source on `storage/dev`, port 7719, in the
foreground. It starts with an empty store on first use. A person can populate or
refresh a dev project with an explicit source CLI `pull` and browser sign-in.
See [Development and scratch verification](README.md#development-and-scratch-verification).

**Editing `packages/web/src`? Use `mise run web-dev`.** Vite HMR on port 5173 proxies to
this worktree's server on the dev store, port 7719. Ctrl-C stops both. The script
can stop a previous server identified by this worktree's dev lock; it doesn't
reuse a stale API. Don't replace this loop with manual rebuild/restart attempts.
`mise run web-build` and `serve-dev` are for checking the built SPA; a server
from source loads the build when it starts, so rebuilding takes a restart.

## MCP and harnesses

The repo carries no MCP config. `mise.toml` sets `THINGS_PROJECT=things`; the
Claude Code plugin and pi extension send it as `X-Things-Project` to the
explicit `THINGS_MCP_URL` from the shell. Without a project environment value,
they fall back to the repo's `things.project` git config, then the
`origin` repository name. The Codex helper uses git for the project. No header
means only `prime`. pi requires a project and URL to register. If tools are missing, check
project selection and server availability -- don't fall back to CLI agent
commands. The CLI has none.

Claude Code tools are `mcp__plugin_things_things__*`; pi tools are
`mcp__things__*`. `/things:plan`, `/things:execute` and `/things:triage` in
Claude Code, and `/things-plan`, `/things-execute` and `/things-triage` in pi,
load procedures through MCP `prime`. The server also exposes `planning`,
`execute` and `triage` MCP prompts.

A test session must explicitly use a dev MCP URL. From this worktree:

```sh
THINGS_PROJECT=things THINGS_MCP_URL=http://127.0.0.1:7719/mcp \
  claude --plugin-dir harness/claude-code
THINGS_PROJECT=things THINGS_MCP_URL=http://127.0.0.1:7719/mcp \
  pi -e ./harness/pi
codex -c 'mcp_servers.things.url="http://127.0.0.1:7719/mcp"'
```

Codex uses the URL `scripts/install-codex` saved from `THINGS_MCP_URL`, unless
the session overrides it as above. Limit shell tools when testing agents.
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
- `packages/cli/` -- Node host using `@effect/sql-sqlite-node` over `node:sqlite`
  for dev serve, push and pull (`src/transfer.ts`, with browser sign-in in
  `src/signIn.ts`).
- `packages/web/` (`@things/web`) -- SolidJS dashboard. Its build writes
  `dist/assets.js`, the `@things/web/assets` module of the built files, which
  the Node host serves.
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
  `mise run worker-dev` keeps local Worker state. `mise run worker-demo` runs a
  disposable local Worker and accepts an optional project snapshot. Both run
  on loopback without an account by default.
- `tests/workerd/` -- the core on Durable Object SQLite, as backend test
  support.

## Changing behavior

When preparing extension changes for distribution, run
`mise run extensions:version` and commit the manifest changes. Claude Code
marketplace installs use the manifest version to detect updates.

Core behavior belongs in `packages/core/test/`, directly against the operation
or model. Add MCP wiring coverage in `tests/mcp/` when the tool surface changes,
and CLI process coverage in `packages/cli/test/` for serve, push or pull.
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
