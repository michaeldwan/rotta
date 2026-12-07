# Running rotta on Cloudflare

rotta runs as a single Cloudflare Worker on your own account, within
Cloudflare's free plans. This guide walks through deploying it by hand and
operating it afterward.

- **Setup:** [What a deployment is](#what-a-deployment-is) · [Set it up](#set-it-up) · [Connect your agents](#connect-your-agents)
- **Operate:** [Configure](#configure) · [Update a deployment](#update-a-deployment) · [Add and remove people](#add-and-remove-people) · [Delete a deployment](#delete-a-deployment)
- **Data:** [Backups and restore](#backups-and-restore) · [Move a project in or out](#move-a-project-in-or-out)
- **Before deploying:** [Check your deployment repo before deploying](#check-your-deployment-repo-before-deploying)

## What a deployment is

A deployment is one Worker at a hostname you choose (such as
`rotta.example.com`). It serves the dashboard at `/` and agents at `/mcp`:

- **Projects:** each project is its own SQLite Durable Object, created when an
  agent calls `create_project`.
- **Directory:** one additional Durable Object stores users, projects, and
  project aliases.
- **Backups:** a nightly cron writes the directory and every project to a
  private R2 bucket and retains copies for 30 days.
- **Summaries:** Workers AI generates short dashboard summaries a couple of
  seconds after each change.
- **Sign-in:** Cloudflare Access sits in front of the whole hostname. Humans
  sign in via browser and agents sign in via Managed OAuth. The Worker records
  the verified email (lowercased) on every change.

> [!IMPORTANT]
> Everyone your Access policy lets in can read and write **every project** on
> that deployment. If you need separate groups that shouldn't see each other's
> work, run a separate deployment for each with its own Worker name and
> hostname.

Your deployment lives in its own small git repo whose `package.json` pins
`@michaeldwan/rotta-worker` to an exact release version. That package bundles
the Worker, built dashboard, and agent instructions. Updating rotta just means
bumping that version and redeploying.

## Set it up

> [!TIP]
> **Prefer to have your agent do this?** Open your agent in an empty directory
> and ask it to set up rotta on Cloudflare following
> [skills/rotta-cloudflare-setup/SKILL.md](https://github.com/michaeldwan/rotta/blob/main/skills/rotta-cloudflare-setup/SKILL.md).
> It follows the same steps below and asks for approval before every change to
> your account.

### What you need

- A Cloudflare account with
  [Zero Trust](https://developers.cloudflare.com/cloudflare-one/setup/) and
  [R2](https://developers.cloudflare.com/r2/get-started/) enabled. Both walk
  you through a $0 checkout; rotta fits within Cloudflare's free plans.
- A hostname in a zone on that account (e.g., `rotta.example.com`), or a free
  `workers.dev` address (see [`domain`](#domain)).
- An Access identity provider your users can sign in with (One-time PIN works
  for any email address).
- [Node](https://nodejs.org) 24, [pnpm](https://pnpm.io), and git. With
  [mise](https://mise.jdx.dev), `mise use node@24 pnpm` sets up both.
- A Worker name (such as `rotta`) and the email address of each person to
  allow.

### 1. Create the deployment repo

```sh
mkdir ~/rotta-deployment
cd ~/rotta-deployment
git init -b main
```

Create these six files (also available in
[`examples/cloudflare`](https://github.com/michaeldwan/rotta/tree/main/examples/cloudflare),
where `rotta.ts` omits `domain` to default to `workers.dev`):

`package.json` names the deployment (dependencies are added with `pnpm add`
below so versions stay exact):

```json
{
  "name": "rotta-deployment",
  "private": true,
  "type": "module"
}
```

`pnpm-workspace.yaml` allows pnpm to run the `esbuild` and `workerd` install
scripts:

```yaml
allowBuilds:
  esbuild: true
  workerd: true
```

`rotta.ts` holds your Worker name, hostname, and auth middleware (see
[Configure](#configure) for optional settings):

```ts
import { access } from "@michaeldwan/rotta-worker/access";

export const options = {
  name: "rotta",
  domain: "rotta.example.com",
  auth: access(),
};
```

`worker.ts` exports the Worker and its Durable Object classes:

```ts
import { createWorker } from "@michaeldwan/rotta-worker";
import { options } from "./rotta.ts";

const rotta = createWorker(options);
export const { Project, Directory, BackupAdmin } = rotta;
export default rotta.worker;
```

`cloudflare.config.ts` tells Cloudflare's `cf` CLI how to build and deploy:

```ts
import { rottaWorker } from "@michaeldwan/rotta-worker/config";
import { defineConfig } from "cf/config";
import { options } from "./rotta.ts";

export default defineConfig({ worker: rottaWorker(options, "./worker.ts") });
```

`tsconfig.json` enables typechecking against the package's types:

```json
{
  "compilerOptions": {
    "target": "es2024",
    "lib": ["es2024"],
    "module": "preserve",
    "moduleResolution": "bundler",
    "allowImportingTsExtensions": true,
    "strict": true,
    "skipLibCheck": true,
    "noEmit": true,
    "types": ["@cloudflare/workers-types"]
  },
  "include": ["*.ts"]
}
```

Add `.gitignore`, install pinned versions, and commit (including
`pnpm-lock.yaml`):

```sh
printf '%s\n' node_modules/ .cloudflare/ .wrangler/ '.env*' '.dev.vars*' > .gitignore
pnpm add --save-exact @michaeldwan/rotta-worker
pnpm add --save-dev --save-exact cf wrangler tsrs @cloudflare/workers-types
git add -A
git commit -m "Set up rotta deployment"
```

Push the repo to a private remote if you want one.

### 2. Do a dry run

```sh
pnpm exec cf deploy --mode deploy --dry-run
```

This builds the Worker and previews the deploy without touching your account.
`cf deploy` and `cf dev` always require `--mode`: `deploy` for production, or
`dev` / `dev-ai` for a [local check](#check-your-deployment-repo-before-deploying).

### 3. Sign in to Cloudflare

```sh
pnpm exec cf auth login
pnpm exec cf auth whoami
export CLOUDFLARE_ACCOUNT_ID=<your account id>
```

Setting `CLOUDFLARE_ACCOUNT_ID` pins commands to the right account if your
login has access to more than one.

### 4. Protect the hostname with Access

Set up Cloudflare Access **before** the first deploy so the Worker is never
reachable unauthenticated. You need two resources: a policy listing allowed
emails and a self-hosted application putting that policy in front of your
hostname.

Create the Allow policy (one email rule per person) and note the returned
policy ID:

```sh
pnpm exec cf zero-trust access policies create \
  --name 'rotta' --decision allow \
  --include '[{"email":{"email":"alice@example.com"}},{"email":{"email":"bob@example.com"}}]'
```

Save the application body to a file outside the repo (e.g.
`~/rotta-access-app.json`) with your hostname and policy ID:

```json
{
  "name": "rotta",
  "type": "self_hosted",
  "domain": "rotta.example.com",
  "session_duration": "336h",
  "policies": [{ "id": "<policy id>", "precedence": 1 }],
  "oauth_configuration": {
    "enabled": true,
    "dynamic_client_registration": {
      "enabled": true,
      "allow_any_on_localhost": true,
      "allow_any_on_loopback": true
    },
    "grant": { "access_token_lifetime": "5m", "session_duration": "336h" }
  }
}
```

Create the application:

```sh
pnpm exec cf zero-trust access applications create --body "$(cat ~/rotta-access-app.json)"
```

What these settings do:

- **`domain`:** bare hostname with no path, covering `/`, `/mcp`, and every
  other route.
- **`session_duration`:** keeps browser sessions signed in for 14 days.
- **`oauth_configuration`:** turns on Managed OAuth with dynamic client
  registration and localhost/loopback redirects so coding agents can sign in
  through your browser (5-minute access tokens, 14-day refresh session).

Use an application on the hostname as shown above rather than the Worker-level
Access toggle in Cloudflare settings. Worker-level Access rejects WebSocket
upgrades with 403, breaking live dashboard updates.

You can create the same policy and application in **Zero Trust → Access
controls**. Either way, read both back before deploying to verify the hostname,
OAuth config, and email list (and confirm no broader rule covers the same
hostname):

```sh
pnpm exec cf zero-trust access applications get <app id>
pnpm exec cf zero-trust access policies get <policy id>
```

### 5. Deploy

```sh
pnpm exec cf deploy --mode deploy
```

The first deploy provisions the private R2 backup bucket, binds your hostname,
and enables the nightly 03:00 UTC backup cron. With a custom hostname,
`workers.dev` is disabled automatically, and preview URLs are always off.

### 6. Check it

Test signed out first, without following redirects:

```sh
origin=https://rotta.example.com
curl -sS -D - -o /dev/null -H 'Accept: text/html' "$origin/"
curl -sS -D - -o /dev/null -H 'Accept: application/json' "$origin/"
curl -sS -D - -o /dev/null -H 'Accept: application/json, text/event-stream' "$origin/mcp"
```

Expected responses:

- First request: **302** redirecting to the Access sign-in page.
- Second and third requests: **401** with a `WWW-Authenticate` header pointing
  at OAuth metadata on your hostname (keep `text/event-stream` in the `/mcp`
  `Accept` header). A 401 *without* `WWW-Authenticate` comes from the Worker
  itself, meaning Access isn't in front of it.

Then open `https://rotta.example.com/` in a browser and sign in. The project
list starts empty until an agent creates a project with `create_project`.
Check two status routes:

- `/_/me`: returns your verified identity (`{"user":"alice@example.com"}`).
- `/_/health`: returns `{"ok":true,"version":"..."}` matching the
  `@michaeldwan/rotta-worker` version in `package.json`.

## Connect your agents

On each machine, install the `rotta` CLI and run setup with your hostname:

```sh
curl -fsSL https://raw.githubusercontent.com/michaeldwan/rotta/main/install.sh | sh
rotta setup --url https://rotta.example.com
```

If the shell can't find `rotta`, add `~/.local/bin` to your `PATH` with
`export PATH="$HOME/.local/bin:$PATH"` in your shell's profile, then run setup.
Setup signs you in through Access in your browser once, and connects Claude
Code, Codex, pi and Antigravity. See [Connect agents](connect-agents.md) for
the other ways to install the CLI, choosing projects, hooks and the config
file.

## Configure

All deployment settings live in `rotta.ts` and take effect on the next deploy:

| Option         | What it sets                                          |
| -------------- | ----------------------------------------------------- |
| `name`         | The Worker's name                                     |
| `domain`       | The hostname it serves                                |
| `auth`         | How the Worker identifies users; keep `access()`      |
| `summaryModel` | The Workers AI model that writes dashboard summaries  |
| `config`       | Model tiers for `/rotta:execute`                      |

### `domain`

Set a hostname in a Cloudflare zone on your account to bind it and disable
`workers.dev`. Omit `domain` (or use a `.workers.dev` hostname) to serve at
`<name>.<your-subdomain>.workers.dev` (find your subdomain under **Workers &
Pages**). Make sure your Access application covers whichever hostname you use.

### `summaryModel`

Summaries default to `@cf/deepseek-ai/deepseek-v4.1-flash-1017`. Override with
any Workers AI model that returns OpenAI-style chat completions:

```ts
summaryModel: "@cf/<vendor>/<model>",
```

Failed summaries log warnings in Worker logs and retry with backoff.

### `config`

`config` customizes `/rotta:execute` runs:

- **`models`:** model IDs for subagent tiers: `small` (mechanical work),
  `standard` (default), and `large` (hard tasks). Passed as-is to the agent's
  subagent tool; omitted tiers use the session's model.
- **`harness`:** overrides `models` for one agent (`claude-code`, `codex`,
  `pi`, or `antigravity`).

Review hooks (`after_task` and `after_run`) aren't a deployment setting. They
depend on each machine's tools, so each machine sets them in its rotta config
file, and the relay sends them with each request. See
[Hooks](connect-agents.md#hooks).

Example:

```ts
import { access } from "@michaeldwan/rotta-worker/access";

export const options = {
  name: "rotta",
  domain: "rotta.example.com",
  auth: access(),
  config: {
    harness: {
      "claude-code": { models: { small: "haiku", standard: "sonnet", large: "opus" } },
    },
  },
};
```

Unknown harness keys or multiline model IDs return an error when an agent loads
the execution procedure.

## Update a deployment

Bump dependencies to the latest release, dry-run, and deploy:

```sh
cd ~/rotta-deployment
pnpm update --latest
pnpm exec cf deploy --mode deploy --dry-run
pnpm exec cf deploy --mode deploy
```

`pnpm update --latest` preserves exact versions and updates `pnpm-lock.yaml`.
After deploying, re-run the [checks](#6-check-it), confirm `/_/health` reports
the new version, open an existing project, and commit the update. See
[GitHub releases](https://github.com/michaeldwan/rotta/releases) for version
history.

Projects, users, and backups stay intact across updates as long as `name` stays
the same (renaming the Worker starts an empty one). Your Access policy and
application are untouched.

> [!IMPORTANT]
> **Database migrations only go forward.** Each project and the directory
> upgrade on first use after a deploy, saving a `-premigrate-` backup first
> (if that backup fails, the upgrade does not run). Rolling the Worker back to
> an older build will not undo a migration, and the older build will refuse to
> open upgraded databases. See
> [Recover from a bad upgrade](#recover-from-a-bad-upgrade).

## Add and remove people

Access is controlled solely by your Cloudflare Access policy (**Zero Trust →
Access controls → Policies**, or via `cf`):

- **Add someone:** add an email rule for them. They appear in rotta the first
  time they sign in.
- **Remove someone:** delete their rule. Existing Access sessions last up to 14
  days, so revoke their sessions in Zero Trust to cut them off immediately.
  Their past changes keep their email as author.

## Delete a deployment

Deleting a deployment is permanent. Treat every project on it, and every
backup in its bucket, as gone once you delete the Worker and the bucket.

> [!TIP]
> **Prefer to have your agent do this?** Open your agent in the deployment
> repo and ask it to delete the deployment following the "Delete a deployment"
> section of
> [skills/rotta-cloudflare-setup/SKILL.md](https://github.com/michaeldwan/rotta/blob/main/skills/rotta-cloudflare-setup/SKILL.md).
> It asks for approval before every change to your account.

1. **Keep a copy of each project you want.** The dashboard's project list
   shows them. Pull each into a local directory:

   ```sh
   rotta pull acme/web https://rotta.example.com --dir ~/rotta-archive
   ```

   [Move a project in or out](#move-a-project-in-or-out) covers pushing one
   to another deployment later.

2. **Find the resources.** From the deployment repo, signed in to the right
   account ([step 3](#3-sign-in-to-cloudflare)), list the Worker, the backup
   bucket the first deploy created, and the Access application and policy you
   created in [step 4](#4-protect-the-hostname-with-access):

   ```sh
   pnpm exec cf workers list
   pnpm exec cf r2 buckets list
   pnpm exec cf zero-trust access applications list
   pnpm exec cf zero-trust access policies list
   ```

3. **Delete the Worker first,** while Access still protects the hostname, so
   it's never reachable signed out:

   ```sh
   pnpm exec cf workers delete <worker>
   ```

4. **Delete the Access application, then its policy:**

   ```sh
   pnpm exec cf zero-trust access applications delete <app id>
   pnpm exec cf zero-trust access policies delete <policy id>
   ```

   Keep a policy that other applications use.

5. **Delete the backup bucket:**

   ```sh
   pnpm exec cf r2 buckets delete <bucket name>
   ```

   If Cloudflare refuses a bucket that still holds backups, empty it under
   **R2** in the dashboard first.

6. **Check.** Run the list commands again. The Worker, bucket, application
   and policy should be gone, and the hostname should no longer serve rotta.

7. **On each machine that connected to it,** run `rotta uninstall`. It takes
   rotta out of every agent and removes the config file, sign-ins and binary
   ([Uninstall](connect-agents.md#uninstall)). On a machine that also uses
   another rotta server, run `rotta logout https://rotta.example.com` instead
   and set the other server's URL with `rotta config set url <url>`.

You can delete the same resources in the Cloudflare dashboard: the Worker
under **Workers & Pages**, the bucket under **R2**, and the application and
policy under **Zero Trust → Access controls**. Delete the deployment repo
when you no longer need it.

## Backups and restore

Every night at 03:00 UTC, the Worker saves JSON snapshots of the directory and
every project to R2 and deletes snapshots 30 days or older:

```
backups/directory/<time>-scheduled.json
backups/projects/<project>/<time>-scheduled.json
```

Project names are URL-encoded (`acme/web` → `acme%2Fweb`). Two additional
automatic snapshots land alongside nightly backups and age out the same way:
`-premigrate-` before schema upgrades and `-prerestore-` before restores.
Browse snapshots under **R2** in the Cloudflare dashboard.

### Restore a project

Restoring replaces one project's rows with a backup of that same project via
`BackupAdmin`, an internal Worker entrypoint reachable only through a service
binding from another Worker on your account. Run a tiny local helper with
`wrangler dev` to call it safely:

1. Create a folder outside your deployment repo (e.g. `~/rotta-restore`) with
   two files:

   <details>
   <summary><code>~/rotta-restore/wrangler.jsonc</code> and <code>worker.js</code></summary>

   `wrangler.jsonc` (set `service` to your Worker's name):

   ```jsonc
   {
     "name": "rotta-restore",
     "main": "worker.js",
     "compatibility_date": "2026-08-15",
     "services": [
       { "binding": "ADMIN", "service": "rotta", "entrypoint": "BackupAdmin", "remote": true },
     ],
   }
   ```

   `worker.js` (requires `POST` + `application/json` so random browser tabs
   can't trigger a restore via a simple cross-site request):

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
       return Response.json(await env.ADMIN.restoreProject(project, key));
     },
   };
   ```

   </details>

2. Start the helper from your deployment repo (listening on loopback only):

   ```sh
   cd ~/rotta-deployment
   pnpm exec wrangler dev -c ~/rotta-restore/wrangler.jsonc --ip 127.0.0.1 --port 8788
   ```

   Run `pnpm exec wrangler login` first if prompted.

3. From another terminal, send the project name and R2 backup key:

   ```sh
   curl -sS http://127.0.0.1:8788/restore -H 'content-type: application/json' \
     -d '{"project":"acme/web","key":"backups/projects/acme%2Fweb/2026-11-30T03:00:00.000Z-scheduled.json"}'
   ```

On success you get `{"saved":"backups/projects/acme%2Fweb/…-prerestore-….json"}`.
Restoring that key rolls the restore back. The dashboard updates immediately.
Stop `wrangler dev` when finished; nothing in `~/rotta-restore` is deployed.

A restore is refused (returning a `refused` object explaining why) if:

- the project name doesn't match its exact stored casing, or the key belongs to
  another project;
- the project's database hasn't upgraded to the deployed Worker yet (open it in
  the dashboard once, then retry);
- the backup predates a schema upgrade that has already run;
- another write landed while the pre-restore snapshot was being saved (retry).

### Recover from a bad upgrade

Because migrations only go forward, the fix for a broken release is deploying a
fixed build over it. The `-premigrate-` snapshot preserves the pre-upgrade data
for 30 days for manual recovery (it can't be loaded back into an upgraded
schema via `restoreProject`; the same applies to directory backups). Cloudflare
also retains 30 days of point-in-time recovery for Durable Object SQLite
storage.

## Move a project in or out

Use the `rotta` CLI to copy entire projects between a server and a local
SQLite directory, useful for migrating between deployments or keeping a local
archive. `npx rotta` runs it with no global install; with the CLI installed,
`rotta` alone does the same:

```sh
# Pull from a server into ~/rotta-scratch/projects/acme+web.db
npx rotta pull acme/web https://rotta.example.com --dir ~/rotta-scratch

# Push to another server (add --as <name> to rename)
npx rotta push acme/web https://rotta-team.example.com --dir ~/rotta-scratch
```

Key rules:

- `--dir` is required (`npx rotta --help` lists the commands,
  `npx rotta push --help` a command's flags, and `--version` prints the CLI
  version). It's a store directory: one SQLite database per project in
  `projects/<project>.db`, with a `/` in the name written as `+`, backups in
  `backups/<project>/`, and the projects' names and aliases in
  `directory.db`. Run from a checkout (`bin/rotta-dev`), it defaults to the
  checkout's `storage/dev`.
- Every ID, plan, task, note, goal, comment, history entry, claim, and
  summary moves intact, and nothing is merged. Project aliases stay behind.
- The destination takes the source project's own name, whichever alias or
  case named it, unless `--as` names another. On a pull, a name or alias the
  store already has, in any case, is that project.
- A push sends a fresh backup of the project, taken into
  `<dir>/backups/<project>/`. `push --snapshot <file>` sends that backup
  file instead, and then `<project>` names the server's project unless `--as`
  does. A live
  database is refused: one in WAL mode, as a database in a store's
  `projects/` is once a command has opened it.
- Writing over an existing non-empty destination requires `--replace`.
  `push --replace` first saves the server's current rows under
  `<dir>/backups/@hosted/` and prints the path; push that file back with
  `--snapshot --replace` to undo. `pull --replace` first backs up the local
  project into its `backups/<project>/`. Either replaces the rows only if
  they haven't changed since they were saved, and nothing deletes those
  saved files: they stay until you delete them.
- Both ends must be on the same database version (use `npx rotta@<version>` to
  match an older deployment). The refusal says which end is behind.
- Remote servers authenticate via browser OAuth through Access (5-minute
  timeout) on every run, and no token is kept; servers on `http://127.0.0.1`
  require no sign-in. A request the server doesn't answer within 10 minutes
  is given up on.
- Each command says what it copied. With `--json` it prints one line instead:
  `project`, the destination by its own name; `server`; `from`, the source
  project (a push of a `--snapshot` has none); `rows`, the count per table;
  `saved`, the file holding the rows a `--replace` replaced; for a push,
  `snapshot`, the file sent; and for a pull, `database` and `created`.

## Check your deployment repo before deploying

Before a first deploy or an update, you can run your deployment repo's exact
build on your own machine. It needs no Cloudflare account and changes nothing
on one:

```sh
cd ~/rotta-deployment
echo 'ROTTA_DEV_EMAIL=alice@example.com' > .dev.vars
pnpm exec cf dev --mode dev
```

The dashboard runs at `http://127.0.0.1:8787/` and MCP at
`http://127.0.0.1:8787/mcp`, starting with no projects. Without `.dev.vars`,
every route except `/_/health` returns 401 (`ROTTA_DEV_EMAIL` only applies on
loopback). `/_/health` reports the version you're about to deploy.

`--mode dev` disables summaries; `--mode dev-ai` enables them using Workers AI
on the account `cf` is signed in to.

This checks the build. Its projects stay on your machine and aren't in the
deployment, so deploy to use rotta.
