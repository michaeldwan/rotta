# rotta

The `rotta` CLI connects your coding agents to a [rotta](https://github.com/michaeldwan/rotta) server, and copies whole projects between a server and a local directory of SQLite files.

rotta is a planning and execution workflow for coding agents, backed by an MCP server you deploy to your Cloudflare account. See the [README](https://github.com/michaeldwan/rotta#readme) to get started.

## Connect your agents

```sh
npm install -g rotta
rotta setup --url https://rotta.example.com
```

The CLI is a single binary for macOS and Linux on arm64 and x64, and it doesn't run on Node. This package's `rotta` command is a shell script that runs the binary from the platform package npm or pnpm installs with it as an optional dependency, `@michaeldwan/rotta-<os>-<cpu>`, so don't leave out optional dependencies. The [install script, mise and the GitHub release](https://github.com/michaeldwan/rotta/blob/main/docs/connect-agents.md#install-the-cli) install the same binary without npm.

`rotta setup` saves the server's URL in `~/.config/rotta/config.json` (under `$XDG_CONFIG_HOME` when that's set), signs you in through Cloudflare Access in your browser, and connects each of Claude Code, Codex, pi and Antigravity on your `PATH`. It copies the binary to `~/.local/share/rotta/bin/rotta` (under `$XDG_DATA_HOME` when that's set), and each agent starts the CLI's relay, `rotta mcp`, from that copy in every session's directory. The relay finds the server and project for that directory on each call and signs the call in. After upgrading this package, run `rotta setup` again to copy the new binary into place. Until then, agents keep running the old one. `rotta uninstall` removes all of it but this package, and prints `npm uninstall -g rotta` or `pnpm remove -g rotta` for that.

| Command                                                                                     | What it does                                                                                                                                                       |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `rotta setup [--url <url>] [--from <checkout>] [--skills-dir <dir>] [<harness>...]`         | Connect the agents on this machine. `generic` prints an MCP entry for any other agent.                                                                             |
| `rotta uninstall [--skills-dir <dir>] [<harness>...]`                                       | Remove rotta from this machine: every agent's integration, the config file, the sign-ins and the binary setup copied. Name agents to take rotta out of those only. |
| `rotta status [<directory>]`                                                                | Show what the directory is connected to (server, sign-in, project, relay, and each agent's integration) without changing anything.                                 |
| `rotta doctor [<directory>] [--fix]`                                                        | Check the setup and config for problems, say how to fix each, and with `--fix` apply the repairs it can.                                                           |
| `rotta identify [<directory>] [--harness <name>]`                                           | Print, as JSON, the server, project, host, agent and hooks a session in a directory uses, and how to fix what's missing.                                           |
| `rotta config set url <url> [--path <dir>]`                                                 | Set the server URL, for every directory or for one tree.                                                                                                           |
| `rotta config set project <name> [--path <dir>]`                                            | Set the project for a directory tree (default: the current directory).                                                                                             |
| `rotta config set hook <after_task\|after_run> <prompt> [--harness <name> \| --path <dir>]` | Set a review hook for every session, one agent or one tree.                                                                                                        |
| `rotta config unset url\|project\|hook ...`                                                 | Remove a value set the same way.                                                                                                                                   |
| `rotta login [<url>]` / `rotta logout [<url>]`                                              | Sign in to a server once for every session, or forget the sign-in.                                                                                                 |
| `rotta mcp [--harness <name>]`                                                              | The stdio relay an agent starts. Setup registers it for you.                                                                                                       |

Every command prints readable text. With `--json`, or when Claude Code, Codex, pi or Antigravity runs it, it prints JSON instead; `--no-json` prints text even then. `rotta identify` always prints JSON. `rotta --help` lists the commands people run, and `rotta <command> --help` a command's flags and examples.

[Connect agents](https://github.com/michaeldwan/rotta/blob/main/docs/connect-agents.md) covers choosing projects, the config file, hooks and the errors an agent can see.

## Move a project

```sh
# Pull from a server into ~/rotta-scratch/projects/acme+web.db
npx rotta pull acme/web https://rotta.example.com --dir ~/rotta-scratch

# Push to another server (add --as <name> to rename)
npx rotta push acme/web https://rotta-team.example.com --dir ~/rotta-scratch
```

- `--dir` is required. `rotta push --help` and `rotta pull --help` list their flags.
- Every id, plan, task, note, goal, comment and history entry moves intact.
- Writing over a non-empty project needs `--replace`. A `push --replace` saves the server's rows under `<dir>/backups/@hosted/` first, so you can push them back.
- Both ends must be on the same database version. Use `npx rotta@<version>` to match an older deployment.
- Remote servers sign you in through Cloudflare Access in your browser on every run. A server on `http://127.0.0.1` needs no sign-in.

The [deployment guide](https://github.com/michaeldwan/rotta/blob/main/docs/cloudflare.md#move-a-project-in-or-out) has the details.
