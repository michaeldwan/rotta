# rotta for Codex

The rotta plugin for Codex carries the `rotta:plan`, `rotta:execute` and
`rotta:triage` skills. Each skill tells the agent to load its procedure from the
server's `prime` tool.

The plugin has no MCP server. A plugin's `.mcp.json` can't name a file inside
the plugin, because Codex doesn't expand a plugin-root variable in `command`,
`args` or `env`. So the server is an entry in Codex's user config that runs the
rotta CLI's relay (`rotta mcp`), and `rotta setup` writes it.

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

For Codex, setup:

- registers the relay with `codex mcp add rotta -- <command> [<args>...] mcp
  --harness codex`, with the command and arguments it recorded (the rotta
  binary it copied to `~/.local/share/rotta/bin/rotta`, or from a checkout,
  Node and the CLI's script), plus `--env XDG_CONFIG_HOME=<dir>` when that
  variable is set. Codex runs that command as registered, with no fallback,
  so run setup again if it's gone. This replaces any older
  `[mcp_servers.rotta]` table, such as the URL entry with a headers helper
  that earlier versions of rotta had you add. `codex mcp add` rewrites the
  `[mcp_servers]` tables and drops the comments among them.
- adds the `rotta` marketplace from GitHub (`michaeldwan/rotta`) and installs
  `rotta@rotta` from it. With `--from <checkout>`, it adds the checkout as a
  local marketplace instead.

Codex installs a plugin by copying it into `plugins/cache/`, so setup adds the
plugin again on every run and reports it changed only when the copy changed.
Run setup again to update the plugin, then start a new thread.
`rotta setup --remove codex` removes the server, the plugin and the marketplace.

## How Codex runs the relay

Checked with Codex 0.173.0 on macOS, driven by a mock model provider, with a
stdio server that logged its directory, environment and requests.

- **Directory.** Codex starts a stdio server once per thread, in the thread's
  directory: the `-C` directory under `codex exec`, and the `cwd` of
  `thread/start` under `codex app-server`, which the Codex app and clients such
  as T3 Code use. One app-server process with threads in two directories
  started two servers, one in each directory. So the relay resolves each
  thread's own project, the same way `rotta identify` does in that directory.
- **Environment.** The server gets only `HOME`, `LANG`, `LC_ALL`, `LOGNAME`,
  `PATH`, `SHELL`, `TMPDIR`, `USER` and `__CF_USER_TEXT_ENCODING`, plus the
  `env` registered with it. That's why setup registers absolute paths and
  `XDG_CONFIG_HOME`.
- **Session and model.** Every `tools/call` carries `_meta` with
  `x-codex-turn-metadata`, holding `session_id` (the thread id), `thread_id`,
  `turn_id` and `model`, under both `codex exec` and `codex app-server`. The
  relay forwards `_meta`, and the server records the session and model on each
  write, with the agent `codex`.

The model sees the server's tools as `mcp__rotta` tools, such as `list` and
`create`. In a directory with no project, a call returns `no_project` with how
to fix it, and a call can pass `project` itself.

Codex's sandbox blocks `ps`, so the relay is registered with `--harness codex`
rather than finding its harness in the process table. `codex exec` waits for
stdin unless it's given `</dev/null`.
