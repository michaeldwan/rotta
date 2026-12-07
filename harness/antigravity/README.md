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
curl -fsSL https://raw.githubusercontent.com/michaeldwan/rotta/main/install.sh | sh
rotta setup --url https://rotta.example.com
```

The CLI is a single binary that doesn't need Node. `npm install -g rotta`,
`mise use -g github:michaeldwan/rotta` and a download from the
[latest release](https://github.com/michaeldwan/rotta/releases/latest) install
it too.

For Antigravity, setup:

- registers the relay with `agy mcp add [--env XDG_CONFIG_HOME=<dir>] rotta --
  <command> [<args>...] mcp --harness antigravity`, with the command and
  arguments it recorded (the rotta binary it copied to
  `~/.local/share/rotta/bin/rotta`, or from a checkout, Node and the CLI's
  script). This replaces any older `rotta` entry in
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

Checked with `agy` 1.5.25 on macOS, against both `agy -p` and `agy acp`, with a
stdio server that logged its directory, environment and requests.

- **Directory and roots.** A user-level stdio server in
  `~/.gemini/config/mcp_config.json` starts in the `agy` process's working
  directory. Antigravity also advertises MCP `roots` (`listChanged: true`) and
  answers `roots/list` with the open workspace directories (sorted
  lexicographically under `agy acp`). The relay reads `roots/list` on
  initialization and `notifications/roots/list_changed`, diffing against the
  previous root set so newly opened workspaces resolve their own project.
- **Environment and session metadata.** Antigravity passes through the user's
  environment, including `XDG_CONFIG_HOME`, plus any `env` registered with
  `agy mcp add`. It does not set a session ID or model variable in the MCP
  server's environment (shell commands receive `ANTIGRAVITY_CONVERSATION_ID`,
  which `rotta identify` reads), and sends its conversation ID in each tool
  call's `_meta` (`antigravity.google/conversation_id`), which the server
  records as `actor.session`.
- **Client identity.** Antigravity connects with `clientInfo.name` set to
  `antigravity-client`. The server records writes from it with agent
  `antigravity`, and renders the Antigravity prime guidance (naming
  `ask_question` and `invoke_subagent`).
