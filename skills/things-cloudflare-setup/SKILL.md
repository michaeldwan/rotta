---
name: things-cloudflare-setup
description: Set up or redeploy a things server from a separate deployment repo on Cloudflare Workers with Cloudflare Access. Use for choosing the hostname, linking a things checkout, configuring Access and Managed OAuth, connecting agents, or pushing a local project to that deployment.
---

# Deploy things on Cloudflare

Use [the linked Cloudflare example](../../examples/cloudflare/) for the deployment files. One Worker serves the dashboard, MCP and project transfers. Every person the Access policy admits can read and write every project. Things records their lowercased Access email as the author.

Get the human's approval before each account change, including enabling services, creating or changing Access policy or app configuration, deploying or redeploying the Worker and its bindings and routes, and deleting resources. State the account, what will change and which resources it affects. Get separate approval before every `things push`, naming the source store and project, destination and any replacement. Have the human complete interactive sign-ins.

## Prepare a separate repo

Agree on a Worker name, hostname, Cloudflare account and the exact emails allowed in. For a fresh deployment, confirm the name and hostname are unused. A custom hostname must be in a Cloudflare zone in the chosen account. For workers.dev, use `<worker-name>.<account-subdomain>.workers.dev` with the account subdomain from Workers & Pages.

Use a clean `main` checkout of things with `mise` installed. Run `mise install` and `mise exec -- pnpm install --frozen-lockfile` there. Use the Node and pnpm versions from the checkout's [mise.toml](../../mise.toml) in the deployment repo too.

Initialize a separate local Git repo and copy the contents of `examples/cloudflare/` into it. For sibling directories named `things` and `things-deployment`:

```sh
mkdir ../things-deployment
cd ../things-deployment
git init -b main
cp ../things/examples/cloudflare/* .
```

- In `package.json`, set the deployment's package name, keep it private, and change `@things/worker` to `link:../things/packages/worker` for this layout. Adjust the path for other layouts. `file:` copies the package without its workspace dependencies and catalog. Keep the example's `cf` and `wrangler` versions and `pnpm-workspace.yaml`.
- In `things.ts`, set `name` to the Worker name and `domain` to the chosen bare hostname. Keep `auth: access()`. Things' config disables preview URLs and disables workers.dev when you specify a custom domain.
- Keep `cloudflare.config.ts` and `worker.ts` wired as in the example. `thingsWorker()` builds the dashboard and embeds prime from the linked checkout during the build. The Access host needs no GitHub OAuth app or Worker sign-in secrets.

Ignore `node_modules/`, `.cloudflare/`, `.wrangler/`, `.env*` and `.dev.vars*` in the deployment repo. Run `pnpm install` and keep the resulting lockfile with the deployment files. Use a private remote if the human wants one. Run `pnpm exec cf deploy --mode deploy --dry-run` from the deployment repo. Record the linked checkout's `git rev-parse HEAD` so you can compare its prefix with the deployed version. Use `pnpm exec cf dev --mode dev` for local development.

## Protect the hostname before deploying

