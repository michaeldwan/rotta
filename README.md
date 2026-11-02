# things

A task system your coding agents can actually be trusted to drive.

You hand work to agents. They lose the thread between sessions, close things that
were never verified, rediscover the same bug twice, and hand you a "ready" queue
that's half-blocked. The problem isn't the agents -- it's that the place they
track work is a markdown file or a ticket system built for humans, with no notion
of what's pickable, what blocks what, or what "done" means.

The agent starts cold every session. If the worker doesn't remember, the
work-state can't live in the worker: not in the conversation, not in one agent's
head, not in a markdown file the next agent has to read end-to-end before it knows
which 5% mattered. It has to live outside -- in something queryable and structured
that hands the agent what's relevant to the work in front of it. The conversation
is disposable; the store is what persists.

`things` is a local task store driven by agents over MCP, with a dashboard for
humans. A local server serves one SQLite database per project. No account or cloud
service is required. A Cloudflare host (`packages/worker`) serves the same app
from one Durable Object per project, with GitHub sign-in inside the Worker.
Follow the [Cloudflare deployment guide](docs/CLOUDFLARE.md)
for the GitHub OAuth app, secrets, deployment and client connections.

## The loop you drive by talking

The cycle is **capture → plan → execute → delivery review → land**. Planning
and delivery review take your attention; execution runs autonomously. The full
account is in [docs/WORKFLOW.md](docs/WORKFLOW.md).

```mermaid
flowchart LR
    capture["capture<br/>anything, zero friction"] --> plan["plan<br/>your intent → a plan"]
    plan --> execute["execute<br/>autonomous"]
    execute -->|"verification passes"| review["delivery review<br/>did it achieve your objective?"]
    review -->|"refine -- normal, not failure"| plan
    review -->|"you call it good"| land["land<br/>wrap up, plan closed"]

    classDef you fill:#e8d44d22,stroke:#b89b00,stroke-width:2px
    classDef system fill:#4d9de022,stroke:#2b6cb0
    class plan,review you
    class capture,execute,land system
```

**Capture** costs one call: a bug, an idea, a friction. It lands as a note under
the work it came from, or in the inbox, and waits -- out of the way, never lost.

**Plan** turns your request into a parent carrying goals and child work, filed
in one transaction. Each goal pairs an outcome with a walkable verification.
You approve the target. A fresh agent reviews whether a cold reader could ship
it from the repo and graph alone. Anything load-bearing still stuck in the chat
gets put into the plan.

**Execute** picks ready work, claims it, reads its full context, builds and
checks it. It reassesses notes as tasks land, finishes in-scope corrections, and
records why other work is deferred before final review. Tasks are steps, not
independently graded outcomes. Work that could have been requested on its own is
a nested plan with its own goals. Once the combined changes pass project checks
and every goal has been verified against what shipped, the given plan is
`reviewable` and comes back to you, still open.

**Delivery review** puts the finished thing and explicitly deferred notes
in front of you. Did the declared outcomes achieve your objective? Is it what
you wanted? Refinement goes back through planning -- one plan for the work, not
one per round of feedback.

**Land** is yours to trigger: a merge, a submitted PR, a published draft,
whatever completion means in the project. Earlier approval isn't permission to
push or publish. The tool won't close a plan over unresolved open descendants.

In Claude Code, start with `/things:plan`, `/things:execute <id> [<id>...]`,
or `/things:triage`. In pi, use `/things-plan`, `/things-execute <id> [<id>...]`,
or `/things-triage`. These entry points load the current procedure from MCP.
The executor coordinates worktrees, implementers, commits, checks and goal
verification; the server stores the graph and enforces its gates.

## Context rides the graph

Context on a plan, in its body and comments, applies to everything under it.
Someone picking up a task three levels deep finds the plans and tasks above it
in `ancestor_ids`, and reads them by `show`ing those ids. Pin "use a single
table for this" to the plan and the implementer reads it without anyone
re-explaining it. Comments append new context without rewriting the goal being
worked toward.

