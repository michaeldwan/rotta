# Contributing

This is for working on rotta itself. Using rotta needs no clone: the
[README](README.md#get-started) deploys it from npm and installs the agent
integrations from GitHub and npm.

Everything here runs on your machine: the same Worker you'd deploy, under
`cf dev`, filled with generated projects. There's no account or sign-in. For
how the pieces fit together, see [Architecture](docs/architecture.md).

## Set up

You'll need [mise](https://mise.jdx.dev). It installs Node 24 and pnpm, runs
the tasks, and installs dependencies before each task runs. That last part is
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

Things have no summaries locally. To try them, start it with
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

This clears the local state, including projects and things added since, and
generates the data again. `--size large` adds enough plans and notes to judge
layout and density, and `--seed <n>` gives you different data. The same
arguments always give the same things, ids included:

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

Start `worker-dev`, then start your agent from the checkout with the dev
server's URL. The integrations have no default server, and a `ROTTA_MCP_URL`
in your shell profile points at your own deployment, so set it for the session.
Check too that no other MCP configuration your agent loads names a `rotta`
server on your deployment, or the session's writes land there.

Claude Code and pi load the integration straight from the checkout:

```sh
ROTTA_PROJECT=rotta ROTTA_MCP_URL=http://127.0.0.1:8787/mcp \
  claude --plugin-dir harness/claude-code
ROTTA_PROJECT=rotta ROTTA_MCP_URL=http://127.0.0.1:8787/mcp \
  pi -e ./harness/pi
```

Codex uses the integration you've installed (see
[Connect agents](docs/connect-agents.md)), so point it at the dev server for
the session:

```sh
codex -c 'mcp_servers.rotta.url="http://127.0.0.1:8787/mcp"'
```

Codex copies the plugin when it's installed. To try changes to
`harness/codex`, run `scripts/install-codex` with `CODEX_HOME` set to a
scratch directory. It writes the `rotta` server to
`$CODEX_HOME/config.toml` with `ROTTA_MCP_URL` -- or to
`~/.codex/config.toml` when `CODEX_HOME` isn't set -- and installs the plugin
from the checkout.

### Use your checkout every day

`mise run dogfood`, from a `main` checkout, installs the integrations from
the checkout instead of from GitHub and npm, for each of Claude Code, pi and
Codex on your PATH. Claude Code and pi load the checkout in place, so each
`git pull` is the version you run; Codex copies the plugin, so run dogfood
again after pulling. It refuses on any other branch, since every session
would run that branch's integration code.

Codex needs `ROTTA_MCP_URL` set when you run it. If you installed pi's
`npm:pi-rotta`, remove it first with `pi remove npm:pi-rotta`.

## Checks and tests

```sh
mise run lint       # typecheck every package, then oxlint
mise run test       # every suite below
mise run fmt        # format with oxfmt
mise run ci         # what CI runs
```

CI runs on every pull request. First it packs the worker and the CLI as
they'd be published, installs `examples/cloudflare` and the CLI from those
tarballs outside the workspace, typechecks the example and dry-runs its
deploy. Against a build of the example, it runs the deployment smoke test and
the push and pull tests, through the packed CLI. Then `lint`,
`test` one suite at a time, and `fmt-check`. `mise run ci` runs the same
sequence. `examples/cloudflare` depends on the worker at its release version,
and the example job fails when the two differ.

| Task            | Runs                                | Covers                                                                      |
| --------------- | ----------------------------------- | --------------------------------------------------------------------------- |
| `test:packages` | `packages/core`, `server` and `cli` | The core on Node SQLite, MCP registration, prime rendering, push and pull   |
| `test:workerd`  | `tests/workerd`                     | The core on Durable Object SQLite                                           |
| `test:worker`   | `packages/worker`                   | The Worker in workerd: authentication, authorization, projects, storage     |
| `web-test`      | `packages/dashboard`                | The dashboard's Stories, Scenes and Plays, in Node with no DOM              |
| `test:mcp`      | `tests/mcp`                         | The MCP tools end to end, against the Worker under `cf dev`, fresh per file |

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

