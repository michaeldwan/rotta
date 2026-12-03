# pi-things

The things extension for pi. In a repo with a things project, it adds:

- the `things` MCP server, at `THINGS_MCP_URL`, with the session's project
- `/things-plan`, `/things-execute <id>...` and `/things-triage`
- the `things-plan`, `things-execute` and `things-triage` skills, so asking in
  plain words loads the same procedures

Each command and skill tells the agent to load its procedure from the server's
`prime` tool.

## Install

From a clone of things:

```sh
pi install ~/src/things/harness/pi
```

pi loads the extension from the clone, so after a `git pull` start a new
session or run `/reload`. To try it for one session without installing, start
pi with `pi -e ~/src/things/harness/pi`.

Tell it where your server is in your shell profile. Without `THINGS_MCP_URL`
the extension adds nothing and says so when the session starts:

```sh
export THINGS_MCP_URL=https://things.example.com/mcp
```

Start pi in a repo, run `/mcp`, choose `things` and sign in through Cloudflare
Access in your browser.

The session's project is `THINGS_PROJECT`, else the repo's `things.project`
git config, else the name of the repo `origin` points at. A session with no
project gets no things server and no commands. Writes record your machine,
pi's session id and the model you're running.

The [agents guide](../../docs/connect-agents.md) covers choosing a project, what each
write records and updating.
