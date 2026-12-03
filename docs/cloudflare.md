# Running rotta on Cloudflare

rotta runs as a Cloudflare Worker on your own account. This guide sets one up
by hand, connects your agents to it, and covers running it afterward: updates,
people, backups and moving projects between servers.

## What a deployment is

A deployment is one Worker at a hostname you choose, such as
`rotta.example.com`. It serves the dashboard at `/` and agents at `/mcp`.
Behind it:

- **Projects.** Each project is its own Durable Object -- a small Cloudflare
  server with its own SQLite database, started when a request needs it. A
  project is created by the first write an agent makes to it.
- **The directory.** One more Durable Object holds the deployment's people,
  its projects, and the other names projects can be reached by.
- **Backups.** Every night the Worker writes the directory and every project
  to a private R2 bucket (Cloudflare's object storage) and keeps them for 30
  days.
- **Summaries.** Workers AI, Cloudflare's hosted models, writes the short
  summaries you see on the dashboard, a couple of seconds after each change.
- **Sign-in.** Cloudflare Access sits in front of the whole hostname. People
  sign in through it in a browser, and agents sign in through it with OAuth.
  The Worker takes the email Access verified, lowercased, as who you are, and
  records it on every change you or your agents make.

Everyone your Access policy lets in can read and write every project on the
deployment. If you need separate groups that can't see each other's work, run a
separate deployment for each, with its own Worker name and hostname.

A deployment lives in its own small git repo. Its `package.json` depends on
`@michaeldwan/rotta-worker` at an exact release version, which carries the
Worker, the built dashboard and the agent instructions. That version is the
one you deploy, and updating means changing it.

## Set it up

You can have an agent do this with you instead: open your agent in an empty
directory and ask it to set up rotta on Cloudflare following
<https://github.com/michaeldwan/rotta/blob/main/skills/rotta-cloudflare-setup/SKILL.md>.
It takes the same steps as below and asks you before each change to your
account.

### What you need

- A Cloudflare account with
  [Zero Trust](https://developers.cloudflare.com/cloudflare-one/setup/) and
  [R2](https://developers.cloudflare.com/r2/get-started/) turned on. Each
  takes you through a checkout, and neither charges you on its free plan.
  rotta runs within Cloudflare's free plans.
- A hostname for the server in a zone on that account. If `example.com` is on
  the account, `rotta.example.com` works. To use a workers.dev address
  instead, see [`domain`](#domain).
- An Access identity provider that everyone you're letting in can sign in
  with. One-time PIN, where Access emails a code, works for any address.
- [Node](https://nodejs.org) 24, [pnpm](https://pnpm.io) 11 and git. If you
  use [mise](https://mise.jdx.dev), `mise use node@24 pnpm@11` in the
  deployment repo pins both for it.
- A Worker name, such as `rotta`, and the email address of each person who
  should get in.

### 1. Create the deployment repo

```sh
mkdir ~/rotta-deployment
cd ~/rotta-deployment
git init -b main
```

Add these six files.

`package.json` depends on the worker package and pins the `cf` and `wrangler`
CLIs it's built and deployed with, and the TypeScript and Workers types that
check your files against the package:

```json
{
  "name": "rotta-deployment",
  "private": true,
  "type": "module",
  "dependencies": {
    "@michaeldwan/rotta-worker": "2026.10.1"
  },
  "devDependencies": {
    "@cloudflare/workers-types": "5.20260930.2",
    "cf": "1.0.0-rc.7",
    "typescript": "7.0.2",
    "wrangler": "4.171.0"
  }
}
```

Use the latest release, which `npm view @michaeldwan/rotta-worker version`
prints. Keep it exact, with no `^`, so what you deploy only changes when you
change it. The development dependencies each release is tested with are in
`examples/cloudflare/package.json` at its tag:
`https://github.com/michaeldwan/rotta/blob/v<version>/examples/cloudflare/package.json`.

`pnpm-workspace.yaml` lets pnpm run the build scripts `esbuild` and `workerd`
need:

```yaml
allowBuilds:
  esbuild: true
  workerd: true
```

`rotta.ts` is your deployment's settings, with your Worker name and hostname:

```ts
import { access } from "@michaeldwan/rotta-worker/access";

export const options = {
  name: "rotta",
  domain: "rotta.example.com",
  auth: access(),
};
```

`access()` is what makes the Worker take your identity from Cloudflare Access.
The rest of the options are under [Configure](#configure).

`worker.ts` is the Worker itself:

```ts
import { createWorker } from "@michaeldwan/rotta-worker";
import { options } from "./rotta.ts";

const rotta = createWorker(options);
export const { Project, Directory, BackupAdmin } = rotta;
export default rotta.worker;
```

`cloudflare.config.ts` tells `cf`, Cloudflare's CLI, how to build and deploy
it:

```ts
import { rottaWorker } from "@michaeldwan/rotta-worker/config";
import { defineConfig } from "cf/config";
import { options } from "./rotta.ts";

export default defineConfig({ worker: rottaWorker(options, "./worker.ts") });
```

`tsconfig.json` lets your editor and `pnpm exec tsc` check the files against
the package's types:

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

The same files are in
[`examples/cloudflare`](https://github.com/michaeldwan/rotta/tree/main/examples/cloudflare).

Add a `.gitignore`, install, and commit:

```sh
printf '%s\n' node_modules/ .cloudflare/ .wrangler/ '.env*' '.dev.vars*' > .gitignore
pnpm install
git add -A
git commit -m "Set up rotta deployment"
```

Commit `pnpm-lock.yaml` with the rest. If pnpm adds the worker to
`minimumReleaseAgeExclude` in `pnpm-workspace.yaml`, the release is newer than
pnpm's minimum release age and pnpm let it through; commit that too. Push the
repo to a private remote if you want one.

### 2. Do a dry run

```sh
pnpm exec cf deploy --mode deploy --dry-run
```

This builds the Worker from the package and shows what a deploy would do,
without touching your account. `cf deploy` and `cf dev` always need
`--mode`: `deploy` for the real thing, `dev` or `dev-ai` for
[running it locally](#run-the-deployment-repo-locally).

### 3. Sign in to Cloudflare

```sh
pnpm exec cf auth login
pnpm exec cf auth whoami
export CLOUDFLARE_ACCOUNT_ID=<your account id>
```

Setting `CLOUDFLARE_ACCOUNT_ID` keeps every command on the account you mean,
if your login can reach more than one.

### 4. Protect the hostname with Access

Set up Access before the first deploy, so the Worker is never reachable
without it. There are two parts: a policy that lists who's allowed, and an
application that puts that policy in front of your hostname.

Create the policy, with one email rule per person:

```sh
pnpm exec cf zero-trust access policies create \
  --name 'rotta' --decision allow \
  --include '[{"email":{"email":"alice@example.com"}},{"email":{"email":"bob@example.com"}}]'
```

Save the policy ID it returns.

Then the application. Save this to a file outside the repo, with your hostname
and the policy ID:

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

```sh
pnpm exec cf zero-trust access applications create --body "$(cat ~/rotta-access-app.json)"
```

What the settings do:

- **`domain`** is the bare hostname with no path, so Access covers the
  dashboard, `/mcp` and everything else on it.
- **`session_duration`** keeps a browser signed in for 14 days.
- **`oauth_configuration`** turns on Managed OAuth, which is how agents sign
  in. Access acts as the OAuth server. Each agent registers itself as a client
  (dynamic client registration) and finishes sign-in by redirecting to a port
  on your own machine, which the localhost and loopback settings allow. Agents
  get 5-minute access tokens and stay signed in for 14 days.

Use an application on the hostname, set up as above. Access can also be turned
on from the Worker's own settings, but that version answers 403 to WebSocket
connections, and the dashboard gets its live updates over one.

You can make the same policy and application in the Cloudflare dashboard,
under **Zero Trust → Access controls**. Either way, read them back before you
deploy:

```sh
pnpm exec cf zero-trust access applications get <app id>
pnpm exec cf zero-trust access policies get <policy id>
```

Check the full hostname, the OAuth settings, and the email list. Make sure no
other Access application or rule on the same hostname lets more people in.

### 5. Deploy

```sh
pnpm exec cf deploy --mode deploy
```

The first deploy creates the R2 bucket for backups, adds your hostname to the
Worker and starts the nightly backup at 03:00 UTC. With a custom hostname, the
Worker's workers.dev address is turned off, and preview URLs are always off,
so your hostname is the only way in.

### 6. Check it

Signed out first. Without following redirects:

```sh
origin=https://rotta.example.com
curl -sS -D - -o /dev/null -H 'Accept: text/html' "$origin/"
curl -sS -D - -o /dev/null -H 'Accept: application/json' "$origin/"
curl -sS -D - -o /dev/null -H 'Accept: application/json, text/event-stream' "$origin/mcp"
```

The first should be a 302 to the Access sign-in page. The other two should be
401 with a `WWW-Authenticate` header that points at OAuth metadata on your
hostname -- that's what agents and `rotta pull` use to start signing in. Keep
`text/event-stream` in the last request's `Accept` header, the way an agent
sends it. A 401 without `WWW-Authenticate` comes from the Worker itself, which
means Access isn't in front of it.

Then sign in at `https://rotta.example.com/` in a browser. The project list
is empty until an agent writes to a project. Two more pages check the rest:

- `/_/me` shows who the Worker thinks you are: `{"user":"alice@example.com"}`.
- `/_/health` shows the version, such as `{"ok":true,"version":"2026.10.1"}`.
  It's the `@michaeldwan/rotta-worker` version in your `package.json`.

## Connect your agents

Point your agents at the server's `/mcp` in your shell profile:

```sh
export ROTTA_MCP_URL=https://rotta.example.com/mcp
```

Each agent signs in through Access in a browser the first time it connects.
The [agents guide](connect-agents.md) has the steps for Claude Code, pi and Codex, and
how each repo picks its project.

## Configure

Everything about a deployment is in `rotta.ts`. A change takes effect on the
next deploy.

| Option         | What it sets                                          |
| -------------- | ----------------------------------------------------- |
| `name`         | The Worker's name                                     |
| `domain`       | The hostname it serves                                |
| `auth`         | How the Worker identifies people; keep `access()`     |
| `summaryModel` | The Workers AI model that writes summaries            |
| `config`       | Models and review hooks for agents that execute plans |

### `domain`

Set it to a hostname in a zone on your account, and the deploy adds it to the
Worker and turns off the workers.dev address. Leave it out, or give a hostname
that ends in `.workers.dev`, and the Worker is served at
`<name>.<your account subdomain>.workers.dev` -- you'll find the subdomain
under **Workers & Pages** in the dashboard. Your Access application has to
cover whichever hostname you use.

### `summaryModel`

Summaries come from `@cf/deepseek-ai/deepseek-v4.1-flash-1017` unless you set
another Workers AI model ID:

```ts
summaryModel: "@cf/<vendor>/<model>",
```

The model has to answer chat messages with an OpenAI-style chat completion.
When a summary fails, the Worker logs a warning and tries again later, so a
model that doesn't fit shows up as warnings in the Worker's logs and missing
summaries on the dashboard.

### `config`

`config` shapes how agents run a plan with `/rotta:execute`. It has three
parts:

- **`models`** sets the model for each tier of subagent: `small` for
  mechanical work, `standard` for most tasks, `large` for hard ones. The ID is
  passed as-is to the agent's subagent tool. A tier you leave out runs on the
  session's own model.
- **`hooks`** are prompts the agent runs at two points. `after_task` runs
  after each task's checks pass, in the subagent that built it. `after_run`
  runs once over the whole change after the plan's checks and goals are done.
  A review is the usual use for both. The project's own checks run either way.
- **`harness`** overrides `models` or `hooks` for one agent: `claude-code`,
  `codex` or `pi`. An override replaces only the keys it sets, and an empty
  string turns a hook off for that agent.

For example, Claude Code subagents on Haiku, Sonnet or Opus by tier, a review
after every task and over the whole run, and no per-task review on pi:

```ts
import { access } from "@michaeldwan/rotta-worker/access";

export const options = {
  name: "rotta",
  domain: "rotta.example.com",
  auth: access(),
  config: {
    hooks: {
      after_task: "Review this task's diff and fix what the review finds.",
      after_run: "Review the whole branch's diff and fix what the review finds.",
    },
    harness: {
      "claude-code": { models: { small: "haiku", standard: "sonnet", large: "opus" } },
      pi: { hooks: { after_task: "" } },
    },
  },
};
```

An agent that loads the execution procedure gets an error instead if
`harness` has a key other than those three, or a model ID spans more than one
line.

## Update a deployment

Set the new version in the deployment repo, then build and deploy:

```sh
cd ~/rotta-deployment
pnpm add --save-exact @michaeldwan/rotta-worker@<version>
pnpm exec cf deploy --mode deploy --dry-run
pnpm exec cf deploy --mode deploy
```

`pnpm add` changes the version in `package.json` and the lockfile together.
Before deploying, compare your development dependencies with
`examples/cloudflare/package.json` at the new release's tag. If they moved,
change yours to match and run `pnpm install`. After the deploy, run the
[checks](#6-check-it) again, check that `/_/health` reports the new version,
and open a project you already had to see its data. Commit the change.

The [GitHub releases](https://github.com/michaeldwan/rotta/releases) list
every version.

Your projects, people and backups carry across updates. They belong to the
Worker's name, its `Project` and `Directory` Durable Objects and its backup
bucket, so keep `name` the same -- a Worker with a new name starts empty. The
Access application and policy are separate from the Worker and stay as they
are.

Some updates change the database. The directory and each project upgrade the
first time they're used after the deploy. Before upgrading a project or the directory, the Worker saves a copy
to the backup bucket; if it can't, it doesn't upgrade. Upgrades only go
forward: an older build refuses a database a newer one has upgraded, so
rolling the Worker back to an earlier version leaves upgraded projects
unreadable. See [Recover from a bad upgrade](#recover-from-a-bad-upgrade).

### Move a linked deployment to the package

A deployment repo set up before the worker was published depends on a clone
of this repo through a `link:` dependency, such as
`"@rotta/worker": "link:../rotta/packages/worker"`, and imports from that
name. Adding the package alone leaves those imports, and the link, in place,
so the next deploy still builds from the clone. Move it over once:

1. Remove the linked dependency with `pnpm remove <its name>`, and add the
   package with `pnpm add --save-exact @michaeldwan/rotta-worker@<version>`.
2. Replace `worker.ts` and `cloudflare.config.ts` with the ones in
   [step 1](#1-create-the-deployment-repo), and add its `tsconfig.json` and
   development dependencies.
3. In your settings file, import `access` from
   `@michaeldwan/rotta-worker/access`, and name the file `rotta.ts`, which
   `worker.ts` and `cloudflare.config.ts` import. Keep its `name` as it was.

Then dry-run and deploy as above. The deployment no longer needs the clone.

## Add and remove people

People are the email rules in your Access policy. To add someone, add an email
rule for them to the policy, in **Zero Trust → Access controls → Policies** or
with `cf`. They sign in at your hostname with your identity provider, and they
show up in the deployment the first time they do.

To remove someone, take their rule out of the policy. Their existing Access
session keeps working until it expires, which can be up to 14 days. To cut
them off sooner, revoke their sessions in Zero Trust. Their past changes keep
their email as the author.

## Backups and restore

Every night at 03:00 UTC the Worker writes the directory and each project to
the backup bucket as JSON:

```
backups/directory/<time>-scheduled.json
backups/projects/<project>/<time>-scheduled.json
```

`<time>` is when the backup ran, such as `2026-11-30T03:00:00.000Z`, and the
project name is URL-encoded, so `acme/web` is `acme%2Fweb`. Each run deletes
everything under `backups/` that's 30 days old or older. If a project fails
to back up, the rest still run, and the Worker logs `backup failed` with the
project's name.

Two other kinds of copy land next to the nightly ones and age out the same
way: `-premigrate-` before an upgrade changes a project's database, and
`-prerestore-` before a restore replaces it.

You can browse the bucket in the Cloudflare dashboard under **R2**.

### Restore a project

A restore replaces one project's rows with a backup of the same project. The
Worker does it through `BackupAdmin`, an entry point only another Worker on
your account can call. You call it from a small Worker you run on your own
machine with `wrangler dev`, which reaches the deployed one through a remote
service binding.

Make a directory for it outside the deployment repo, such as
`~/rotta-restore`, with two files.
`wrangler.jsonc`, with `service` set to your Worker's name:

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

`worker.js`:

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

The check at the top matters. This Worker can overwrite a live project, and a
web page open in your browser can send requests to a port on your machine. It
can't send one with a JSON content type without the Worker's permission, so
only a deliberate request like the `curl` below gets through.

Run it from the deployment repo, so it uses the Wrangler pinned there, signed
in to the same account and listening only on your machine:

```sh
cd ~/rotta-deployment
pnpm exec wrangler dev -c ~/rotta-restore/wrangler.jsonc --ip 127.0.0.1 --port 8788
```

If Wrangler says you aren't signed in, run `pnpm exec wrangler login` first.

Then, from another terminal, name the project and the backup's key:

```sh
curl -sS http://127.0.0.1:8788/restore -H 'content-type: application/json' \
  -d '{"project":"acme/web","key":"backups/projects/acme%2Fweb/2026-11-30T03:00:00.000Z-scheduled.json"}'
```

On success you get `{"saved":"backups/projects/acme%2Fweb/…-prerestore-….json"}`
-- the copy of what the project held before. Restoring that key puts it back.
The dashboard shows the restored project right away.

A restore is refused, with a `refused` object saying why, when:

- the project isn't named exactly as it was created, or the key isn't one of
  that project's backups
- the project's database is older than the deployed Worker. Open the project
  on the dashboard once to upgrade it, then try again.
- the backup was taken before an upgrade that has run since
- someone wrote to the project while the restore was saving its copy. Try
  again.

Stop `wrangler dev` when you're done. Nothing in this directory is deployed.

### Recover from a bad upgrade

Once a project is upgraded, the Worker that upgraded it, or a newer one, is
the only build that will open it. If an update breaks something, the way out
is a fixed build deployed over it.

The `-premigrate-` copy holds the project exactly as it was before the
upgrade, for 30 days. A restore won't load it into the upgraded project,
since it was taken at the older version, but it's there to recover data from
if the upgrade lost any. The directory's nightly copies are for reading in the
same way; a restore only takes projects.

Cloudflare also keeps 30 days of point-in-time recovery for each Durable
Object's storage. rotta has no command that uses it.

## Move a project in or out

`rotta pull` copies a project from a server into a SQLite file on your
machine, and `rotta push` copies one up. Use them to move a project between
deployments, or to keep a copy you can look at. They're the
`rotta` package, which needs Node 24. Run it with `npx`, and
give `--dir` a directory of your own to keep the copies in:

```sh
npx rotta pull acme/web https://rotta.example.com --dir ~/rotta-scratch
```

That writes `~/rotta-scratch/projects/acme+web.db` -- a `/` in the name
becomes `+`. To send it to another server:

```sh
npx rotta push acme/web https://rotta-team.example.com --dir ~/rotta-scratch
```

`--dir` is required: the copies live there and nowhere else.
`npx rotta --help` lists every option, and `--version` prints
the CLI's version.

The whole project moves with its ids: plans, tasks, notes, goals, comments,
history and summaries. Other names it was reachable by stay behind. The copy
keeps the project's name unless you give `--as <name>`.

A destination that already has things is refused unless you add `--replace`.
`push --replace` saves the server's current rows under
`~/rotta-scratch/backups/@hosted/` first and prints the path; pushing that
file with `--snapshot` and `--replace` puts them back. Both ends have to be at
the same database version, and the error says which one to update. The CLI at
the same release as your deployment always matches it, so name the version
when they differ: `npx rotta@2026.10.1 pull ...`.

Each run signs in through Access in a browser on the machine running the
command. The sign-in URL is also printed, and it waits up to 5 minutes. A
server on `http://127.0.0.1` needs no sign-in, so the same commands work
against a [deployment repo run locally](#run-the-deployment-repo-locally).

## Run the deployment repo locally

You can run your deployment's exact build on your machine. It starts with no
projects. It needs an email to sign every local request
in as, in `.dev.vars`:

```sh
cd ~/rotta-deployment
echo 'ROTTA_DEV_EMAIL=alice@example.com' > .dev.vars
pnpm exec cf dev --mode dev
```

The dashboard is at `http://127.0.0.1:8787/` and agents connect to
`http://127.0.0.1:8787/mcp`. Without `.dev.vars`, everything but `/_/health`
answers 401. The email only applies to requests to a loopback address.

`--mode dev` has no summaries. `--mode dev-ai` adds them, using Workers AI on
the account you're signed in to with `cf`.
