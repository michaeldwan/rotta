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

`things` is a task store driven by agents over MCP, with a dashboard for
humans. A Cloudflare Worker serves one Durable Object per project and signs
people in with GitHub. Follow the [Cloudflare deployment guide](docs/CLOUDFLARE.md)
to run a server, or [try it locally](#try-it-locally) without an account.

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

## Installing the integrations

Use the MCP endpoint of a server you have access to. Set
`THINGS_MCP_URL=https://<hostname>/mcp` in the environment you launch Claude Code
or pi from, or pass it to the Codex installer. Keep the URL in your shell or
user configuration. If you install from a private GitHub repository, set up
Git credentials first. For HTTPS, run `gh auth login` and `gh auth setup-git`.

### Claude Code

```sh
claude plugin marketplace add michaeldwan/things
claude plugin install things@things
```

The marketplace on the default branch lists the plugin. To update, refresh the
marketplace, then the plugin, and restart Claude Code:

```sh
claude plugin marketplace update things
claude plugin update things@things
```

Claude Code checks the marketplace copy it already has when you run
`claude plugin update`. Refresh the marketplace first. GitHub installations
pick up a new plugin copy when its manifest version changes.

### pi

```sh
pi install git:github.com/michaeldwan/things
```

Run `pi update git:github.com/michaeldwan/things` to refresh the package.
If `pi list` shows a tagged things package from an earlier install, remove
that entry before installing this one. The root `package.json` points pi at
`harness/pi`, which has no runtime dependencies.

### Codex

From a checkout, run:

```sh
THINGS_MCP_URL="https://<hostname>/mcp" scripts/install-codex
```

Run the installer again to change the saved URL or refresh the skills.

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

Each integration sends the project as `X-Things-Project`.

- **Claude Code:** the marketplace lists `harness/claude-code`. Its plugin adds
  the server and `/things:plan`, `/things:execute`, `/things:triage`. Tools are
  `mcp__plugin_things_things__<tool>`. Without a project header the server
  offers only `prime`, explaining opt-in. Claude Code runs the plugin's
  `headersHelper` in the plugin's directory, so the helper finds the session's
  repository from the working directory of its parent, the Claude Code process.
  A Claude Code-only repo can set the project in `.claude/settings.json` `env`;
  set `THINGS_MCP_URL` in the shell before starting Claude Code. If unset,
  Claude Code reports the missing variable in `claude mcp list`.
- **pi:** the extension registers `mcp__things__<tool>` and the matching skills
  and prompt templates when the session has a project and `THINGS_MCP_URL`. Its
  `description` names the server in pi's system prompt. Keep default codemode
  exposure so scripts can read the server's instructions. pi reports a missing URL
  when a project is selected. A project-local `things` MCP config takes
  precedence. Remove stale entries before using the extension.
- **Codex:** `scripts/install-codex [<checkout>]`, which `mise run dogfood`
  runs, writes the `things` server into `~/.codex/config.toml` at
  `THINGS_MCP_URL` as of installing, replacing any earlier one, with the
  checkout's `harness/codex/scripts/project-header` as its
  `http_headers_helper`, and installs the plugin in `harness/codex` for
  the `things:plan`, `things:execute` and `things:triage` skills. Codex runs the
  helper in the session's directory with a minimal environment, and its output
  takes precedence over the server's other header settings. Run the script
  again to update the saved URL or the copied skills.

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

### Installing integrations from a checkout

Install [mise](https://mise.jdx.dev), then run these commands in the repository:

```sh
mise install
THINGS_MCP_URL="https://<hostname>/mcp" mise run dogfood
```

`dogfood` updates the integrations in your user configuration. It installs for
each of `claude`, `pi` and `codex` on PATH and reports any it skips. It points
the Claude Code and Codex marketplaces at the checkout and installs pi from
`harness/pi`. If you installed pi from GitHub, remove that package with
`pi remove git:github.com/michaeldwan/things` before installing the checkout
copy. The separate pi RPC worker package has [its own setup](harness/pi-subagents/README.md).

### Versioning the extensions

Run `mise run extensions:version` to bump the Claude Code, Codex and pi
manifests together to the next `YYYY.M.N` version. Review and commit the
manifest changes. The command only edits those three files.

## Try it locally

Clone the repository and run `mise install`, then `mise run worker-demo`.
On Intel macOS, export `MISE_ENV=darwin-x64` in your shell before running mise
to install pnpm from npm.

Open the printed dashboard URL and use the printed agent commands to connect
to the `things` project. With Codex, the checkout's Git project must resolve to
`things` to see the demo snapshot. The Worker starts with an empty store. The
first MCP write creates the project. To start with data from a self-contained SQLite
project snapshot you own, run `mise run worker-demo -- /path/to/snapshot.db`.
Ctrl-C discards the demo state.

Use `mise run worker-dev` for a local Worker that keeps state between runs.
[Set up the local identity](docs/CLOUDFLARE.md#local-development) before
starting it. Both commands run on loopback without a Cloudflare account.

## Node development server

`mise run serve-dev` runs the Node server from source on `127.0.0.1:7719`.
`THINGS_WEB_PORT` overrides the port. The store defaults to this checkout's
`storage/dev` and starts empty. Pass `--dir` to the source CLI to use a
different store. A second server on the same store or port fails.

```text
config.json
directory.db
projects/<project>.db
backups/<project>/things-<UTC time>-<reason>.db
backups/@directory/things-<UTC time>-<reason>.db
backups/@hosted/<hosted project>/things-<UTC time>-replaced.db
server.lock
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

`node packages/cli/src/main.ts dash [project]` opens a project's dashboard on the server running on
the store, found through `server.lock`. The project defaults to
`THINGS_PROJECT`; with neither, it opens the project list. `--print` prints the
URL without opening it.

`node packages/cli/src/main.ts alias <project> <alias>` gives a project another name it answers to
wherever a project is named: the `X-Things-Project` header, dashboard paths and
the CLI's project arguments. `node packages/cli/src/main.ts unalias <alias>` removes it. Project names
and aliases share one namespace and are case-insensitive: an alias in any case
names its project. Both write `directory.db` and can run beside the Node server.

Every write's user on the local server is the store owner: `config.json`'s
`owner`, else `$USER`. Dashboard status writes record that user alone. The owner
is provenance, not authentication or project selection. This is a loopback
service, not an authenticated remote endpoint.

The source CLI supports `serve`, `dash`, `push`, `pull`, `alias`, `unalias`
plus `--help` and `--version`. Agents use MCP for graph operations and prime.

## Development and scratch verification

Verify behavior on a dev or scratch store. If you need hosted project data
for development, a person can run `pull` and sign in through the browser.
Name the server and project to pull into this checkout's dev store.

```sh
node packages/cli/src/main.ts pull <project> https://<hostname>
```

To refresh the project, add `--replace`. This saves a local recovery snapshot
before replacing the project's rows. See [copying a project](#copying-a-project-to-or-from-a-hosted-server).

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

Use `codex -c 'mcp_servers.things.url="http://127.0.0.1:7719/mcp"'` with the
installed Codex integration. Its Git project selection still applies. Check
for additional MCP configurations pointing at production. The pi worktree extension registers before an installed copy.

`mise run web-dev` gives frontend HMR on 5173 over the worktree's dev server.
`mise run ci` mirrors CI. Individual suites are listed in [AGENTS.md](AGENTS.md).

## Copying a project to or from a hosted server

Run `push` and `pull` from the checkout to copy a whole project between
a local store and a hosted server.

```sh
node packages/cli/src/main.ts push <project> <server> [--as <name>] [--replace] [--snapshot <file>] [--dir <store>]
node packages/cli/src/main.ts pull <project> <server> [--as <name>] [--replace] [--dir <store>]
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
  `node packages/cli/src/main.ts push <project> <server> --snapshot <file> --replace`.
- `pull --replace` backs the local project up into `backups/<project>/` with
  reason `prepull`. It can run while the Node server has the project open; the
  server reads the new rows from then on. To put the old rows back, restore
  that backup as [recovery](docs/ARCHITECTURE.md#backups-and-recovery)
  describes.

Each prints the saved file's path as `saved`. Both files stay until you delete
them.

Push takes a fresh SQLite snapshot, so it can run while the Node server has
the project open. `--snapshot <file>` sends an existing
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

## Execution config

Optional `config.json` in the Node store sets model tiers and prompt hooks:

```json
{
  "owner": "md",
  "models": {"standard": "provider/standard-model"},
  "hooks": {"after_task": "Run the project's per-unit review", "after_run": "Review the combined final diff"},
  "harness": {"pi": {"models": {"standard": "provider/pi-standard"}}}
}
```

Overrides merge per key. An absent tier uses the executor's session model;
an empty harness value suppresses its global value. Absent or empty hooks
render no step, but project checks still run. Supported harness keys are
`claude-code`, `codex` and `pi`. Execution-topic rendering refuses unsupported harness
overrides and multiline model IDs. Missing config means no overrides.

## Going deeper

- [docs/WORKFLOW.md](docs/WORKFLOW.md) -- the model and the cycle.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) -- storage, operations and hosts.
- [docs/CLOUDFLARE.md](docs/CLOUDFLARE.md) -- hosted deployment, auth and secrets.
- [AGENTS.md](AGENTS.md) -- contributor conventions, checks and safety boundaries.
