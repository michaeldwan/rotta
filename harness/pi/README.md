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
npm install -g rotta
rotta setup --url https://rotta.example.com
```

Setup saves the server's URL, signs you in, records where the CLI is, and
installs this extension in pi (`pi install npm:@michaeldwan/pi-rotta`). Run it
again to update the extension, then start a new session or run `/reload`.

The relay finds the server, the project and your sign-in for each session,
from the config file `rotta setup` wrote. The project is `ROTTA_PROJECT`, else
a `paths` rule in that file, else the repo's `rotta.project` git config, else
the name of the repo `origin` points at. Run `rotta identify` in a directory
to see what a session there uses. A session with no project still has the
tools: each call says how to name one, and a call can pass `project` itself.

Writes record your machine, pi's session id and the model you're running. The
extension passes the session and model to the relay, and registers it again
when you switch models.

If the extension can't find the CLI that `rotta setup` recorded, it adds no
server and tells you to run `rotta setup` when the session starts.

The [agents guide](https://github.com/michaeldwan/rotta/blob/main/docs/connect-agents.md)
covers choosing a project, what each write records and updating.
