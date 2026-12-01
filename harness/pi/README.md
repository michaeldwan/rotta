# pi-things

A [pi](https://pi.dev) package for the [things](https://github.com/michaeldwan/things) task tracker. A session's project is `THINGS_PROJECT` when set, for example in the repo's `mise.toml`:

```toml
[env]
THINGS_PROJECT = "my-project"
```

Without it, the extension looks in the session's git repository: its `things.project` git config (`git config things.project my-project`), else the repository name from the `origin` remote's URL, such as `things` for `git@github.com:me/things.git`. pi inherits `THINGS_PROJECT` from a shell with mise active. Export `THINGS_MCP_URL` with your server's MCP URL before starting pi. With both a project and a URL, the extension adds:

- **MCP server** — `things`, sending the project as the `X-Things-Project` header and the writer's host, session and model (below), with a `description` pi lists it by in the system prompt. Its tools are named `mcp__things__<tool>`.
- **Commands** — `/things-plan`, `/things-execute <id> [<id>...]` and `/things-triage`, prompt templates under `prompts/`.
- **Skills** — `things-plan`, `things-execute` and `things-triage` under `skills/`, so the model can load a procedure when a request matches, or you can force one with `/skill:<name>`.

Each command and skill tells the model to load its procedure from the server's `prime` tool. The repo needs no `.pi/mcp.json`. A `things` server in one takes precedence over the extension's.

Besides the project, the server gets three headers that say who made each write:

- `X-Things-Host`: `THINGS_HOST` when set, else the machine's hostname up to its first dot -- the domain can change with the network.
- `X-Things-Session`: pi's session id.
- `X-Things-Model`: the current model as `provider/id`, for example `anthropic/claude-sonnet-4-5`.

Each value keeps printable ASCII only, up to 200 characters, and an empty one isn't sent. pi sets headers when it connects, so the extension registers the server once the session starts, then again when the session or model changes (`/new`, `/resume`, `/model`), which reconnects it.

`index.ts` works out the project from the session's directory, with `projectFor` in `project.ts`, when the session starts and when pi discovers resources. It registers the server with `pi.registerMcpServer` from its `session_start` and `model_select` handlers, and the skills and prompts through a `resources_discover` handler rather than the manifest's `skills` and `prompts` keys, which would add them to every session.

## Install

Install from the repository. The root `package.json` points pi at this directory:

```bash
pi install git:github.com/michaeldwan/things
```

Run `pi update git:github.com/michaeldwan/things` to update the package.
If you installed from a tag, remove the tagged source shown by `pi list`
before installing from the repository.

From a checkout, install it in place; pi loads it from the path without copying, so an edit takes effect at the next session or `/reload`:

```bash
pi install /path/to/things/harness/pi
```

`mise run dogfood` installs the integration from the checkout. To try a branch for one session against a dev server, run `THINGS_MCP_URL=http://127.0.0.1:7719/mcp pi -e ./harness/pi`.
