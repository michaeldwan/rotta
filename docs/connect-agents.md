# Connect agents

rotta integrates with [Claude Code](https://github.com/anthropics/claude-code),
[pi](https://pi.dev), and [Codex](https://github.com/openai/codex). Each
integration connects your agent to your server over MCP, adds commands for
planning, executing, and triage, and tells the server which project you're in
and who made each change. Any other Streamable HTTP MCP client can connect too;
see [Other MCP clients](#other-mcp-clients).

None of the integrations need a clone of this repo.

## Install

For **Claude Code** and **pi**, export your server's `/mcp` URL in your shell
profile and open a new shell (Codex reads its URL from `config.toml` instead):

```sh
export ROTTA_MCP_URL=https://rotta.example.com/mcp
```

Each agent signs in once in your browser through Cloudflare Access using an
email your Access policy allows.

To point an agent at a
[local deployment](cloudflare.md#run-the-deployment-repo-locally), use
`http://127.0.0.1:8787/mcp` instead (no sign-in required).

### Claude Code

```sh
claude plugin marketplace add michaeldwan/rotta
claude plugin install rotta@rotta
```

`michaeldwan/rotta` clones over SSH if you have GitHub SSH keys configured;
otherwise use the HTTPS URL:

```sh
claude plugin marketplace add https://github.com/michaeldwan/rotta.git
```

Start Claude Code from a shell with `ROTTA_MCP_URL` set, run `/mcp`, pick
`rotta`, and sign in.

**Update:**

```sh
claude plugin marketplace update rotta
claude plugin update rotta@rotta
```

Then restart Claude Code.

### pi

```sh
pi install npm:@michaeldwan/pi-rotta
```

Start pi in a repo, run `/mcp`, choose `rotta`, and sign in. The extension
([`@michaeldwan/pi-rotta`](../harness/pi/README.md)) only activates in sessions that resolve
to a project. See [Choose a project](#choose-a-project).

**Update:**

```sh
pi update npm:@michaeldwan/pi-rotta
```

Then start a new session or run `/reload`. (You can also install directly from
GitHub with `pi install https://github.com/michaeldwan/rotta` and update with
`pi update https://github.com/michaeldwan/rotta`.)

### Codex

Install the plugin to add the `$rotta:*` skills:

```sh
codex plugin marketplace add michaeldwan/rotta
codex plugin add rotta@rotta
```

Codex doesn't read `ROTTA_MCP_URL`, so add the server to `~/.codex/config.toml`
with your hostname:

```toml
[mcp_servers.rotta]
url = "https://rotta.example.com/mcp"
http_headers_helper = '"${CODEX_HOME:-$HOME/.codex}"/plugins/cache/rotta/rotta/*/scripts/project-header'
```

Then sign in:

```sh
codex mcp login rotta
```

`http_headers_helper` runs the installed plugin's `scripts/project-header` to
send the session's project on each connection.

- **Custom `CODEX_HOME`:** Codex runs the helper without `CODEX_HOME` in its
  environment, so `${CODEX_HOME:-...}` always falls back to `~/.codex`. If
  your config lives elsewhere, put its absolute path inside the double quotes
  (leaving `*` outside), e.g.
  `'"/home/alice/codex"/plugins/cache/rotta/rotta/*/scripts/project-header'`.
- **Switch servers for one session:**
  `codex -c 'mcp_servers.rotta.url="https://rotta-team.example.com/mcp"'`
- **Update:** `codex plugin marketplace upgrade rotta`

## Check the connection

Open your agent in a repo and ask it to call the rotta `prime` tool with the
`reference` topic. A healthy connection returns rotta's reference for types,
goals, and claims.

If something isn't working:

- **Reply says no project is set:** the server is reachable; your directory
  just needs a project name (see [Choose a project](#choose-a-project)).
- **Claude Code shows no tools:** check `/mcp`. Without `ROTTA_MCP_URL` in the
  shell you launched from, `rotta` shows up as failed with
  `Missing environment variables: ROTTA_MCP_URL`.
- **pi shows no `rotta` server or commands:** check that `ROTTA_MCP_URL` is set
  (pi warns on startup if missing) and that the repo resolves to a project.
- **Codex has no tools or fails auth:** check `[mcp_servers.rotta]` in
  `config.toml` and run `codex mcp login rotta` again.

## Commands

| Procedure | Claude Code              | pi                       | Codex                    |
| --------- | ------------------------ | ------------------------ | ------------------------ |
| Plan      | `/rotta:plan`            | `/rotta-plan`            | `$rotta:plan`            |
| Execute   | `/rotta:execute <id>...` | `/rotta-execute <id>...` | `$rotta:execute <id>...` |
| Triage    | `/rotta:triage`          | `/rotta-triage`          | `$rotta:triage`          |

- **Plan:** works out a plan with you and files it once you agree on its
  goals.
- **Execute:** builds the plans or tasks you name and brings plans back for
  review.
- **Triage:** walks through open, blocked, stale, and inbox items with you.

Each command loads its procedure from the server's `prime` tool, so procedures
update automatically when you update the server. The commands are also skills,
so plain phrases like "let's plan this" or "triage the backlog" trigger the
same procedure.

The server also exposes `planning`, `execute` (taking comma-separated `ids`),
and `triage` as MCP prompts for clients that invoke prompts directly.

## Choose a project

Each session connects to one project, resolved when the session starts in this
order:

1. `ROTTA_PROJECT` in the environment.
2. The repo's `rotta.project` git config.
3. The repository name from `origin` (last path segment without `.git`, so both
   `git@github.com:acme/web.git` and `https://github.com/acme/web` give `web`).

Start a new session after changing the project. A session with no project (for
example, outside a git repo with no `ROTTA_PROJECT`) gets the tools in Claude
Code and Codex, with each project call refused until one names a project, and
no rotta integration in pi.

**Common setups:**

- **Share one project across multiple repos** (or rename a repo's project to
  avoid colliding with another `web` repo):

  ```sh
  git -C ~/src/web config rotta.project acme
  git -C ~/src/api config rotta.project acme
  ```

  Git config lives in `.git/config`, so worktrees of a clone share it while a
  separate clone needs its own.
- **Override for one session:** `ROTTA_PROJECT=acme claude`
- **Outside a git repo:** set `ROTTA_PROJECT = "acme"` under `[env]` in the
  directory's `mise.toml`.
- **Codex note:** Codex strips your shell environment before running
  `http_headers_helper`, so `ROTTA_PROJECT` doesn't reach it. Use
  `git config rotta.project <name>` instead (outside a git repo, run `git init`
  first).

**Naming rules:** Project names are `/`-separated segments of ASCII letters,
digits, `.`, `_`, and `-` (such as `web` or `acme/web`). A segment cannot be
empty or consist only of `.`, `..`, `_`, or `-`. Names match case-insensitively
while preserving original casing. Connecting, reading and writing never
create a project: a call naming a project the server lacks is refused with
the projects it has. An agent creates one with `create_project` when you ask.
Invalid names are refused.

## Who made each change

Every write records who made it in up to five fields (`created_by`,
`updated_by`, `claimed_by`):

- **user:** verified Access email (lowercased).
- **host:** `ROTTA_HOST`, or the machine hostname up to its first dot
  (`studio.local` → `studio`).
- **agent:** MCP `clientInfo.name` without version (`codex-mcp-client` is
  normalized to `codex`).
- **model:** model running the agent.
- **session:** the agent's session ID.

| Integration | host                      | model                         | session                  |
| ----------- | ------------------------- | ----------------------------- | ------------------------ |
| Claude Code | `ROTTA_HOST`, or hostname | (not exposed)                 | Claude Code's session ID |
| pi          | `ROTTA_HOST`, or hostname | current model (`provider/id`) | pi's session ID          |
| Codex       | hostname                  | sent per tool call            | sent per tool call       |

Claude Code's plugin can't see the active model and reads its session ID on
connect (after `/clear`, writes keep the previous session ID until reconnect).
pi reconnects when you switch models.

## Other MCP clients

Any client speaking MCP over Streamable HTTP can connect to
`https://rotta.example.com/mcp` (exact path `/mcp`):

- **Headers:**
  - `X-Rotta-Project: <name>` on every request (follows the
    [naming rules](#choose-a-project); missing, or naming a project the
    server lacks, gets the tools with each project call refused and the
    reason; invalid returns HTTP 400).
  - Optional: `X-Rotta-Hooks: {"after_task": "...", "after_run": "..."}`,
    the session's review hooks as ASCII JSON, rendered into the
    `implementing` and `executing` procedures.
  - `Content-Type: application/json` and
    `Accept: application/json, text/event-stream` (Access requires
    `text/event-stream` for Streamable HTTP).
  - Optional: `X-Rotta-Host`, `X-Rotta-Session`, `X-Rotta-Model`.
- **Auth:** Unauthenticated requests return HTTP 401 with a `WWW-Authenticate`
  header pointing at Access OAuth metadata. Clients register via dynamic client
  registration and complete PKCE browser sign-in via a `localhost` or loopback
  redirect.

### Protocol details

The server supports two MCP revisions:

- **`2025-11-25` (stateful sessions):** `initialize` negotiates down to
  `2025-11-25` for unknown versions. Sessions are pinned to their initial
  `X-Rotta-Project` (switching projects returns 404).
- **`2026-07-28` (stateless):** requests carry `MCP-Protocol-Version`,
  `Mcp-Method`, `Mcp-Name` (for named calls), and `_meta` (`clientInfo`,
  `clientCapabilities`, protocol version). Header mismatches return JSON-RPC
  `-32020`.

Requests outside a session without `MCP-Protocol-Version` get HTTP 400;
unsupported protocol versions return JSON-RPC `-32022` listing supported ones.

`initialize` and `server/discover` return server instructions ending with the
active project (marked `(unknown)` when the server has no such project).
Every tool but `prime`, `projects` and `create_project` also takes an
optional `project` argument; a call whose argument names a different project
from `X-Rotta-Project` is refused. Tool outputs return
both `structuredContent` and JSON text (`prime` returns text only); refusals
return `isError: true` with a JSON object containing `code`, `message`, and
structured details.
