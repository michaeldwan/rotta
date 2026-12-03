# Agents

rotta has integrations for Claude Code, pi and Codex. Each one connects your
agent to your rotta server over MCP, adds commands for planning, executing
and triage, and tells the server which project the session works in and who's
making each change. Any other MCP client can connect too -- see
[Other MCP clients](#other-mcp-clients).

Each integration installs from the rotta repo on GitHub or from npm. None
needs a copy of the repo.

## Install

Your agent finds the server through `ROTTA_MCP_URL`. There's no default, so
add it to your shell profile with your deployment's hostname:

```sh
export ROTTA_MCP_URL=https://rotta.example.com/mcp
```

The server sits behind Cloudflare Access, so you sign in once per agent: the
agent opens the Access login in your browser and you sign in with an email
your Access policy allows.

To try rotta against a [deployment repo run locally](cloudflare.md#run-the-deployment-repo-locally),
use `http://127.0.0.1:8787/mcp` instead. It needs no sign-in.

### Claude Code

```sh
claude plugin marketplace add michaeldwan/rotta
claude plugin install rotta@rotta
```

This adds the repo as a plugin marketplace named `rotta` and installs its
`rotta` plugin. `michaeldwan/rotta` clones over SSH when you have GitHub SSH
keys set up. Without them, use the HTTPS URL:

```sh
claude plugin marketplace add https://github.com/michaeldwan/rotta.git
```

Start Claude Code from a shell where `ROTTA_MCP_URL` is set, run `/mcp`,
pick the `rotta` server and sign in.

To update, refresh the marketplace, update the plugin, then restart Claude
Code:

```sh
claude plugin marketplace update rotta
claude plugin update rotta@rotta
```

### pi

```sh
pi install npm:pi-rotta
```

This installs the [`pi-rotta`](../harness/pi/README.md) package from npm.
Start pi in a repo, run `/mcp`, choose `rotta` and sign in.

The extension only connects a session that has a project. In a session
without one there's no `rotta` server and no `/rotta-*` commands -- see
[Choose a project](#choose-a-project).

To update, run this, then start a new session or run `/reload`:

```sh
pi update npm:pi-rotta
```

You can install from GitHub instead, with
`pi install https://github.com/michaeldwan/rotta`, and update with
`pi update https://github.com/michaeldwan/rotta`.

### Codex

Install the plugin, which adds the `$rotta:*` skills:

```sh
codex plugin marketplace add michaeldwan/rotta
codex plugin add rotta@rotta
```

Codex doesn't read `ROTTA_MCP_URL`, and the plugin can't name your server,
so add the server to `~/.codex/config.toml` yourself, with your hostname:

```toml
[mcp_servers.rotta]
url = "https://rotta.example.com/mcp"
http_headers_helper = '"${CODEX_HOME:-$HOME/.codex}"/plugins/cache/rotta/rotta/*/scripts/project-header'
```

Then sign in:

```sh
codex mcp login rotta
```

`http_headers_helper` runs the plugin's `scripts/project-header` from where
Codex installed it, to send the session's project with each connection.

**A custom `CODEX_HOME`.** If your Codex config lives somewhere other than
`~/.codex`, put that directory's absolute path in place of
`${CODEX_HOME:-$HOME/.codex}`, inside the double quotes, such as
`'"/home/alice/codex"/plugins/cache/rotta/rotta/*/scripts/project-header'`.
The quotes keep a path with spaces in one piece; the `*` stays outside them.
Codex runs the helper without `CODEX_HOME` in its environment, so the
`${CODEX_HOME:-...}` part always means `~/.codex`.

To switch servers, change `url` in `config.toml`. For one session, pass it
on the command line instead:

```sh
codex -c 'mcp_servers.rotta.url="https://rotta-team.example.com/mcp"'
```

To update, refresh the marketplace, which installs the plugin's new version
in place of the old one:

```sh
codex plugin marketplace upgrade rotta
```

## Check the connection

Open your agent in a repo and ask it to call the rotta `prime` tool with the
`reference` topic. A connected session gets back rotta's reference for types,
goals and claims.

If the reply says the session names no project, the server is reachable and
the session needs a project -- see [Choose a project](#choose-a-project). If
the agent has no rotta tools at all, check that `ROTTA_MCP_URL` was set in
the shell you started the agent from and that you've signed in. Without the
variable, Claude Code's `/mcp` lists the `rotta` server as failed with
"Missing environment variables: ROTTA_MCP_URL", pi shows a warning when the
session starts and adds no `rotta` server or commands. Codex reads its URL
from `config.toml` instead, so check the `[mcp_servers.rotta]` entry there
and run `codex mcp login rotta` again. In pi, also check that the repo has a
project.

## Commands

| Procedure | Claude Code              | pi                       | Codex                    |
| --------- | ------------------------ | ------------------------ | ------------------------ |
| Plan      | `/rotta:plan`            | `/rotta-plan`            | `$rotta:plan`            |
| Execute   | `/rotta:execute <id>...` | `/rotta-execute <id>...` | `$rotta:execute <id>...` |
| Triage    | `/rotta:triage`          | `/rotta-triage`          | `$rotta:triage`          |

- **Plan** works out a plan with you and files it once you agree on its goals.
- **Execute** builds the plans or tasks you name, start to finish, and brings
  plans back to you for review.
- **Triage** goes through the project's backlog with you: what's open,
  blocked, stale or unplanned.

Each command tells the agent to load its procedure from the server's `prime`
tool, so the steps come from the server you're connected to, and they change
when you update the server. The commands are skills too, so asking in plain
words -- "let's plan this", "triage the backlog" -- loads the same procedure.

The server also offers the procedures as MCP prompts, for clients that start
work from prompts: `planning`, `execute` and `triage`. `execute` takes `ids`,
with several separated by commas. A session with no project has no prompts.

## Choose a project

A project is one backlog: its own plans, tasks and notes, and its own page on
the dashboard. Each session works in one project, which the integration picks
when the session connects, in this order:

1. `ROTTA_PROJECT` in the environment you start the agent from.
2. The repo's `rotta.project` git config.
3. The name of the repo `origin` points at, the last part of its URL without
   `.git`. Both `git@github.com:acme/web.git` and `https://github.com/acme/web`
   give `web`.

The integration reads the project once, when the session connects, so start a
new session after you change it. A session that ends up with no project --
outside a git repo with no `ROTTA_PROJECT`, say -- gets only the `prime` tool
in Claude Code and Codex, which explains how to choose one. pi leaves rotta
out of that session.

To share one project across several repos, set the same name in each:

```sh
git -C ~/src/web config rotta.project acme
git -C ~/src/api config rotta.project acme
```

To give a repo a different name, set the one you want the same way. Two repos
with the same name -- a `web` from two different owners, say -- share a project
until you give one of them its own.

Git config lives in the clone's `.git/config`, so every worktree of that
clone shares it, and another clone -- on another machine, say -- needs its
own.

For a single session, set the variable when you start the agent:

```sh
ROTTA_PROJECT=acme claude
```

Outside a git repo, you can set it for a directory in its `mise.toml`, which
mise loads when you're in that directory:

```toml
[env]
ROTTA_PROJECT = "acme"
```

**Names.** A project name is one or more `/`-separated parts of ASCII letters,
digits, `.`, `_` and `-`, like `web` or `acme/web`. A part can't be empty, or
only `.`, `..`, `_` or `-`. Names match regardless of case, and a project keeps
the case it was created with. A name the server hasn't seen is a new project:
connecting and reading create nothing, and the first write creates it, so a
misspelled name becomes a separate project once the agent writes. When a name
breaks these rules, the integration sends no project.

**Codex.** Codex starts the header script without your environment, so
`ROTTA_PROJECT` doesn't reach it. A Codex session's project comes from the
repo's `rotta.project` git config, then `origin`. Outside a git repo, run
`git init` in the directory and set `rotta.project`.

## Who made each change

Every write records who made it, in five parts:

- **user** -- the person: the email you signed in to Cloudflare Access with,
  in lowercase.
- **host** -- the machine: `ROTTA_HOST` when it's set, otherwise the hostname
  up to its first dot, so `studio.local` is recorded as `studio`.
- **agent** -- the MCP client's name without its version. Codex is recorded as
  `codex`.
- **model** -- the model the agent was running.
- **session** -- the agent's own session id, so you can find the conversation
  that made a change.

Each integration reports what it can see:

|             | host                      | model                               | session                      |
| ----------- | ------------------------- | ----------------------------------- | ---------------------------- |
| Claude Code | `ROTTA_HOST`, or hostname | --                                  | Claude Code's session id     |
| pi          | `ROTTA_HOST`, or hostname | the current model, as `provider/id` | pi's session id              |
| Codex       | hostname                  | sent by Codex with each call        | sent by Codex with each call |

The Claude Code plugin can't see the model, so its writes leave it out. Its
session id is read when the server connects, and after `/clear` writes carry
the earlier session's id until Claude Code reconnects. pi reconnects the server
when you switch models, so later writes carry the new one. Codex's header
script always uses the hostname.

Reads return these parts as `created_by` and `updated_by` on each thing, and
as `claimed_by` on claimed work.

## Other MCP clients

Any client that speaks MCP over Streamable HTTP can use rotta. Point it at
`https://rotta.example.com/mcp` -- the path is exactly `/mcp` -- and send
these headers:

- `X-Rotta-Project: <name>` on every request, named by the
  [rules above](#choose-a-project). Without it the server offers only `prime`.
  A name that breaks the rules gets HTTP 400 with code `validation`.
- `Content-Type: application/json` and
  `Accept: application/json, text/event-stream`. Access needs
  `text/event-stream` in `Accept` to handle the request as Streamable HTTP.
- Optionally `X-Rotta-Host`, `X-Rotta-Session` and `X-Rotta-Model`, which
  become the host, session and model of each write. The server reads them on
  every request.

The agent part comes from your client's `clientInfo.name`. A request with no
`clientInfo` records only the user.

The server speaks two MCP revisions:

- **`2025-11-25`**, with sessions. An `initialize` asking for any other version
  gets `2025-11-25` back. A session belongs to the project that opened it, so
  keep sending the same `X-Rotta-Project` for its life; another project gets 404.
- **`2026-07-28`**, stateless. Each request carries `MCP-Protocol-Version`,
  `Mcp-Method`, `Mcp-Name` for a named call, and `_meta` with the protocol
  version, `clientInfo` and `clientCapabilities`. Headers that don't match the
  request get JSON-RPC error -32020.

A request outside a session with no `MCP-Protocol-Version` gets 400, and one
naming a version the server doesn't speak gets JSON-RPC error -32022 listing
the supported ones.

The instructions in the `initialize` or `server/discover` result describe the
tools and end with the project the session is in, marked `(new)` until its
first write. Tool results come back as `structuredContent` with the same JSON
as text, and `prime` returns text only. A failed call comes back with
`isError: true` and one JSON object holding `code`, `message` and the details.

**Sign-in.** A request without a token gets a 401 with a
`WWW-Authenticate` header pointing at OAuth metadata from Access. Your client
runs the MCP authorization flow against it: it registers itself with dynamic
client registration, opens the Access login in a browser with PKCE, and takes
the code on a redirect to `localhost` or a loopback address. Access is set up
to allow only those redirects, so the client needs a browser on the same
machine.