**Identify the value, define the outcome, diff the world to make it happen.**
Planning fixes a target and a first path to reach it. From there **the target
holds still, the path is free to reroute** as the work teaches you. You **verify
the outcome, not the implementation**, so execution can change how without
changing what for.

This kills untrustworthy ready queues, plans only their authors can run,
checkbox "done", context lost between sessions, and discoveries filed into the
void. An achieved stamp binds to the goal text it blessed: changing that text
invalidates it instead of leaving a checkbox ticked over a different target.

## The model

Three authored types:

- **note** -- something noticed but not adopted as work; no goals, never ready.
- **task** -- a step under an open task or plan; no goals, closes on the
  executor's judgment and message.
- **plan** -- work with goals; closes only when every goal is achieved and no
  descendant remains open.

Status is `open`, `done` or `canceled`. Progress is derived as `frontier`:
`ready`, `blocked`, `reviewable`, or the status itself for notes and terminal
work. `frontier_reasons` names the work or goal to deal with. Claims mark work
as in use without changing its frontier, and plain `ready` excludes them. A
claim expires 30 minutes after the last call carrying its token, so work an
agent abandons returns to `ready` on its own.

A project is a hard database boundary, not a git repo or a scope filter. Several
repos can share a project. Thing IDs are integers within it: `#42` in prose,
`42` in tool input. An imported thing keeps its old ID in the `thing_oid`
property, which `list`'s properties filter finds. No operation crosses project
databases.

### MCP operations, not shell commands

Call the tool named by the operation with the JSON input shown. The project
comes from the MCP connection, never from these inputs. This example files a
plan and its two steps in a fresh scratch project:

```text
apply {"ops":[
  {"op":"create","ref":"$p","title":"Add email signup","type":"plan","goals":[{"outcome":"Visitors can sign up for email","verification":"Submit the signup form in a test environment and confirm the address is recorded"}]},
  {"op":"create","ref":"$schema","title":"Schema and migration","type":"task","parent":"$p"},
  {"op":"create","ref":"$endpoint","title":"Signup endpoint","type":"task","parent":"$p"},
  {"op":"link","source":"$schema","target":"$endpoint","type":"blocks"}
]}
```

Use the returned IDs in subsequent calls. In a fresh project's first batch,
these are plan 1 and tasks 2 and 3; goal 1 is numbered within its plan. After
agreement and plan review, the approval and reads look like:

```text
approve_goals {"id":1}
tree {"ids":[1]}
ready {"targets":[1]}
show {"ids":[2]}
```

Task 2 is ready; task 3 waits on it. `show` sends the plan above task 2 in
`ancestors`, once per call however many items share it, as its title, summary
and children; `show {"ids":[1]}` reads its body.
`apply`, `tree`, `ready` and `show` return `{items:[...]}`. This is a shape
example, not a request to file demo work in your real backlog.

## Installing

