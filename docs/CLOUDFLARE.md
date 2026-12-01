# Run things on Cloudflare

A hosted things is one Cloudflare Worker serving the dashboard and the MCP
endpoint, with one database per project. People sign in with GitHub, and only
the people you list get in.

## What's involved

You need a Cloudflare account, a GitHub account, and this repository checked
out with [mise](https://mise.jdx.dev) installed.

1. [Pick the hostname](#1-pick-the-hostname) the server will live at.
2. [Create a GitHub OAuth app](#2-create-a-github-oauth-app) for that hostname.
   It gives you a client ID and a client secret.
3. [Fill in four settings](#3-fill-in-four-settings): the Worker's name, the
   hostname, the client ID and the people allowed in.
4. [Set two secrets](#4-set-two-secrets) on the Worker: the GitHub client
   secret and a random key for cookies.
5. [Deploy](#5-deploy).

After that, [connect](#connect) a browser and your agents,
[copy a project](#copy-a-project-to-or-from-the-server) from a local things,
and see [running it](#running-it) for adding people and updating.

Deploying and setting secrets change the Cloudflare account cf is signed in to.

## Set up

Start in the repository root:

```sh
mise install
pnpm exec cf auth login
```

Sign in to the Cloudflare account that will run the server.

### 1. Pick the hostname

Either works:

- **workers.dev:** `<worker-name>.<account-subdomain>.workers.dev`. The first
  part is the Worker name you'll choose in step 3; the subdomain is your
  account's, shown on the Workers & Pages page of the Cloudflare dashboard.
- **A domain on your Cloudflare account**, such as `things.example.com`. The
  deploy adds it to the Worker and turns the workers.dev address off.

Pick it first: the GitHub app in the next step is tied to it.

### 2. Create a GitHub OAuth app

In GitHub, go to **Settings → Developer settings → OAuth Apps** and create an
[OAuth app](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app)
(not a GitHub App) with:

- **Homepage URL:** `https://<hostname>/`
- **Authorization callback URL:** `https://<hostname>/_/auth/github/callback`

Keep the **Client ID** for step 3. Generate a **client secret** and keep it for
step 4; GitHub shows it once.

### 3. Fill in four settings

```sh
cp .env.cloudflare.example .env.cloudflare
```

Edit `.env.cloudflare`, which git ignores:

```dotenv
THINGS_WORKER_NAME=things
THINGS_DOMAIN=things.<account-subdomain>.workers.dev
GITHUB_CLIENT_ID=<client ID from step 2>
PEOPLE='[{"name":"ann","email":"ann@example.com"}]'
```

- `THINGS_WORKER_NAME` names the Worker in your account. The Worker owns the
  data, so never change the name of one that's in use: a new name is a new,
  empty server.
- `THINGS_DOMAIN` is the hostname from step 1, without `https://`.
- `PEOPLE` lists who may sign in. `email` must be a verified address on that
  person's GitHub account. `name` is the author name things records on their
  changes; see [people and names](#people-and-names) before choosing it.

The file takes only these four keys, and all four are required. A value set in
the shell overrides the file. Secrets don't go here.

Check the settings and the build without touching your account:

```sh
mise run worker-deploy -- --dry-run
```

### 4. Set two secrets

A secret can only be set on a Worker that exists. For a new Worker, create an
empty one first:

```sh
mise run worker-deploy -- --bootstrap
```

It has no public address and holds no data; it exists so step 4 has something
to set secrets on. It refuses to run if the Worker already exists, so skip it
when updating an existing server.

Then set the secrets. cf prompts for each value:

```sh
pnpm exec cf workers secrets update GITHUB_CLIENT_SECRET --worker <worker-name>
pnpm exec cf workers secrets update COOKIE_SECRET --worker <worker-name>
```

- `GITHUB_CLIENT_SECRET` is the client secret from step 2.
- `COOKIE_SECRET` signs sign-in cookies. Generate one with `openssl rand -hex 32`
  and paste it.

Paste at the prompt rather than passing a value with `--text`, which leaves it
in your shell history. Both secrets stay set across deploys.

### 5. Deploy

```sh
mise run worker-deploy
```

This builds the dashboard and deploys the Worker from this checkout. The first
deploy also creates the storage the sign-in server needs. Open
`https://<hostname>/` and sign in.

## Connect

- **Dashboard:** open `https://<hostname>/`, or `https://<hostname>/<project>/`
  for one project, and sign in with GitHub. The session lasts 30 days from its
  last use.
- **Claude Code and pi:** install the things integration as the
  [README](../README.md#project-selection-and-integrations) describes, then
  start the agent with:

  ```sh
  export THINGS_PROJECT="my-project"
  export THINGS_MCP_URL="https://<hostname>/mcp"
  ```

  Sign in with GitHub in the browser. In pi, run `/mcp login things` inside the
  session to start sign-in. The agent renews its access and asks again after
  30 days without use. A project's first write creates it.
- **Codex:** from the checkout, run
  `THINGS_MCP_URL="https://<hostname>/mcp" scripts/install-codex` to save the
  endpoint in your Codex user configuration. Start Codex and sign in.

`https://<hostname>/_/me` shows who the server thinks you are.

## Copy a project to or from the server

From the checkout, `push` and `pull` copy a whole project between the store
you name with `--dir` and the server. Things, edges, comments and goals retain
their history and IDs. Project aliases stay behind.

```sh
node packages/cli/src/main.ts push <project> https://<hostname> --dir <store>
node packages/cli/src/main.ts pull <project> https://<hostname> --dir <store>
```

- `push` sends a local project to the server. It takes a fresh backup of the
  project and sends that, so the Node server can keep running.
- `pull` loads a hosted project into the local store. It can run while
  the Node server has the project open.
- The destination takes the source project's name. `--as <name>` gives it
  another.
- Each run opens a browser to sign in, on the machine you run it from. No
  token is stored.
- The local things and the server must have run the same migrations. A refusal
  says which is behind: update the checkout or deploy the server, then run
  it again.
- The server copies a project in one request, and refuses a project whose rows
  come to more than 32 MiB.

### Replace a project that has things

A destination that already has things is refused and left unchanged. With
`--replace` its rows are saved, then replaced:

```sh
node packages/cli/src/main.ts push <project> https://<hostname> --replace --dir <store>
node packages/cli/src/main.ts pull <project> https://<hostname> --replace --dir <store>
```

- `push --replace` downloads the hosted project's rows into a project database
  under `backups/@hosted/<project>/` in the local store.
- `pull --replace` backs the local project up into `backups/<project>/` with
  reason `prepull`.

Each prints the saved file's path as `saved`. The replace happens only if the
destination hasn't changed since the save. If it has, the command is refused
and nothing is replaced: run it again. Saved files stay until you delete them.

### Restore from a saved file

To put back what `push --replace` replaced on the server, push the file it
saved, naming the same hosted project:

```sh
node packages/cli/src/main.ts push <project> https://<hostname> --snapshot <saved file> --replace --dir <store>
```

That replace saves the rows it replaces too. `--snapshot` takes any backup
file, such as one in `backups/<project>/`, in place of a fresh backup. It
refuses a database in WAL mode, which one in `projects/` is once a server or
a command has opened it.

To put back what `pull --replace` replaced locally, restore the `prepull`
backup as a local store restores any backup: see
[backups and recovery](ARCHITECTURE.md#backups-and-recovery).

## Running it

- **Add or remove a person:** edit `PEOPLE` and run `mise run worker-deploy`.
  The list is checked on every request, so a removed person loses access at
  once, including agents already signed in.
- **Update:** check out the version you want and run `mise run worker-deploy`.
- **Someone can't sign in:** the page says "You're not one of this server's
  people" and lists the addresses GitHub verified for them. Add one of those to
  `PEOPLE`, or have them verify the listed address on GitHub.
- **Change the hostname:** update `THINGS_DOMAIN`, both URLs in the GitHub
  OAuth app, and the URL you pass to each integration, then deploy. Run the
  Codex installer again with the new URL. Everyone signs in again.
- **Replace the GitHub client secret:** generate a new one in the OAuth app and
  run the `GITHUB_CLIENT_SECRET` command from step 4.
- **Replace `COOKIE_SECRET`:** run its command from step 4. Every dashboard
  session ends; agents stay signed in.
- **Summaries** run on Workers AI in your Cloudflare account.

## How sign-in works

GitHub proves who someone is. `PEOPLE` decides whether they get in. A GitHub
OAuth app can't restrict who signs in through it, so the Worker checks: after
GitHub sign-in it reads the account's verified email addresses and looks for
one in `PEOPLE`, ignoring case. It keeps no GitHub token.

### People and names

Everyone in `PEOPLE` can read and write every project on the server. To keep
groups apart, run a server per group.

A person's `name` is permanent in practice. things stores the name, not the
email or the GitHub account, as the author of each change. Renaming someone
leaves their earlier changes under the old name, and giving a removed person's
name to someone else gives them that history. If you push projects from a
local things, use the name that server recorded -- its `owner` setting, or your
login name -- so the history lines up.

### Agents

The Worker is its own sign-in server for agents. An agent registers itself,
opens a browser at the Worker, the Worker sends the browser through GitHub, and
then sends it back to the agent with a code the agent trades for a token. Access
tokens last an hour and renew themselves.

There are two callbacks in that path. GitHub returns to the Worker at
`/_/auth/github/callback`, the URL fixed in your OAuth app. The Worker then
returns to the address the agent registered.

The Worker accepts only agents whose address is on your own computer
(`localhost`, `127.0.0.1` or `::1`). The integrations and transfer commands
use loopback callbacks. Anyone on the internet can register an agent, and
GitHub re-approves your OAuth app without asking, so an agent with an address on
someone else's server could otherwise collect a token from a person who only
clicked a link. Refusing those is why sign-in has no "allow this app?" page.
Two consequences:

- A hosted client, such as a web app or a connector that runs on someone
  else's servers, can't sign in.
- A program already running on your computer as you could get a token without
  a prompt. It can already read the tokens your agents store.

## Local development

Run `mise run worker-demo` to try things without an account or configuration.
It starts a disposable Worker on `http://127.0.0.1:8787` and prints commands
to connect your clients. Pass an explicit project snapshot with
`mise run worker-demo -- /path/to/snapshot.db` to start with data.

`mise run worker-dev` serves the Worker on the same loopback address and keeps
its state in `packages/worker/.wrangler/state`. Put the local identity in
`packages/worker/.dev.vars`:

```dotenv
DEV_EMAIL=you@example.com
PEOPLE={"you@example.com":"you"}
```

Here `PEOPLE` is an object of names by email, not the deployment's list. Leave
`GITHUB_CLIENT_ID` unset; a deployed Worker never honors `DEV_EMAIL`.
`.env.cloudflare` isn't read. `THINGS_DEV_AI=1 mise run worker-dev` turns on
summaries, which run on the Cloudflare account cf is signed in to.

Set `THINGS_MCP_URL=http://127.0.0.1:8787/mcp` for Claude Code and pi. For a
Codex session, run `codex -c 'mcp_servers.things.url="http://127.0.0.1:8787/mcp"'`
with the integration installed.

The transfer commands use HTTP without sign-in on loopback. For example, to
copy a project from the trial to a local dev store, run
`node packages/cli/src/main.ts pull <project> http://127.0.0.1:8787 --dir storage/dev`.
