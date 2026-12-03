# Agents

things has integrations for Claude Code, pi and Codex. Each one connects your
agent to your things server over MCP, adds commands for planning, executing
and triage, and tells the server which project the session works in and who's
making each change. Any other MCP client can connect too -- see
[Other MCP clients](#other-mcp-clients).

Everything here installs from a clone of things, as in the
[README](../README.md#get-started):

```sh
git clone https://github.com/michaeldwan/things ~/src/things
cd ~/src/things
mise settings experimental=true
mise install
```

## Install

Your agent finds the server through `THINGS_MCP_URL`. Add it to your shell
profile with your hostname, or with `http://127.0.0.1:8787/mcp` for the server
`mise run worker-dev` runs on your machine:

```sh
export THINGS_MCP_URL=https://things.example.com/mcp
```

A server on Cloudflare sits behind Cloudflare Access, so you sign in once per
agent: the agent opens the Access login in your browser and you sign in with an
email your Access policy allows. The server on your machine has no sign-in.

<details>
<summary><strong>Claude Code</strong></summary>

```sh
claude plugin marketplace add ~/src/things
claude plugin install things@things
```

This adds the clone as a plugin marketplace named `things` and installs its
`things` plugin. Start Claude Code from a shell where `THINGS_MCP_URL` is set,
run `/mcp`, pick the `things` server and sign in.

To update, pull the clone, refresh the marketplace and the plugin, then restart
Claude Code:

```sh
git -C ~/src/things pull
claude plugin marketplace update things
claude plugin update things@things
```

</details>

<details>
<summary><strong>pi</strong></summary>

```sh
pi install ~/src/things/harness/pi
```

pi loads the extension from the clone. Start pi in a repo, run `/mcp`, choose
`things` and sign in.

The extension only adds things to a session that has a project. In a session
without one there's no `things` server and no `/things-*` commands -- see
[Choose a project](#choose-a-project).

To update, pull the clone, then start a new session or run `/reload`:

```sh
git -C ~/src/things pull
```

To try the extension for one session without installing it, start pi with
`pi -e ~/src/things/harness/pi`.

</details>

<details>
<summary><strong>Codex</strong></summary>

Run the install script from the clone, then sign in:

```sh
cd ~/src/things
scripts/install-codex
codex mcp login things
```

The script needs `codex` and `node` on your PATH. It adds a
`[mcp_servers.things]` entry to `~/.codex/config.toml` (or
`$CODEX_HOME/config.toml`) and installs the `things` plugin from the clone.
The rest of your Codex config stays as it was. If Codex can't load the file
afterward, the script puts the old one back and prints Codex's error.

Codex stores the server URL in that entry, so the script reads
`THINGS_MCP_URL` when it runs and Codex ignores the variable after that. To
switch servers, run the script again with the new URL:

```sh
THINGS_MCP_URL=http://127.0.0.1:8787/mcp scripts/install-codex
```

Codex gets its request headers from a script in the clone,
`harness/codex/scripts/project-header`, so keep the clone where it is. If you
move it, run `scripts/install-codex` again from the new place.

To update, pull the clone and run the script again. Codex installs a plugin by
copying it, so running the script is what picks up the new version:

```sh
cd ~/src/things
git pull
scripts/install-codex
```

</details>

## Check the connection

Open your agent in a repo and ask it to call the things `prime` tool with the
`reference` topic. A connected session gets back things' reference for types,
goals and claims.

If the reply says the session names no project, the server is reachable and
the session needs a project -- see [Choose a project](#choose-a-project). If
the agent has no things tools at all, check that `THINGS_MCP_URL` was set in
the shell you started the agent from and that you've signed in. Without the
variable, Claude Code's `/mcp` lists the `things` server as failed with
"Missing environment variables: THINGS_MCP_URL", pi shows a warning when the
session starts and adds no `things` server or commands, and
`scripts/install-codex` stops before changing anything. In pi, also
check that the repo has a project.

## Commands

| Procedure | Claude Code               | pi                        | Codex                     |
| --------- | ------------------------- | ------------------------- | ------------------------- |
| Plan      | `/things:plan`            | `/things-plan`            | `$things:plan`            |
| Execute   | `/things:execute <id>...` | `/things-execute <id>...` | `$things:execute <id>...` |
| Triage    | `/things:triage`          | `/things-triage`          | `$things:triage`          |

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

1. `THINGS_PROJECT` in the environment you start the agent from.
2. The repo's `things.project` git config.
3. The name of the repo `origin` points at, the last part of its URL without
   `.git`. Both `git@github.com:acme/web.git` and `https://github.com/acme/web`
   give `web`.

The integration reads the project once, when the session connects, so start a
new session after you change it. A session that ends up with no project --
outside a git repo with no `THINGS_PROJECT`, say -- gets only the `prime` tool
in Claude Code and Codex, which explains how to choose one. pi leaves things
out of that session.

To share one project across several repos, set the same name in each:

```sh
git -C ~/src/web config things.project acme
git -C ~/src/api config things.project acme
```

To give a repo a different name, set the one you want the same way. Two repos
with the same name -- a `web` from two different owners, say -- share a project
until you give one of them its own.

Git config lives in the clone's `.git/config`, so every worktree of that
clone shares it, and another clone -- on another machine, say -- needs its
own.

For a single session, set the variable when you start the agent:

```sh
THINGS_PROJECT=acme claude
```

Outside a git repo, you can set it for a directory in its `mise.toml`, which
mise loads when you're in that directory:

```toml
[env]
THINGS_PROJECT = "acme"
```

**Names.** A project name is one or more `/`-separated parts of ASCII letters,
digits, `.`, `_` and `-`, like `web` or `acme/web`. A part can't be empty, or
only `.`, `..`, `_` or `-`. Names match regardless of case, and a project keeps
the case it was created with. A name the server hasn't seen is a new project:
connecting and reading create nothing, and the first write creates it, so a
misspelled name becomes a separate project once the agent writes. When a name
breaks these rules, the integration sends no project.

**Codex.** Codex starts the header script without your environment, so
`THINGS_PROJECT` doesn't reach it. A Codex session's project comes from the
repo's `things.project` git config, then `origin`. Outside a git repo, run
`git init` in the directory and set `things.project`.

## Who made each change

Every write records who made it, in five parts:

- **user** -- the person: the email you signed in to Cloudflare Access with,
  in lowercase.
- **host** -- the machine: `THINGS_HOST` when it's set, otherwise the hostname
  up to its first dot, so `studio.local` is recorded as `studio`.
- **agent** -- the MCP client's name without its version. Codex is recorded as
  `codex`.
- **model** -- the model the agent was running.
- **session** -- the agent's own session id, so you can find the conversation
  that made a change.

Each integration reports what it can see:

|             | host                       | model                               | session                      |
| ----------- | -------------------------- | ----------------------------------- | ---------------------------- |
| Claude Code | `THINGS_HOST`, or hostname | --                                  | Claude Code's session id     |
| pi          | `THINGS_HOST`, or hostname | the current model, as `provider/id` | pi's session id              |
| Codex       | hostname                   | sent by Codex with each call        | sent by Codex with each call |

The Claude Code plugin can't see the model, so its writes leave it out. Its
session id is read when the server connects, and after `/clear` writes carry
the earlier session's id until Claude Code reconnects. pi reconnects the server
when you switch models, so later writes carry the new one. Codex's header
script always uses the hostname.

Reads return these parts as `created_by` and `updated_by` on each thing, and
as `claimed_by` on claimed work.

## Other MCP clients

Any client that speaks MCP over Streamable HTTP can use things. Point it at
`https://things.example.com/mcp` -- the path is exactly `/mcp` -- and send
these headers:

- `X-Things-Project: <name>` on every request, named by the
  [rules above](#choose-a-project). Without it the server offers only `prime`.
  A name that breaks the rules gets HTTP 400 with code `validation`.
- `Content-Type: application/json` and
  `Accept: application/json, text/event-stream`. Access needs
  `text/event-stream` in `Accept` to handle the request as Streamable HTTP.
- Optionally `X-Things-Host`, `X-Things-Session` and `X-Things-Model`, which
  become the host, session and model of each write. The server reads them on
  every request.

The agent part comes from your client's `clientInfo.name`. A request with no
`clientInfo` records only the user.

The server speaks two MCP revisions:

- **`2025-11-25`**, with sessions. An `initialize` asking for any other version
  gets `2025-11-25` back. A session belongs to the project that opened it, so
  keep sending the same `X-Things-Project` for its life; another project gets 404.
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

**Sign-in.** On Cloudflare, a request without a token gets a 401 with a
`WWW-Authenticate` header pointing at OAuth metadata from Access. Your client
runs the MCP authorization flow against it: it registers itself with dynamic
client registration, opens the Access login in a browser with PKCE, and takes
the code on a redirect to `localhost` or a loopback address. Access is set up
to allow only those redirects, so the client needs a browser on the same
machine. `mise run worker-dev` needs no sign-in.