Three packages are published to npm, all at one `YYYY.M.N` version:

| Package                     | From              | What it is                              |
| --------------------------- | ----------------- | --------------------------------------- |
| `@michaeldwan/rotta-worker` | `packages/worker` | The Worker a deployment repo depends on |
| `rotta`        | `packages/cli`    | `rotta push` and `rotta pull`           |
| `pi-rotta`                  | `harness/pi`      | The pi extension                        |

`@rotta/core`, `@rotta/server` and `@rotta/dashboard` stay private; the
worker and CLI builds bundle them. The Claude Code and Codex plugins aren't
published anywhere: they install from this repo on GitHub, and update when
their manifest's `version` changes.

To cut a release, from a clean `main` that matches `origin/main`:

```sh
mise run release
```

It sets the next version -- `2026.12.1`, then `2026.12.2`, starting over each
month -- in the three packages, both plugin manifests and
`examples/cloudflare`'s dependency on the worker. Then it commits, tags
`v<version>` and pushes both.

The tag starts `.github/workflows/release.yml`. It checks the tag against the
versions, runs the CI checks, then packs the three packages and publishes
them to npm with provenance, through npm's trusted publishing. A tag with a
suffix, such as `v2026.12.1-rc.1`, publishes under npm's `next` dist-tag and
as a GitHub prerelease; any other under `latest`. A package already on npm at
that version is skipped, so rerunning a release that failed partway is safe.
Once all three are on npm, it creates the GitHub release with the tarballs
attached.

To check packing and publishing without npm, publish to a local registry,
such as [verdaccio](https://verdaccio.org):

```sh
mise run pack                                        # tarballs in dist/
mise run publish -- --registry http://127.0.0.1:4873 # pack, then publish
```

`--provenance` only works in CI, so leave it out locally.

### The first release

npm's trusted publishing can only be set up for a package that already
exists. So the first time, each package is published by hand, once:

1. Make the GitHub repo public. The plugin marketplaces and
   `pi install https://github.com/...` need it, and npm provenance links to
   it.
2. Run `mise run release`. The workflow's publish step fails, since npm
   doesn't have the packages yet and has no trusted publisher for them.
3. Sign in with `npm login`, as an account that can publish under the
   `@michaeldwan` scope, and publish the tagged commit from a clean checkout:

   ```sh
   git switch --detach v<version>
   mise run publish -- --registry https://registry.npmjs.org/
   ```

   npm asks for a one-time password if your account requires one.

4. Re-run the failed workflow run. It skips the three packages, which npm
   now has, and creates the GitHub release. It publishes nothing, so it
   doesn't yet show that trusted publishing works.
5. On npmjs.com, open each package's **Settings** and add a trusted
   publisher: GitHub Actions, this repository, and the workflow file
   `release.yml`. Under **Allowed actions**, allow `npm publish`: the
   workflow publishes directly, and without it npm allows only staged
   publishing. A new trusted publisher expires if it hasn't published
   within 2 days, so add them right before you cut the next release.
6. Cut the next release with `mise run release`, and check that its publish
   job published all three packages. That is the first publish through the
   trusted publishers.
7. Then set each package's publishing access to require two-factor
   authentication and disallow tokens, so only the workflow can publish.

From then on, `mise run release` and the workflow do everything.

## Open a pull request

Run `mise run ci` first. In the description, say what changed and why, in
plain sentences, for a reviewer who hasn't seen your branch. Include anything
you checked by hand, like a dashboard change you tried in `web-dev`.

Write commit subjects as what rotta does now, in the imperative -- "Expire claims that their holder stops renewing", "Run the dev loop
on the Worker with generated data". The body says what changed in behavior and
why, in short paragraphs. Pull requests are squash-merged, so the title
becomes the commit on `main`: write it the same way.

Report security problems privately, as [SECURITY.md](SECURITY.md) describes.
