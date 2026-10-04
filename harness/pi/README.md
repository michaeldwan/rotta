# pi-things

A [pi](https://pi.dev) package for the [things](https://github.com/michaeldwan/things) task tracker. A session opts in by setting `THINGS_PROJECT` to the things project's name, for example in the repo's `mise.toml`:

```toml
[env]
THINGS_PROJECT = "my-project"
```

pi inherits it from a shell with mise active. With `THINGS_PROJECT` set, the extension adds:

- **MCP server** — `things`, at `THINGS_MCP_URL` (default `http://127.0.0.1:7720/mcp`), sending the project as the `X-Things-Project` header and the writer's host, session and model (below), with a `description` pi lists it by in the system prompt. Its tools are named `mcp__things__<tool>`.
- **Commands** — `/things-plan`, `/things-execute <id> [<id>...]` and `/things-triage`, prompt templates under `prompts/`.
- **Skills** — `things-plan`, `things-execute` and `things-triage` under `skills/`, so the model can load a procedure when a request matches, or you can force one with `/skill:<name>`.

Each command and skill tells the model to load its procedure from the server's `prime` tool. Without `THINGS_PROJECT` the extension adds nothing. The repo needs no `.pi/mcp.json`; a `things` server in one takes precedence over the extension's.

Besides the project, the server gets three headers that say who made each write:

- `X-Things-Host`: `THINGS_HOST` when set, else the machine's hostname up to its first dot -- the domain can change with the network.
- `X-Things-Session`: pi's session id.
- `X-Things-Model`: the current model as `provider/id`, for example `anthropic/claude-sonnet-4-5`.

Each value keeps printable ASCII only, up to 200 characters, and an empty one isn't sent. pi sets headers when it connects, so the extension registers the server once the session starts, then again when the session or model changes (`/new`, `/resume`, `/model`), which reconnects it.

`index.ts` checks `THINGS_PROJECT` when it loads. It registers the server with `pi.registerMcpServer` from its `session_start` and `model_select` handlers, and the skills and prompts through a `resources_discover` handler rather than the manifest's `skills` and `prompts` keys, which would add them to every session.

## Install

Install a release from the repo's tag; the root `package.json` points pi at this directory:

```bash
pi install git:github.com/michaeldwan/things@v<version>
```

To update, run it again with the new tag. The things README covers the private-repo login this needs.

From a checkout, install it in place; pi loads it from the path without copying, so an edit takes effect at the next session or `/reload`:

```bash
pi install /path/to/things/harness/pi
```

`mise run dogfood` does this from the main checkout. To try a branch for one session against a dev server: `THINGS_MCP_URL=http://127.0.0.1:7719/mcp pi -e ./harness/pi`.
