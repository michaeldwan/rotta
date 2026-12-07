# Contributing

This is for working on rotta itself. Using rotta needs no clone: the
[README](README.md#get-started) deploys it from npm and installs the agent
integrations from GitHub and npm.

Everything here runs on your machine: the same Worker you'd deploy, under
`cf dev`, filled with generated projects. There's no account or sign-in. For
how the pieces fit together, see [Architecture](docs/architecture.md).

## Set up

You'll need [mise](https://mise.jdx.dev). It installs Node 24, pnpm, Bun and
shellcheck, runs the tasks, and installs dependencies before each task runs.
That last part is
an experimental mise feature, so turn experimental features on first, or every
task stops with `deps is experimental`:

```sh
mise settings experimental=true
```

Then fork the repo, clone your fork and set it up:

```sh
git clone https://github.com/<you>/rotta
cd rotta
mise install
mise run setup
```

`setup` installs dependencies and builds the dashboard.

## Run it locally

```sh
mise run worker-dev
```

This serves the Worker at `http://127.0.0.1:8787` with three generated
projects: `rotta`, `acme/web` and `inbox`. The dashboard is at
`http://127.0.0.1:8787/` and MCP at `http://127.0.0.1:8787/mcp`.
`mise run worker-dev -- --port 8788` picks another port. Ctrl-C stops it.

Every request runs as the `ROTTA_DEV_EMAIL` in `packages/worker/.dev.vars`,
which is written with `dev@example.com` the first time. The data lives in
`packages/worker/.wrangler/state` and survives restarts, so anything you or an
agent writes stays until you reset it.

Summaries are off locally. To try them, start it with
`ROTTA_DEV_AI=1 mise run worker-dev`. That binds Workers AI on the Cloudflare
account `cf` is signed in to, and the requests run on that account.

### Work on the dashboard

```sh
mise run web-dev
```

This runs the same Worker with Vite in front of it at `http://127.0.0.1:5173`,
hot-reloading `packages/dashboard/src`, and opens the page. Writes from the
page or from an agent show up on an open page as they happen. The Worker's
output goes to `packages/worker/.wrangler/rotta-dev-server.log`. Ctrl-C stops
both.

Read the [dashboard's README](packages/dashboard/README.md) before you write
components. It lays out the app, its tests and the Effect UI it's built on.

One checkout runs one dev server at a time. A second `web-dev`, `worker-dev`
or `data:reset` refuses while the first is running. If a run was killed, the
next one stops whatever it left behind and starts fresh.

### Reset or resize the data

Stop the dev server, then:

```sh
mise run data:reset
```

This clears the local state, including projects and items added since, and
generates the data again. `--size large` adds enough plans and notes to judge
layout and density, and `--seed <n>` gives you different data. The same
arguments always give the same plans, tasks, and notes, IDs included:

```sh
mise run data:reset -- --size large --seed 7
```

### Look at a real project

If you run your own rotta server, you can copy one of your projects into the dev
server. Pull it into a scratch store, then push it while `worker-dev` or
`web-dev` is running:

```sh
scratch="$(mktemp -d)"
bin/rotta-dev pull <project> https://rotta.example.com --dir "$scratch"
bin/rotta-dev push <project> http://127.0.0.1:8787 --dir "$scratch"
```

The pull signs you in through your browser. Add `--replace` to the push to
overwrite a project the dev server already has, such as the generated
`rotta`. Both ends have to have run the same migrations -- if they haven't,
the command refuses and says which side is behind, so pull from a checkout at
the version your server runs. `mise run data:reset` puts the generated data
back.

## Try a change with an agent

Start `worker-dev`, then connect agents to it from a scratch home: a
temporary directory standing in for your home, so setup installs this
checkout's integrations there and leaves your own agents alone. Point `HOME`,
every XDG variable and each agent's config directory inside it. Resolve Node
first: `bin/rotta-dev` runs `mise which node`, which fails once `HOME` points
at the scratch home, because mise's trust records stay in your real home.

```sh
checkout="$PWD"
node="$(mise which node)"
S="$(mktemp -d)"
export HOME="$S" XDG_CONFIG_HOME="$S/.config" XDG_DATA_HOME="$S/.local/share" XDG_CACHE_HOME="$S/.cache"
export CLAUDE_CONFIG_DIR="$S/.claude" CODEX_HOME="$S/.codex" PI_CODING_AGENT_DIR="$S/.pi/agent"
unset ROTTA_MCP_URL ROTTA_PROJECT   # these would win over the scratch config
mkdir -p "$CODEX_HOME"   # codex refuses a CODEX_HOME that doesn't exist
"$node" "$checkout/packages/cli/src/main.ts" setup --url http://127.0.0.1:8787 --from "$checkout"
```

Start `claude`, `codex`, `pi` or `agy` from that shell. The relay runs this
checkout's CLI from source, and Claude Code and pi load the checkout's
integrations in place. Codex and Antigravity copy their plugins, so run setup
again after changing `harness/codex` or `harness/antigravity`. Each agent needs its own model sign-in in the
scratch home: sign in again, or pass an API key in the environment. Run
`"$node" "$checkout/packages/cli/src/main.ts" identify` there to see which
server and project a session will use.

To point one session of your installed integration at the dev server
instead, without changing any files, set the URL for that session:
`ROTTA_MCP_URL=http://127.0.0.1:8787/mcp claude`, or `pi`. Codex starts the
relay without your shell's environment, so this doesn't work for Codex. The
session runs your installed CLI, not this checkout's.

### Use your checkout every day

`mise run dogfood`, from a `main` checkout, runs `rotta setup --from` the
checkout for each of Claude Code, Codex, pi and Antigravity on your `PATH`,
with this checkout's CLI as the relay. Claude Code and pi load the checkout in
place, so each `git pull` is the version you run; Codex and Antigravity copy
their plugins, so run dogfood again after pulling. It refuses on any other
branch, since every session would run that branch's code.

It uses the server URL already in your rotta config file. The first time,
pass it: `mise run dogfood -- --url https://rotta.example.com`. Arguments
after `--` go to `rotta setup`, such as harness names to set up only those.
Setup records mise's Node through the link for its major version, such as
`installs/node/24`, so run dogfood again after a major Node upgrade.

## Checks and tests

```sh
mise run lint       # typecheck every package, then oxlint and shellcheck
mise run test       # every suite below
mise run fmt        # format with oxfmt
mise run ci         # what CI runs
mise run cli-build  # compile the CLI's binaries into dist/
```

CI runs on every pull request. First it packs the worker, the CLI and the
CLI's platform packages as they'd be published, which builds the CLI's
binaries. It installs `examples/cloudflare` and the CLI from those tarballs
outside the workspace, typechecks the example and dry-runs its deploy.
Against a build of the example, it runs the deployment smoke test and the
push and pull tests, through the packed CLI, which runs the binary for the
machine CI runs on. Then `lint`, `test` one suite at a time, and
`fmt-check`. `mise run ci` runs the same sequence. `examples/cloudflare`
depends on the worker at its release version, and the example job fails when
the two differ.

| Task            | Runs                                | Covers                                                                                                  |
| --------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `test:packages` | `packages/core`, `server` and `cli` | The core on Node SQLite, MCP registration, prime rendering, push and pull, the CLI's binary, install.sh |
| `test:workerd`  | `tests/workerd`                     | The core on Durable Object SQLite                                                                       |
| `test:worker`   | `packages/worker`                   | The Worker in workerd: authentication, authorization, projects, storage                                 |
| `web-test`      | `packages/dashboard`                | The dashboard's Stories, Scenes and Plays, in Node with no DOM                                          |
| `test:mcp`      | `tests/mcp`                         | The MCP tools end to end, against the Worker under `cf dev`, fresh per file                             |

To run one file, pass its path to vitest in that package:

```sh
pnpm --filter @rotta/core exec vitest run test/claims.test.ts
pnpm --dir tests/mcp exec vitest run claims
```

### Where a new test goes

- **Core behavior:** `packages/core/test/`, directly against the operation or
  the model. `@rotta/core/testing` has the shared frontier fixture.
- **Tool surface:** add coverage in `tests/mcp/` too. Start servers with
  `launcher.ts`. `createClient(url, project)` in `client.ts` gives you `tool`
  for setup calls that should succeed, `callTool` to read a refusal, and
  `request` for protocol calls.
- **Storage:** a case that edits a project's or the directory's storage
  directly goes in `packages/worker/test/`, through `runInDurableObject` or
  `onDirectory` from `test/helpers.ts`.
- **push and pull:** `packages/cli/test/`.
- **Dashboard:** a Story, Scene or Play beside the component, as
  `<Component>.story.test.ts`, `.scene.test.ts` or `.play.test.ts`.

In integration tests, treat ids as opaque: pass back what a call returned.
Assert on refusal codes and the fields you care about, and leave error prose
and whole tool outputs out of snapshots.

## Make a change

### A tool

A tool's name, title and description are in `tools` in
`packages/core/src/operations/index.ts`, its input and output schemas in
`packages/core/src/tools/`, and its operation in
`packages/core/src/operations/`. The server registers it in
`packages/server/src/tools.ts`. Change these together, then the prime text that
tells agents about the tool, then search the repo for anything that still
describes the old behavior -- `prime/`, `harness/`, `skills/` and `docs/`.

The prime tests catch most of what gets missed.
`packages/server/test/primeContent.test.ts` checks that prime names every tool
and frontier reason, that the topic index matches the files, and that the
instructions fit Claude Code's length limit. `prime.test.ts` renders every
topic for every harness. `tests/mcp/prime-config.test.ts` and
`prime-prompts.test.ts` check what the server sends.

### The database

Add a migration as the next-numbered module in
`packages/core/src/schema/migrations/`, like `0005_<name>.ts`, whose default
export is the Effect that applies it, and list it in `index.ts` there. The
directory's migrations are in `packages/core/src/directory/migrations/`. Never
edit a migration that has shipped: databases that already ran it won't run it
again.

Derived views live in `packages/core/src/schema/views.ts`. Change them there,
with no migration -- views are dropped before pending migrations run and
recreated whenever they're missing or different. Durable Object SQLite allows
at most five terms in one chain of `UNION` or `UNION ALL`, so keep each chain
within that.

### The procedures agents follow

`prime/` is everything agents read from the server: `header.md` is the
instructions sent when an agent connects, and each topic the `prime` tool
serves is `<topic>.md`, with an optional `<topic>.<harness>.md` appended for
one harness and shared pieces in `partials/`. They ship to every project that
uses rotta, so write them for any repo: the steps, the calls, the refusals,
and only the rules a capable agent would otherwise miss. Don't link to this
repo's docs from them.

The topics are Mustache templates that change with the harness and the
project's configuration, such as its models and `after_task` and `after_run`
hooks. Read what a changed topic renders with that configuration set and
unset. The Worker bundles `prime/` when it builds, so restart `worker-dev` to
see your edits through an agent.

### Dependencies

Edit a `package.json` and run any task, and `pnpm-lock.yaml` updates to match.
Commit the two together -- CI installs from the lockfile as it is and fails
when they disagree. `effect` and every `@effect/*` package share one exact
version, set in the `pnpm-workspace.yaml` catalog, so depend on them as
`catalog:`. A new package directory goes in `pnpm-workspace.yaml` and in
`[deps.js]` in `mise.toml`.

## Release

Maintainers cut releases from a clean, up-to-date `main` with `mise run release`.
It bumps the shared `YYYY.M.N` version in `@michaeldwan/rotta-worker`, `rotta`,
`@michaeldwan/pi-rotta`, both plugin manifests, and `examples/cloudflare`,
then commits, tags `v<version>`, and pushes. The CLI's four platform packages,
`@michaeldwan/rotta-<os>-<cpu>`, have no files to bump: packing writes them
at the CLI's version.

The tag triggers `.github/workflows/release.yml`, which runs CI. CI builds
the CLI's binaries on a macOS runner, ad-hoc signs the darwin ones, and runs
each binary's tests on a runner of its own platform, Intel macOS and arm64
Linux included. The release publishes those binaries in the platform
packages, then the other three packages, to npm with
provenance (`next` for suffixed tags like `-rc.1`, `latest` otherwise). Last,
it creates a GitHub release with the binaries, their `SHA256SUMS`, and the
worker's, rotta's and pi-rotta's tarballs. `install.sh` and
`mise use -g github:michaeldwan/rotta` install from that release. The publish
job runs in the `npm` environment, which waits for a maintainer to approve
it. Already published versions are skipped so re-runs are safe.

Each package publishes through npm trusted publishing, which npm sets up
only for a package it already has. Before the first release that publishes
a new package, such as a platform package for a new platform, a maintainer
signed in to npm runs `mise run npm-trust`. It publishes a placeholder,
version 0.0.0, of each package npm lacks, then makes `release.yml` the
trusted publisher of each package without one. A new trusted publisher
expires unless a publish uses it within 2 days, so cut the release soon
after. `mise run release` refuses while npm lacks a platform package.

To test packing and publishing locally against a registry such as
[verdaccio](https://verdaccio.org):

```sh
mise run pack                                        # tarballs in dist/, the platform packages' in dist/platforms/
mise run publish -- --registry http://127.0.0.1:4873 # pack and publish
```

(`--provenance` only works in CI and is omitted locally.)

## Open a pull request

Run `mise run ci` first. In the description, say what changed and why, in
plain sentences, for a reviewer who hasn't seen your branch. Include anything
you checked by hand, like a dashboard change you tried in `web-dev`.

Write commit subjects as what rotta does now, in the imperative -- "Expire claims that their holder stops renewing", "Run the dev loop
on the Worker with generated data". The body says what changed in behavior and
why, in short paragraphs. Pull requests are squash-merged, so the title
becomes the commit on `main`: write it the same way.

Report security problems privately, as [SECURITY.md](SECURITY.md) describes.
