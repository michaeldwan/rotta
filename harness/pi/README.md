# pi-things

A [pi](https://pi.dev) package for the [things](https://github.com/michaeldwan/things) task tracker. In a project whose `.pi/mcp.json` names a `things` MCP server (and doesn't set `"enabled": false`), it adds:

- **Commands** — `/things-plan`, `/things-execute <id> [<id>...]` and `/things-triage`, prompt templates under `prompts/`.
- **Skills** — `things-plan`, `things-execute` and `things-triage` under `skills/`, so the model can load a procedure when a request matches, or you can force one with `/skill:<name>`.

Each tells the model to load its procedure from the server's `prime` tool (`mcp__things__prime`). pi connects the server itself from `.pi/mcp.json`. In a project without a things server the extension adds nothing.

`index.ts` registers both through a `resources_discover` handler rather than the manifest's `skills` and `prompts` keys, so it can check the project first.

## Install

From a checkout, install it in place; pi loads it from the path without copying, so an edit takes effect at the next session or `/reload`:

```bash
pi install /path/to/things/harness/pi
```

`mise run dogfood` does this from the main checkout. To try a branch for one session: `pi -e ./harness/pi`.
