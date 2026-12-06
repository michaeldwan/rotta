# rotta for Antigravity

The rotta plugin for Antigravity carries the `rotta-plan`, `rotta-execute` and
`rotta-triage` skills (invoked as `/rotta-plan`, `/rotta-execute` and
`/rotta-triage`). Each skill tells the agent to load its procedure from the
server's `prime` tool. The skills carry the `rotta-` prefix because Antigravity
exposes plugin skills without a plugin namespace, so an unprefixed `plan` skill
would collide with Antigravity's built-in `/plan` command.

The plugin has no `mcp_config.json`. Antigravity always starts a plugin's MCP
server in the plugin's own install directory (`~/.gemini/config/plugins/rotta`)
rather than the workspace directory, so a plugin-hosted relay wouldn't know the
workspace's project when sending its `initialize` instructions. Instead, the
relay is a user-level MCP server in `~/.gemini/config/mcp_config.json`, which
`rotta setup` registers with `agy mcp add`.

## Install

Install the rotta CLI and run `rotta setup` once on the machine:

```sh
npm install -g rotta
rotta setup --url https://rotta.example.com
```

For Antigravity, setup:

- registers the relay with `agy mcp add [--env XDG_CONFIG_HOME=<dir>] rotta --
  <node> <cli> mcp --harness antigravity`, with the absolute Node and CLI paths
  it recorded. This replaces any older `rotta` entry in
  `~/.gemini/config/mcp_config.json` and enables it if disabled.
- installs the `rotta` plugin into `~/.gemini/config/plugins/rotta` with
  `agy plugin install` from GitHub
  (`https://github.com/michaeldwan/rotta/tree/main/harness/antigravity`), or
  from the checkout's `harness/antigravity` with `--from <checkout>`, and
  enables it if it was disabled.

Antigravity installs a plugin by copying it into
`~/.gemini/config/plugins/rotta`, so setup installs it again on every run and
reports it changed only when the copy changed. Run setup again to update the
plugin, then start a new session. `rotta setup --remove antigravity` removes
the server and uninstalls the plugin.

## How Antigravity runs the relay

Checked with `agy` 1.5.23 on macOS, against both `agy -p` and `agy acp`, with a
stdio server that logged its directory, environment and requests.

- **Directory and roots.** A user-level stdio server in
  `~/.gemini/config/mcp_config.json` starts in the `agy` process's working
  directory. Antigravity also advertises MCP `roots` (`listChanged: true`) and
  answers `roots/list` with the active workspace directory (or directories,
  putting a session's directory last under `agy acp`). The relay reads
  `roots/list` on initialization and `notifications/roots/list_changed` so
  sessions opened in another workspace resolve that workspace's project.
- **Environment.** Antigravity passes through the user's environment, including
  `XDG_CONFIG_HOME`, plus any `env` registered with `agy mcp add`. It does not
  pass a session ID or model to MCP servers (shell commands run inside a
  session receive `ANTIGRAVITY_CONVERSATION_ID`, which `rotta identify` reads).
- **Client identity.** Antigravity connects with `clientInfo.name` set to
  `antigravity-client`. The server records writes from it with agent
  `antigravity`, and renders the Antigravity prime guidance (naming
  `ask_question` and `invoke_subagent`).
