# Run things on Cloudflare

For a separate deployment repo with Cloudflare Access, use the
[things Cloudflare setup skill](../skills/things-cloudflare-setup/SKILL.md).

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

For your first deploy or first upgrade with hosted backups, enable R2 on
your Cloudflare account. [R2 setup](https://developers.cloudflare.com/r2/get-started/#before-you-begin)

```sh
mise run worker-deploy
```

This builds the dashboard and deploys the Worker from this checkout. The first
deploy also creates the storage the sign-in server needs. The deploy provisions
the `BACKUPS` bucket binding and installs the nightly schedule. Open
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

  The agent opens a browser to sign in with GitHub. After that it renews its
  own access, and asks again after 30 days without use. A project is created
  by its first write.

`https://<hostname>/_/me` shows who the server thinks you are.

## Copy a project to or from the server

The installed `things` copies a whole project between a local store and the
server: every thing, edge, comment and goal, with its history and its id.
Nothing is merged, and aliases stay behind.

```sh
things push <project> https://<hostname>
things pull <project> https://<hostname>
```

- `push` sends a local project to the server. It takes a fresh backup of the
  project and sends that, so `things serve` can keep running.
- `pull` loads a hosted project into the local store. It can run while
  `things serve` has the project open.
- The destination takes the source project's name. `--as <name>` gives it
  another.
- Each run opens a browser to sign in, on the machine you run it from. No
  token is stored.
- The local things and the server must have run the same migrations. A refusal
  says which is behind: update the local things or deploy the server, then run
  it again.
- The server copies a project in one request, and refuses a project whose rows
  come to more than 32 MiB.

### Replace a project that has things

A destination that already has things is refused and left unchanged. With
`--replace` its rows are saved, then replaced:

```sh
things push <project> https://<hostname> --replace
things pull <project> https://<hostname> --replace
```

- `push --replace` downloads the hosted project's rows into a project database
  under `backups/@hosted/<project>/` in the local store.
- `pull --replace` backs the local project up into `backups/<project>/` with
  reason `prepull`.

Each prints the saved file's path as `saved`. The replace happens only if the
destination hasn't changed since the save. If it has, the command is refused
and nothing is replaced: run it again. Retention never deletes a saved file;
delete it when you no longer need it.

### Restore from a saved file

To put back what `push --replace` replaced on the server, push the file it
saved, naming the same hosted project:

```sh
things push <project> https://<hostname> --snapshot <saved file> --replace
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
  OAuth app, and each agent's `THINGS_MCP_URL`, then deploy. Everyone signs in
  again.
- **Replace the GitHub client secret:** generate a new one in the OAuth app and
  run the `GITHUB_CLIENT_SECRET` command from step 4.
- **Replace `COOKIE_SECRET`:** run its command from step 4. Every dashboard
  session ends; agents stay signed in.
- **Summaries** run on Workers AI in your Cloudflare account.

## Hosted backups and recovery

Every day at 03:00 UTC the Worker saves each project's rows and the directory
to its private R2 bucket. The project files use the same JSON snapshot format as
project transfer, including ID counters and sequences. The directory file holds
the users, projects and aliases. Each database is read in its own transaction.
Keep a copy of your deployment settings and secrets separately.

The nightly run deletes backup objects that are at least 30 days old, including
copies saved before a migration or restore. Expiry applies during backup failures
too, so a project can lose its last copy after 30 days of failed backups. The
run logs each failure and goes on to the next project. Check the Worker's
**Observability** tab for the scheduled run and **Bindings → BACKUPS** for its
bucket. [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/#view-logs-from-the-dashboard)

### Restore a project from R2

In the bucket, choose an object under `backups/projects/` for the project you
want to restore. Copy its full key. Use the registered project name, including
its original case, when invoking the restore. The key encodes slashes in that
name as `%2F`. For long names, the key starts with a shortened name followed
by `~` and the SHA-256 hash of the original name. A key ending in
`-prerestore-<uuid>.json` holds the rows from
before an earlier restore.

Restoring requires access to manage Workers in the Cloudflare account. The
restore method is on the `BackupAdmin` service entrypoint. To call it, use a
temporary Worker on your machine with a remote service binding to the deployed
Worker. [Service bindings](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/rpc/#named-entrypoints)

Create `wrangler.jsonc` and `restore.js` in a temporary directory. Set `service`
to your `THINGS_WORKER_NAME`.

```json
{
  "name": "things-restore-console",
  "main": "restore.js",
  "compatibility_date": "2026-08-15",
  "workers_dev": false,
  "preview_urls": false,
  "services": [
    {
      "binding": "BACKUP_ADMIN",
      "service": "<worker-name>",
      "entrypoint": "BackupAdmin",
      "remote": true
    }
  ]
}
```

```js
export default {
  async fetch(request, env) {
    if (
      request.url !== "http://127.0.0.1:8788/restore" ||
      request.method !== "POST" ||
      request.headers.get("content-type") !== "application/json"
    ) {
      return new Response(null, { status: 404 });
    }
    const { project, key } = await request.json();
    const result = await env.BACKUP_ADMIN.restoreProject(project, key);
    return Response.json(result, { status: result.refused?.status ?? 200 });
  },
};
```

From the repository root, start the temporary Worker. Sign in with
`pnpm exec wrangler login` if needed. The Worker listens on loopback. Its
binding calls the deployed Worker and can change the selected hosted project.
[Remote bindings](https://developers.cloudflare.com/workers/local-development/#remote-bindings)

```sh
pnpm exec wrangler dev -c /path/to/temp/wrangler.jsonc --ip 127.0.0.1 --port 8788
```

In another terminal, pass the project name and exact object key:

```sh
curl --fail-with-body http://127.0.0.1:8788/restore \
  --json '{"project":"<project>","key":"<full object key>"}'
```

The response's `saved` field is the R2 key of the rows the restore replaced.
Use that key with the same procedure to undo a restore. The destination must
already exist. The backup, destination and Worker build must use the same
migrations. A refused restore leaves pending migrations for a normal project
open. If the project changes between the save and the replacement,
the restore refuses. Verify the rows on the dashboard and stop the temporary
Worker with Ctrl-C. For a restore drill, use a throwaway project with a nightly
backup and change one thing before restoring it. Check that the dashboard shows
the earlier value and that the new `saved` object exists in R2.

### Recover from a migration

Before applying a pending migration to an existing project or directory, the
Worker saves the old rows in R2. A failed save stops the migration. Restoring
those rows requires a database at the matching migrations. The directory
snapshots under `backups/directory/` are available for inspection. Use
Cloudflare recovery to roll back the directory.

Cloudflare also provides point-in-time recovery for each SQLite Durable Object.
It covers that object's SQL and key-value storage for the past 30 days. A
recovery schedules the restore to a bookmark on the object's next restart and
returns a bookmark that can undo it. Use a compatible Worker build when
recovering to before a migration. Cloudflare's PITR API is available on deployed
objects. [SQLite Durable Object PITR](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api)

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
(`localhost`, `127.0.0.1` or `::1`), which is what Claude Code, pi,
`things push` and `things pull` use. Anyone on the internet can register an
agent, and GitHub
re-approves your OAuth app without asking, so an agent with an address on
someone else's server could otherwise collect a token from a person who only
clicked a link. Refusing those is why sign-in has no "allow this app?" page.
Two consequences:

- A hosted client, such as a web app or a connector that runs on someone
  else's servers, can't sign in.
- A program already running on your computer as you could get a token without
  a prompt. It can already read the tokens your agents store.

## Local development

`mise run worker-dev` serves the Worker on `http://127.0.0.1:8787` with local
state and no sign-in. Put the person every request is treated as in
`packages/worker/.dev.vars`:

```dotenv
DEV_EMAIL=you@example.com
PEOPLE={"you@example.com":"you"}
```

Here `PEOPLE` is an object of names by email, not the deployment's list. Leave
`GITHUB_CLIENT_ID` unset; a deployed Worker never honors `DEV_EMAIL`.
`.env.cloudflare` isn't read. `THINGS_DEV_AI=1 mise run worker-dev` turns on
summaries, which run on the Cloudflare account cf is signed in to.

`things push` and `things pull` need no sign-in against a loopback server, and
reach it over http: `things push <project> http://127.0.0.1:8787`.
