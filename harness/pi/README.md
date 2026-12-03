# pi-rotta

The rotta extension for pi. In a repo with a rotta project, it adds:

- the `rotta` MCP server, at `ROTTA_MCP_URL`, with the session's project
- `/rotta-plan`, `/rotta-execute <id>...` and `/rotta-triage`
- the `rotta-plan`, `rotta-execute` and `rotta-triage` skills, so asking in
  plain words loads the same procedures

Each command and skill tells the agent to load its procedure from the server's
`prime` tool.

## Install

From a clone of rotta:

```sh
pi install ~/src/rotta/harness/pi
```

pi loads the extension from the clone, so after a `git pull` start a new
session or run `/reload`. To try it for one session without installing, start
pi with `pi -e ~/src/rotta/harness/pi`.

Tell it where your server is in your shell profile. Without `ROTTA_MCP_URL`
the extension adds nothing and says so when the session starts:

```sh
export ROTTA_MCP_URL=https://rotta.example.com/mcp
```

Start pi in a repo, run `/mcp`, choose `rotta` and sign in through Cloudflare
Access in your browser.

The session's project is `ROTTA_PROJECT`, else the repo's `rotta.project`
git config, else the name of the repo `origin` points at. A session with no
project gets no rotta server and no commands. Writes record your machine,
pi's session id and the model you're running.

The [agents guide](../../docs/connect-agents.md) covers choosing a project, what each
write records and updating.
