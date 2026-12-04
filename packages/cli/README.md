# rotta

The `rotta` CLI copies whole projects between a [rotta](https://github.com/michaeldwan/rotta) server and a local directory of SQLite files. Use it to move a project between deployments or to keep a local archive.

rotta is a planning and execution workflow for coding agents, backed by an MCP server you deploy to your Cloudflare account. You don't need this CLI to use it -- see the [README](https://github.com/michaeldwan/rotta#readme) to get started.

## Usage

Requires Node 24.

```sh
# Pull from a server into ~/rotta-scratch/projects/acme+web.db
npx rotta pull acme/web https://rotta.example.com --dir ~/rotta-scratch

# Push to another server (add --as <name> to rename)
npx rotta push acme/web https://rotta-team.example.com --dir ~/rotta-scratch
```

- `--dir` is required. `npx rotta --help` lists every flag.
- Every id, plan, task, note, goal, comment and history entry moves intact.
- Writing over a non-empty project needs `--replace`. A `push --replace` saves the server's rows under `<dir>/backups/@hosted/` first, so you can push them back.
- Both ends must be on the same database version. Use `npx rotta@<version>` to match an older deployment.
- Remote servers sign you in through Cloudflare Access in your browser. A server on `http://127.0.0.1` needs no sign-in.

The [deployment guide](https://github.com/michaeldwan/rotta/blob/main/docs/cloudflare.md#move-a-project-in-or-out) has the details.
