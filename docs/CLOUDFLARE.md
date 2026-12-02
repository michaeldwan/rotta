# Run things on Cloudflare

A separate deployment repo links `@things/worker` from a checkout of things.
One Worker serves the dashboard, MCP and project transfers. Cloudflare Access
protects the hostname and supplies the verified email things records on new
writes. Everyone the policy admits can read and write every project. Use
separate deployments for groups that need separate access.

## Deploy and update

Start with the [linked example](../examples/cloudflare/). Follow the
[things Cloudflare setup skill](../skills/things-cloudflare-setup/SKILL.md)
to link a clean things checkout, configure Access and deploy from the
deployment repo.

- Confirm the account, Worker name and hostname. Configure a self-hosted
  Access application for the whole hostname before deploying. Attach an Allow
  policy for the approved users, then enable Managed OAuth, dynamic client
  registration and loopback redirects for terminal clients.
- Run `pnpm exec cf deploy --mode deploy --dry-run` from the deployment repo.
  Get the owner's approval before deploying or changing any Cloudflare
  resource, including Access policies, routes, bindings and storage.
- After deploying, follow the setup skill's
  [deployment checks](../skills/things-cloudflare-setup/SKILL.md#deploy-and-verify).
- To update, move the linked checkout to the intended clean commit, reinstall
  from its lockfile and repeat the dry run and verification. Keep the Worker
  name, SQLite Durable Object classes and `BACKUPS` binding so the update
  keeps the existing database and recovery data.

To choose a Workers AI summary model, set `summaryModel` in the deployment's
[worker options](../examples/cloudflare/things.ts). Omit it to use the
[built-in default](../packages/worker/src/config.ts). The selected model must return
chat completions with text at `choices[0].message.content`.

## Connect

Open `https://<hostname>/` and sign in through Access. Project pages live at
`https://<hostname>/<project>/`. Use `https://<hostname>/mcp` for your agent
and sign in when it opens a browser. The setup skill has instructions for
Claude Code, pi and Codex. Use `prime` to confirm the resolved project. A
project's first write creates it.

## Add or remove a person

Get approval before editing the Access application's Allow policy. Add an
approved email there and have the person sign in through the configured
identity provider.

To remove someone, update the Allow policy first so they can't sign in again.
Existing dashboard sessions can remain valid until expiry. To end access
promptly, also get approval to revoke sessions. In **Zero Trust → Access
controls → Applications**, edit the application and select **Revoke existing
tokens** to sign everyone out of this application. Per-user revocation affects
that user's sessions across all Access applications in the account.
[Cloudflare Access session revocation](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/#revoke-user-sessions)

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
- Each run opens a browser to sign in through Access on the machine running
  the command. The token stays in memory for that run.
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

## Hosted backups and recovery

Every day at 03:00 UTC the Worker saves each project's rows and the directory
to its private R2 bucket. The project files use the same JSON snapshot format as
project transfer, including ID counters and sequences. The directory file holds
the users, projects and aliases. Each database is read in its own transaction.
Keep the deployment configuration and backup bucket identity with the
deployment records.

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
Worker. Get the owner's approval for the account, Worker, canonical project
name and exact R2 key before restoring. [Service bindings](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/rpc/#named-entrypoints)

Create `wrangler.jsonc` and `restore.js` in a temporary directory. Set `service`
to the Worker name in the deployment repo.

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

Run the following from the deployment repo to use its pinned Wrangler. Verify
the Cloudflare account first and have the operator sign in if needed. This
helper listens on loopback and its remote binding reaches the live Worker.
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
Worker with Ctrl-C. For a restore drill, use a throwaway project on an isolated
deployment with a nightly backup and change one thing before restoring it.
Check that the dashboard shows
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
recovering to before a migration. Confirm the target object and bookmark with
the owner before scheduling recovery. Cloudflare's PITR API is available on
deployed objects. [SQLite Durable Object PITR](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api)

## Local development

`mise run worker-dev` serves the Worker on `http://127.0.0.1:8787`. Put
the identity for loopback requests in `packages/worker/.dev.vars`:

```dotenv
THINGS_DEV_EMAIL=you@example.com
```

State stays in `packages/worker/.wrangler/state`. Set `THINGS_DEV_AI=1`
only when you intend to run summaries on the Cloudflare account that cf is
signed in to. `mise run worker-demo -- <backup-snapshot>` imports a copy of
an existing backup into `storage/worker-demo`. It defaults to the newest
backup of the things project when you omit the file.

`things push` and `things pull` use the local identity against a loopback
Worker. Use an isolated local store for transfer tests.