Each release is a standalone `things` executable, published on the repo's
GitHub releases for macOS 13 or later (Apple Silicon and Intel) and Linux
(x64 and arm64, glibc). You need [mise](https://mise.jdx.dev) installed and
activated, the GitHub CLI, and `claude` or `pi` for the agent you use.

The repo is private, so every install goes through your GitHub login:

```sh
gh auth login
gh auth setup-git
```

mise finds the `gh` login token itself to download releases. `gh auth
setup-git` makes git use the same login, which Claude Code and pi need to
clone the repo over HTTPS. Claude Code can use an SSH key for github.com
instead.

### The server

```sh
mise use -g --postinstall "things service install" github:michaeldwan/things
```

This installs the newest release for your platform and adds the tool to
`~/.config/mise/config.toml`:

```toml
[tools]
"github:michaeldwan/things" = { version = "latest", postinstall = "things service install" }
```

mise runs the `postinstall` hook after each fresh install, with the new
version's `things` first on PATH. The first install registers the server with
launchd, and `mise upgrade github:michaeldwan/things` installs the next
release and re-registers the server on the new binary. `latest` skips
prereleases. On Linux, leave out `--postinstall` and run `things serve` under
your system's supervisor.

### Keeping the server running

Agents reach `things serve` on port 7720, so something has to keep it running.
On macOS, that's `things service install` -- the hook above runs it, and you
can run it yourself:

```sh
things service install
```

It writes `~/Library/LaunchAgents/dev.things.serve.plist` and loads it, so
launchd starts `things serve` at login and restarts it if it exits. The agent
runs the `things` binary you ran the command with and logs to
`~/Library/Logs/things-serve.log`. `http://127.0.0.1:7720/` then lists the
store's projects, and the log says where it's serving. The store directory is
created on first start.

The agent serves the store and port `things serve` would use in the shell you
ran the command from: `--dir`, else `THINGS_DIR`, else `~/.config/things`, and
`THINGS_WEB_PORT`, else 7720. To change either, run `things service install`
again with the new setting; it replaces the loaded agent, including one written
by hand under the same label. The postinstall hook runs it in the shell you
run mise from, so an upgrade uses that shell's `THINGS_DIR` and
`THINGS_WEB_PORT`. `things service uninstall` stops the server and
removes the agent, leaving the store and the log alone.

Under another supervisor, run the installed `things serve` in the foreground
and restart it after an update.

### Claude Code

```sh
claude plugin marketplace add michaeldwan/things
claude plugin install things@things
```

The marketplace is `.claude-plugin/marketplace.json` on the repo's default
branch. The plugin carries the release's version, so Claude Code takes a new
copy only when a release bumps it, and that copy is the default branch's
plugin at the time, which can be newer than the release. To update, refresh the marketplace, then
the plugin, and restart Claude Code:

```sh
claude plugin marketplace update things
claude plugin update things@things
```

`claude plugin update` alone checks the marketplace copy Claude Code already
has, so it reports no update until the marketplace is refreshed.

### pi

pi installs from a release tag. Use the version of your installed `things`:

```sh
things --version   # things 2026.10.1
pi install git:github.com/michaeldwan/things@v2026.10.1
```

pi doesn't check the version before updating a git package, so it stays on the
tag you name. To update, run `pi install` again with the new release's tag; it
replaces the old entry. The repo's root `package.json` points pi at
`harness/pi`, which has no runtime dependencies.

### Project selection and integrations

Each integration works out the session's project when it connects, in this
order:

1. `THINGS_PROJECT` in the environment the agent starts in, for example from a
   repo's `mise.toml`. Codex doesn't pass its environment to its headers
   helper, so the Codex integration skips this.

   ```toml
   [env]
   THINGS_PROJECT = "my-project"
   ```

2. The `things.project` git config of the session's repository, which every
   worktree shares: `git config things.project my-project`.
3. The repository name from the `origin` remote's URL: `things` for
   `git@github.com:me/things.git` or `https://github.com/me/things`.

A name a header can't carry as written -- printable ASCII without surrounding
spaces, up to 200 characters -- names no project.

Project names have one or more `/`-separated segments containing letters,
digits, `.`, `_` or `-`; no segment can be empty, `.`, `..`, `_` or `-`.
They're case-insensitive: `Things` names the project `things`, which keeps the
case of its database's file name. A project's first MCP write creates its
database and returns `created_project`. Connecting and reading create none.
`THINGS_PROJECT` can also be one of a project's aliases, which reaches that
project under its own name.

Each integration sends the project as `X-Things-Project`. Claude Code and pi
connect to `THINGS_MCP_URL`, default `http://127.0.0.1:7720/mcp`:

- **Claude Code:** the marketplace lists `harness/claude-code`. Its plugin adds
  the server and `/things:plan`, `/things:execute`, `/things:triage`. Tools are
  `mcp__plugin_things_things__<tool>`. Without a project header the server
  offers only `prime`, explaining opt-in. Claude Code runs the plugin's
  `headersHelper` in the plugin's directory, so the helper finds the session's
  repository from the working directory of its parent, the Claude Code process.
  A Claude Code-only repo can set the project in `.claude/settings.json` `env`;
  set URL overrides in the shell.
- **pi:** the extension registers `mcp__things__<tool>` and the matching skills
  and prompt templates only when the session has a project, with a `description`
  that pi's system prompt lists the server by. Keep default codemode exposure,
  which lets scripts read the server's instructions. A project-local `things`
  MCP config takes precedence; remove stale entries pointing at an old endpoint
  before using the extension's registration.
- **Codex:** `scripts/install-codex [<checkout>]`, which `mise run dogfood`
  runs, writes the `things` server into `~/.codex/config.toml` at
  `THINGS_MCP_URL` as of installing, replacing any earlier one, with the
  checkout's `harness/codex/scripts/project-header` as its
  `http_headers_helper`, and installs the plugin in `harness/codex` for
  the `things:plan`, `things:execute` and `things:triage` skills. Codex runs the
  helper in the session's directory with a minimal environment, and its output
  takes precedence over the server's other header settings. A trusted repo's
  `.codex/config.toml` can point its `[mcp_servers.things]` at another server.
  Codex installs a plugin by copying it, so run the script again after changing
  the skills.

Each also sends who's writing, as far as it can see it. Values keep printable
ASCII only, up to 200 characters, and a header without a value isn't sent.

- `X-Things-Host`: `THINGS_HOST` when set, else the hostname up to its first
  dot, since the domain can change with the network. A Claude Code remote
  session (`CLAUDE_CODE_REMOTE` or `CLAUDE_CODE_REMOTE_SESSION_ID` set) sends
  `claude-code-remote` instead of its container's hostname.
- `X-Things-Session`: pi's session id. Claude Code doesn't pass its session id
  to the plugin's `headersHelper`, so the helper sends
  `CLAUDE_CODE_REMOTE_SESSION_ID` in a remote session, else the `sessionId`
  from the file Claude Code keeps for its process,
  `~/.claude/sessions/<pid>.json` (under `CLAUDE_CONFIG_DIR` when set). The
  helper runs once per connection, so after `/clear` writes carry the earlier
  session's id until Claude Code reconnects.
- `X-Things-Model`: pi's current model as `provider/id`; the extension
  reconnects with the new value after `/model`. Claude Code's helper can't see
  the model, so the plugin doesn't send this header.

Codex's helper can't see the session or model either, so it sends neither
header. Codex sends both on every tool call instead, as `session_id` and
`model` in the call's `_meta["x-codex-turn-metadata"]`, and the server records
those when the headers are absent.

No integration runs CLI agent commands or session-start hooks. Custom MCP
clients need the URL and `X-Things-Project` header. The server supports
2026-07-28 stateless requests and 2025-11-25 sessions. Each write records who
made it as separate parts: the store owner as user, the `clientInfo` name
without its version as agent (`codex` for Codex's `codex-mcp-client`), and
host, session and model from the headers above. Reads return `created_by`,
`updated_by` and a claim's `claimed_by` as objects of the parts that are set,
like `{"user":"md","host":"laptop","agent":"pi","session":"…"}`. Claim
ownership uses the opaque token returned by `claim`, not protocol-session
identity.

### Installing main from a checkout

To run unreleased code from `main`, install from a checkout instead of a
release. This needs mise. Put the agents you use (`claude`, `pi` or `codex`)
on your PATH to install their integrations:

```console
$ git clone https://github.com/michaeldwan/things && cd things
$ mise install           # installs Node 24, pnpm and bun
$ mise run dogfood       # installs `things` into ~/bin, plus the agent plugins
```

`mise run dogfood` is `mise run binstall` followed by the Claude Code plugin,
pi extension and Codex installs for agents available on PATH. It names each
agent it skips and leaves that agent's integration files alone. A failed
integration command stops the task with its error. It updates user settings
and the shared CLI/server, so use it only for an authorized install from
`main`, never to verify a branch. The separate pi RPC worker package is
described in [harness/pi-subagents/README.md](harness/pi-subagents/README.md).

`mise run binstall` builds the dashboard and compiles the CLI with bun into
`~/bin/things`, one executable with the MCP prime text, version and dashboard
built in. Like a release, it serves `THINGS_DIR`, or `~/.config/things`, by
default; its version reads `dev <commit> <time>`. Dependencies install through
mise with the frozen lockfile. The installer refuses an unrelated existing
`~/bin/things` or a symlink -- it doesn't move it to a fallback name.

binstall restarts a loaded `dev.things.serve` agent onto the new install, but
doesn't change which binary the agent runs. Run `~/bin/things service install`
once to move the agent from a release install to the checkout install, and
`things service install` from the release to move it back.

dogfood points the `things` marketplace at the checkout, replacing a GitHub
one, and installs pi from `harness/pi` in place, so pi edits reach the next
session or `/reload`. It leaves a release install of pi alone: run
`pi remove git:github.com/michaeldwan/things` first, so only the checkout copy
loads. For Codex it runs `scripts/install-codex`, which writes the `things`
server into `~/.codex/config.toml` with the checkout's headers helper and
points Codex's `things` marketplace at the checkout.

## Serving and storage

The installed `things serve` binds `127.0.0.1:7720`; `THINGS_WEB_PORT` overrides
the port. It serves until SIGINT or SIGTERM. A second server on the store, or
another process holding the port, fails rather than replacing it or choosing
another port.

The store is `--dir`, else `$THINGS_DIR`, else `~/.config/things`. A CLI run
from source, or compiled from a checkout without `--production`, defaults to
that checkout's `storage/dev` instead, even with `THINGS_DIR` set.

```text
config.json
directory.db
projects/<project>.db
backups/<project>/things-<UTC time>-<reason>.db
backups/@directory/things-<UTC time>-<reason>.db
backups/@hosted/<hosted project>/things-<UTC time>-replaced.db
server.lock
summary-command/
```

`directory.db` holds the store's users, projects and project aliases. The
store's first open registers every project already in `projects/`, and a
project's first write registers it. A database added to `projects/` while
the server runs is registered by its next request that names a project or
lists them, and a database renamed in another case renames its project. The store owner is a user in it.

A `/` in a project's name becomes `+` in database and backup paths. Routes use
the name with its slashes:

- `/` -- project list; `/<project>/` -- dashboard.
- `/<project>/-/<id>` -- thing detail, with imported-alias redirects.
- `/<project>/-/api/` -- project API; `/_/` -- server routes.
- `/<alias>/...`, or a project's name in another case -- redirects to the same
  path under the project's own name.
- `/mcp` -- MCP for the header-selected project.

`things dash [project]` opens a project's dashboard on the server running on
the store, found through `server.lock`. The project defaults to
`THINGS_PROJECT`; with neither, it opens the project list. `--print` prints the
URL without opening it.

`things alias <project> <alias>` gives a project another name it answers to
wherever a project is named: the `X-Things-Project` header, dashboard paths and
the CLI's project arguments. `things unalias <alias>` removes it. Project names
and aliases share one namespace and are case-insensitive: an alias in any case
names its project. Both write `directory.db`, so they can run while
`things serve` does.

Every write's user on the local server is the store owner: `config.json`'s
`owner`, else `$USER`. Dashboard status writes record that user alone. The owner
is provenance, not authentication or project selection. This is a loopback
service, not an authenticated remote endpoint.

The hosted server (`packages/worker`) is the authenticated one: it records the
person GitHub signed in, matched by a verified email against its deployment's
people. Point a harness at it with `THINGS_MCP_URL=https://<domain>/mcp`;
Claude Code and pi sign in through GitHub in a browser. Dashboard sessions and
MCP refresh grants last 30 days and slide while used. Stand-up steps are in the
[Cloudflare deployment guide](docs/CLOUDFLARE.md). `things push` and
`things pull` copy a project between this store and a hosted server; see
[Copying a project to or from a hosted server](#copying-a-project-to-or-from-a-hosted-server).

The supported commands are `serve`, `service install|uninstall`, `dash`,
`backup create|list|prune`, `import`, `push`, `pull`, `alias`, `unalias`,
`--help` and `--version`. Agents use MCP for graph operations and prime; there
are no CLI `new`, `ready`, `show`, `init` or `prime` commands.

## Development and scratch verification

Never test branch code against the live store or install it over the live
`~/bin/things`. Opening a database can migrate it or update its views. Read the real
backlog over MCP, but verify behavior on a dev or scratch store.

`mise run serve-dev` seeds `storage/dev` from each project's newest TS backup
snapshot, and the directory's newest, then serves source on port 7719.
`mise run data:seed` is idempotent; `mise run data:reset` replaces a marked
seed with fresh snapshots and refuses while it may be served. Seeding reads
backup files, never source databases, and copies no config or lockfile. The optional arguments let both tasks use
scratch destinations and scratch backup sources -- see [AGENTS.md](AGENTS.md).

For an empty scratch store, from a checkout:

```sh
scratch="$(mktemp -d)"
THINGS_WEB_PORT=7719 node packages/cli/src/main.ts serve --dir "$scratch/store"
```

Stop with Ctrl-C. Use a free test port if 7719 is already held; don't stop an
unrelated listener. Point a branch's harness integration at that server:

```sh
THINGS_PROJECT=demo THINGS_MCP_URL=http://127.0.0.1:7719/mcp \
  claude --plugin-dir harness/claude-code
THINGS_PROJECT=demo THINGS_MCP_URL=http://127.0.0.1:7719/mcp \
  pi -e ./harness/pi
```

Without the URL override, both connect to live. Check for additional MCP
configurations pointing there; don't use `--strict-mcp-config` to isolate the
Claude Code plugin, since it drops its server too. Restrict shell access in
test agent sessions. The pi worktree extension registers before an installed
copy, which then adds nothing.

`mise run web-dev` gives frontend HMR on 5173 over the worktree's dev server.
`mise run web-live` gives HMR on 5174 over the installed live server already
running. It never starts, stops or replaces that server, and its status writes
are real. Use it only for authorized inspection of real-data layouts, never
for branch backend verification. Dev pages carry a data-source pill; built
pages don't.

Checks: `mise run ci` mirrors CI; `mise run compile` produces this machine's
executable. Individual suites and scratch-install guidance are in
[AGENTS.md](AGENTS.md).

## Backups

The installed CLI can create, list and prune project backups; each command
accepts a project or operates on all projects when omitted. For a scratch
store with a project created through MCP:

```sh
node packages/cli/src/main.ts backup create demo --dir "$scratch/store"
node packages/cli/src/main.ts backup list demo --dir "$scratch/store"
node packages/cli/src/main.ts backup prune demo --dir "$scratch/store"
```

Each emits JSON lines with project, path, reason, time and size. Listing opens
no database. Snapshots are self-contained, including writes in WAL. serve
checks at startup and every ten minutes, taking a periodic snapshot when the
newest periodic backup is more than two hours old. Existing databases with
pending migrations get a `premigrate` backup before migration.
`things pull --replace` takes a `prepull` backup of the rows it replaces.

Retention keeps all backups younger than 24 hours, then the newest per UTC day
until 72 hours old. Older backups are deleted. A `prepull` backup is the
exception: retention never deletes it. A startup backup failure stops
serve; a runtime failure is retried and appears in `/_/status` and the dashboard.
Recovery and legacy-file handling are in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#backups-and-recovery).

## Copying a project to or from a hosted server

`things push` copies a whole project from this store to a hosted server.
`things pull` copies a hosted project into this store.

```sh
things push <project> <server> [--as <name>] [--replace] [--snapshot <file>]
things pull <project> <server> [--as <name>] [--replace]
```

`<project>` is the source: a local project for push, a hosted one for pull, by
name or alias. `<server>` is the hosted server's URL, such as
`https://things.example.com`. Every row moves as it is, with its id: things,
edges, comments, goals, history, claims, summaries and the id counter. Nothing
is merged, and aliases stay behind. The copy takes the source project's own
name unless `--as` names it.

A destination that doesn't exist is created. One that already has things is
refused and left unchanged unless `--replace`. A replace saves the
destination's rows first, then replaces them only if they haven't changed
since the save, so a write that lands in between refuses the run:

- `push --replace` downloads the hosted rows into a project database under
  `backups/@hosted/<hosted project>/`. To put them back, push that file:
  `things push <project> <server> --snapshot <file> --replace`.
- `pull --replace` backs the local project up into `backups/<project>/` with
  reason `prepull`. It can run while `things serve` has the project open; the
  server reads the new rows from then on. To put the old rows back, restore
  that backup as [recovery](docs/ARCHITECTURE.md#backups-and-recovery)
  describes.

Each prints the saved file's path as `saved`. Retention never deletes either
file: it stays until you delete it.

Push sends a fresh backup of the project, taken as `backup create` takes one,
so it can run while `things serve` does. `--snapshot <file>` sends an existing
backup file instead; `<project>` then names the hosted project unless `--as`
does, and the store needs no project by that name. A database in WAL mode,
which one in `projects/` is once a server or a command has opened it, is
refused as a live database.

Both ends must have run the same migrations. A refusal says which end is
behind. Pull is also refused when the hosted project doesn't exist.

A server that isn't on loopback must be https. Each run signs you in through
the browser, and no token is stored. A Worker under `cf dev` on loopback needs
no sign-in. Each command prints one JSON line with the project, the server and
the row count per table. A refusal prints a message on stderr and exits
non-zero.

## Migrating from the Go version

If your things live in the old Go store (`~/.config/things/things.db`), clone
or pull this repo, check out `main`, start an agent in it, and give it this
prompt:

```text
Follow scripts/migrate/SKILL.md to migrate this machine's Go things store.
```

The agent installs the TS server, proposes how to split your scopes into
projects and waits for your answer, does a dry run, imports, and verifies every
imported thing against a snapshot of the Go store. The Go store isn't modified,
so rolling back means restoring the old `~/bin/things` binary.

## Execution config

Optional store-level `config.json` sets model tiers, prompt hooks and the
summary command:

```json
{
  "owner": "md",
  "models": {"standard": "provider/standard-model"},
  "hooks": {"after_task": "Run the project's per-unit review", "after_run": "Review the combined final diff"},
  "harness": {"pi": {"models": {"standard": "provider/pi-standard"}}},
  "summaries": {"command": ["/usr/bin/env", "MAX_THINKING_TOKENS=0",
    "/abs/path/claude", "-p", "--model", "sonnet",
    "--system-prompt", "You write summaries.", "--tools", "",
    "--strict-mcp-config", "--no-session-persistence"]}
}
```

Overrides merge per key. An absent tier uses the executor's session model;
an empty harness value suppresses its global value. Absent or empty hooks
render no step, but project checks still run. Supported harness keys are
`claude-code`, `codex` and `pi`. Execution-topic rendering refuses unsupported harness
overrides and multiline model IDs. Missing config means no overrides.

`summaries.command` turns on summaries: `serve` runs it to summarize every
thing with a body, writing the prompt on stdin and keeping stdout. Reads send
each summary while it matches the thing's title, body and goal outcomes: on
`list`, `tree` and `ready` rows, ancestors in `show`, edge entries, and in the
dashboard's detail pane. Otherwise `summary` is null. Without the command,
nothing is generated, and only summaries already stored and current are sent.
`serve` reads it at startup, and launchd's PATH lacks mise installs, so
give the program as an absolute path. The command runs in the store's empty
`summary-command/` directory, so Claude Code doesn't take the server's working
directory, `/` under launchd, as its project and set off macOS privacy prompts. The flags above keep each run to a few
seconds and out of Claude's session history: without them Claude Code thinks
first, loads its own prompt and tools, and saves every run as a session.
Sonnet rather than Haiku: checked against the source text, Haiku's summaries
got state wrong, such as reporting unmerged work as merged.

## Going deeper

- [docs/WORKFLOW.md](docs/WORKFLOW.md) -- the model and the cycle.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) -- storage, operations and hosts.
- [docs/CLOUDFLARE.md](docs/CLOUDFLARE.md) -- hosted deployment, auth and secrets.
- [AGENTS.md](AGENTS.md) -- contributor conventions, checks and safety boundaries.