Use the deployment's pinned CLI. Discover commands with `pnpm exec cf cli search 'create Access application'` and similar generic searches. Use the matching command's `--help` and `pnpm exec cf schema <command>` for its flags and API path. Use `--dry-run` where supported to review the request before asking for approval. See [Cloudflare's cf agent guide](https://developers.cloudflare.com/cf/agents/).

Have the human sign in if needed with `pnpm exec cf auth login`. Pin `CLOUDFLARE_ACCOUNT_ID` to the agreed account and clear any zone override for the account-scoped Access commands. Verify the selected account before writes. Zero Trust and R2 must be enabled in that account. Get approval before enabling either service or enrolling in billing. [Zero Trust setup](https://developers.cloudflare.com/cloudflare-one/setup/) · [R2 setup](https://developers.cloudflare.com/r2/get-started/#before-you-begin)

Confirm the approved users can sign in through a configured Access identity provider. If you need to add or allow a login method such as email one-time PIN, get approval for that change too. [Access identity providers](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/)

1. Create a dedicated reusable **Allow** policy whose Include rules are the approved email addresses. Use one rule per address. Use no Everyone or Bypass rule. After approval, the pinned CLI accepts this form:

   ```sh
   pnpm exec cf zero-trust access policies create \
     --name 'things sample access' --decision allow \
     --include '[{"email":{"email":"operator@example.com"}}]'
   ```

   Save the returned policy ID. If retrying after an error, check whether the policy already exists before attempting another create.

2. Create one account-level **Self-hosted** Access application for the exact hostname with no path. Attach the policy from step 1. Turn on Managed OAuth and dynamic client registration, allow both localhost and loopback redirects, and set a 5-minute access token lifetime with a 336-hour OAuth grant and a 336-hour application session. Hostname-level Access supports the dashboard's WebSocket upgrades. The Worker's Access setting uses a Worker-level policy that returns 403 for WebSocket upgrades. [Cloudflare Workers Access guide](https://developers.cloudflare.com/workers/configuration/cloudflare-access/) · [Managed OAuth settings](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/#managed-oauth-settings)

   The pinned CLI takes a JSON body for this operation. Replace the sample name, hostname and policy ID, and save this body to a scratch file outside the repo:

   ```json
   {
     "name": "things sample",
     "type": "self_hosted",
     "domain": "things-sample.example.com",
     "session_duration": "336h",
     "policies": [{ "id": "REPLACE_WITH_POLICY_ID", "precedence": 1 }],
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

   After approval, run `pnpm exec cf zero-trust access applications create --body "$(cat "$access_app_body")"`, where `access_app_body` is the scratch file's path. You can set the same fields in **Zero Trust → Access controls → Applications**. If the dashboard requires saving before editing **Advanced settings**, get approval for each save and finish both before deploying. [Access application API](https://developers.cloudflare.com/api/resources/zero_trust/subresources/access/subresources/applications/methods/create/)

3. Read the application and attached policy back before deploying. With the pinned CLI, use `pnpm exec cf zero-trust access applications get "$app_id"` and `pnpm exec cf zero-trust access policies get "$policy_id"`, or inspect both in Zero Trust. Check the full hostname, OAuth settings and the attached Allow policy's exact email list. Check for overlapping app paths or broader rules on that hostname. Resolve discrepancies before deploying.

## Deploy and verify

After approval, run `pnpm exec cf deploy --mode deploy` from the deployment repo. The first deploy provisions the private `BACKUPS` R2 binding and starts the nightly backup schedule. Confirm the Worker is routed only at the intended hostname.

Set `origin` to `https://<hostname>` and use signed-out requests without following redirects:

```sh
curl -sS -D - -o /dev/null -H 'Accept: text/html' "$origin/"
curl -sS -D - -o /dev/null -H 'Accept: application/json' "$origin/mcp"
```

The first returns a 302 to Access login. The second returns 401 with a `WWW-Authenticate` header pointing to OAuth resource metadata. Check the advertised metadata URL and review the hostname and policy again in Access. A 401 alone can come from the Worker. If a check fails, resolve it before connecting clients or copying projects.

Have an allowed user sign in to the dashboard at `$origin/`. Open `$origin/_/me` to check the recorded identity and `$origin/_/health` to compare the reported commit with the linked checkout. Use a project read over MCP to check the client. When an MCP write is in scope, use an approved scratch project and check that the dashboard shows the write without a reload.

## Connect agents

Start each agent from the repo whose project it should see. Use the full `https://<hostname>/mcp` URL. [Integration installation](../../README.md#claude-code) · [Project selection](../../README.md#project-selection-and-integrations)

- **Claude Code.** Install the things plugin from its marketplace. Start Claude Code with `THINGS_MCP_URL` and `THINGS_PROJECT` set in its environment. In `/mcp`, select the plugin's things server and authenticate in the browser.
- **pi.** Install the things pi package, or start pi with `-e /absolute/path/to/things/harness/pi`. Set `THINGS_MCP_URL` and `THINGS_PROJECT` in the launch environment. In the interactive `/mcp` menu, choose `things` and sign in. A project `.pi/mcp.json` entry named `things` takes precedence over the extension. Check for one if pi connects to the wrong server.
- **Codex.** For a persistent change, run `THINGS_MCP_URL=https://<hostname>/mcp /absolute/path/to/things/scripts/install-codex /absolute/path/to/things`. This replaces the existing `things` MCP entry in the user's Codex config, so get approval before repointing a user's existing setup. If the integration is already installed, use `-c 'mcp_servers.things.url="https://<hostname>/mcp"'` on both login and launch for a temporary override. Use `codex mcp login things` for OAuth. The project header comes from the session repo's `git config things.project <project>` or its `origin` repo name. Codex reads the URL from its config and skips `THINGS_PROJECT`.

Use `prime` to confirm the client resolved the expected project. Connecting and reading leave the project list alone. A project's first write creates it.

## Push a local project

Use an installed `things` CLI whose migrations match the deployed build. After approval, run this from a machine where the human can finish browser sign-in. Use the base HTTPS URL.

```sh
things push "$project" "$origin" --dir "$store"
```

This copies all project rows and their history from a fresh backup. Use `--as <name>` to choose a different destination. An occupied destination is refused by default. If the human explicitly approves `--replace`, the CLI saves the previous hosted rows locally and prints the backup path. Verify the destination project in the dashboard. Use a scratch store and a scratch project for a rehearsal.

## Redeploy and clean up

Update the linked checkout to the newer clean `main` commit, reinstall its dependencies with the frozen lockfile, and bring the deployment repo's tool pins into line with the example if they changed. Keep the Worker name, hostname, Access application, backup binding and SQLite `Project` and `Directory` classes. Run the same dry run, check the existing Access configuration, get approval, and deploy again. Repeat the signed-out checks, verify the new commit and read an existing project to confirm its data is still there.

Database upgrades go forward. An older build refuses a project or directory after a newer build migrates it. A Worker version rollback alone can't undo a database migration. [Hosted recovery](../../docs/CLOUDFLARE.md#recover-from-a-migration)

## Preserve rollback when taking over a GitHub deployment

Before switching an existing Worker from GitHub sign-in, record its active Worker version ID and the `BACKUPS` and `OAUTH_KV` resource IDs. Keep the GitHub OAuth app, Worker secrets and OAuth namespace until the owner accepts the move. New changes record Access emails, and prior changes retain their GitHub display names. Verify that the Access deployment keeps the same backup bucket. Cloudflare drops the unused `OAUTH_KV` binding from the new version while leaving the namespace in place.

If the move needs rollback and the database schema is compatible, use the recorded GitHub version. With approval, remove the new hostname Access application so GitHub OAuth discovery can reach the Worker, then run `pnpm exec wrangler rollback "$legacy_version" --name "$worker_name" --yes` from the deployment repo. Check GitHub sign-in and compare project exports against the saved baseline. A fresh legacy deploy tries to provision `OAUTH_KV` again and can fail because the namespace title is already taken. The recorded version retains the original binding. [Cloudflare rollback limits](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/#bindings)

## Clean up a throwaway deployment

For a throwaway deployment, record the resource names and IDs as you create them. With approval, delete the Worker before lifting Access protection, then delete its dedicated Access application and policy and any storage created for that deployment, including the R2 bucket. In non-interactive sessions, `cf` delete commands can silently cancel without `--force`. Use it only for a specifically approved deletion and read the account inventory back to confirm the resources are gone.
