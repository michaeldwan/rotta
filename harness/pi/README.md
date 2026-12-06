# @michaeldwan/pi-rotta

The rotta extension for pi. In every session, it adds:

- the `rotta` MCP server, which runs the rotta CLI's relay (`rotta mcp`) in
  the session's directory
- `/rotta-plan`, `/rotta-execute <id>...` and `/rotta-triage`
- the `rotta-plan`, `rotta-execute` and `rotta-triage` skills, so asking in
  plain words loads the same procedures

Each command and skill tells the agent to load its procedure from the server's
`prime` tool.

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

Setup saves the server's URL, signs you in, copies the CLI's binary to
`~/.local/share/rotta/bin/rotta` and records that path as the command that
starts the relay. It installs this extension in pi
(`pi install npm:@michaeldwan/pi-rotta`). Run it again to update the
extension, then start a new session or run `/reload`.

The relay finds the server, the project and your sign-in for each session,
from the config file `rotta setup` wrote. The project is `ROTTA_PROJECT`, else
a `paths` rule in that file, else the repo's `rotta.project` git config, else
the name of the repo `origin` points at. Run `rotta identify` in a directory
to see what a session there uses. A session with no project still has the
tools: each call says how to name one, and a call can pass `project` itself.

Writes record your machine, pi's session id and the model you're running. The
extension passes the session and model to the relay, and registers it again
when you switch models.

The extension runs the command recorded as `relay` in the config file, then
`mcp --harness pi`. When there's no record it can run, such as before setup,
for an older release's record, or when the recorded binary is gone, it adds
no server. It says what's wrong when the session starts, and tells you to run
`rotta setup` and how to install the CLI.

The [agents guide](https://github.com/michaeldwan/rotta/blob/main/docs/connect-agents.md)
covers choosing a project, what each write records and updating.
