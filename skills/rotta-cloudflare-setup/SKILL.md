---
name: rotta-cloudflare-setup
description: Set up or redeploy a rotta server from a separate deployment repo on Cloudflare Workers with Cloudflare Access. Use for choosing the hostname, creating the deployment repo from the @michaeldwan/rotta-worker package, configuring Access and Managed OAuth, updating to a new release, or connecting agents.
---

# Deploy rotta on Cloudflare

The deployment is a small repo of its own that depends on the `@michaeldwan/rotta-worker` npm package at an exact release version. It needs no checkout of rotta. One Worker serves the dashboard, MCP and project transfers. Every person the Access policy admits can read and write every project. rotta records their lowercased Access email as the author.

Get the human's approval before each account change, including enabling services, creating or changing Access policy or app configuration, deploying or redeploying the Worker and its bindings and routes, and deleting resources. State the account, what will change and which resources it affects. Have the human complete interactive sign-ins.

## Prepare a separate repo

Agree on a Worker name, hostname, Cloudflare account and the exact emails allowed in. For a fresh deployment, confirm the name and hostname are unused. A custom hostname must be in a Cloudflare zone in the chosen account. For workers.dev, use `<worker-name>.<account-subdomain>.workers.dev` with the account subdomain from Workers & Pages.

Use Node 24 and pnpm 11. If the human uses mise, `mise use node@24 pnpm@11` in the deployment repo pins both.

Create the deployment repo in an empty directory the human chooses, with `git init -b main`. Write the six files from step 1 of the [Cloudflare guide](https://github.com/michaeldwan/rotta/blob/main/docs/cloudflare.md#1-create-the-deployment-repo): `package.json`, `pnpm-workspace.yaml`, `tsconfig.json`, `rotta.ts`, `worker.ts` and `cloudflare.config.ts`. The same files are in [examples/cloudflare](https://github.com/michaeldwan/rotta/tree/main/examples/cloudflare).

- In `package.json`, set the deployment's package name and keep it private. Depend on `@michaeldwan/rotta-worker` at the latest release, exactly, with no range: `npm view @michaeldwan/rotta-worker version` prints it. Pin the development dependencies, `cf`, `wrangler`, `typescript` and `@cloudflare/workers-types`, to the versions in `examples/cloudflare/package.json` at that release's tag, `https://github.com/michaeldwan/rotta/blob/v<version>/examples/cloudflare/package.json`. Keep `pnpm-workspace.yaml` as given.
- In `rotta.ts`, set `name` to the Worker name and `domain` to the chosen bare hostname. Keep `auth: access()`. rotta's config disables preview URLs and disables workers.dev when you specify a custom domain.
- Keep `cloudflare.config.ts` and `worker.ts` as given. The package ships the built dashboard and agent instructions, so the build compiles only the Worker.

Ignore `node_modules/`, `.cloudflare/`, `.wrangler/`, `.env*` and `.dev.vars*` in the deployment repo. Run `pnpm install` and commit the resulting lockfile with the deployment files. Use a private remote if the human wants one. Run `pnpm exec cf deploy --mode deploy --dry-run` from the deployment repo. Use `pnpm exec cf dev --mode dev` for a local run, with `ROTTA_DEV_EMAIL` set in the deployment repo's `.dev.vars`; without it every route but `/_/health` returns 401. A local run starts with no projects.

## Protect the hostname before deploying

Use the deployment's pinned CLI. Discover commands with `pnpm exec cf cli search 'create Access application'` and similar generic searches. Use the matching command's `--help` and `pnpm exec cf schema <command>` for its flags and API path. Use `--dry-run` where supported to review the request before asking for approval. See [Cloudflare's cf agent guide](https://developers.cloudflare.com/cf/agents/).

Have the human sign in if needed with `pnpm exec cf auth login`. Pin `CLOUDFLARE_ACCOUNT_ID` to the agreed account and clear any zone override for the account-scoped Access commands. Verify the selected account before writes. Zero Trust and R2 must be enabled in that account. Get approval before enabling either service or enrolling in billing. [Zero Trust setup](https://developers.cloudflare.com/cloudflare-one/setup/) · [R2 setup](https://developers.cloudflare.com/r2/get-started/#before-you-begin)

Confirm the approved users can sign in through a configured Access identity provider. If you need to add or allow a login method such as email one-time PIN, get approval for that change too. [Access identity providers](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/)

1. Create a dedicated reusable **Allow** policy whose Include rules are the approved email addresses. Use one rule per address. Use no Everyone or Bypass rule. After approval, the pinned CLI accepts this form:

   ```sh
   pnpm exec cf zero-trust access policies create \
     --name 'rotta sample access' --decision allow \
     --include '[{"email":{"email":"operator@example.com"}}]'
   ```

   Save the returned policy ID. If retrying after an error, check whether the policy already exists before attempting another create.

2. Create one account-level **Self-hosted** Access application for the exact hostname with no path. Attach the policy from step 1. Turn on Managed OAuth and dynamic client registration, allow both localhost and loopback redirects, and set a 5-minute access token lifetime with a 336-hour OAuth grant and a 336-hour application session. Hostname-level Access supports the dashboard's WebSocket upgrades. The Worker's Access setting uses a Worker-level policy that returns 403 for WebSocket upgrades. [Cloudflare Workers Access guide](https://developers.cloudflare.com/workers/configuration/cloudflare-access/) · [Managed OAuth settings](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/#managed-oauth-settings)

   The pinned CLI takes a JSON body for this operation. Replace the sample name, hostname and policy ID, and save this body to a scratch file outside the repo:

   ```json
   {
     "name": "rotta sample",
     "type": "self_hosted",
     "domain": "rotta-sample.example.com",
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
curl -sS -D - -o /dev/null -H 'Accept: application/json' "$origin/"
curl -sS -D - -o /dev/null -H 'Accept: application/json, text/event-stream' "$origin/mcp"
```

The browser request returns a 302 to Access login. The root JSON request and the MCP request return 401 with a `WWW-Authenticate` header pointing to OAuth resource metadata. Keep `text/event-stream` in the MCP request's `Accept` header so Access handles it as Streamable HTTP. The transfer CLI uses the root challenge and agents use the MCP challenge. Check the advertised metadata URLs and review the hostname and policy again in Access. A 401 alone can come from the Worker. If a check fails, resolve it before connecting clients.

Have an allowed user sign in to the dashboard at `$origin/`. Open `$origin/_/me` to check the recorded identity and `$origin/_/health` to check that the reported version is the `@michaeldwan/rotta-worker` version in `package.json`. Use a project read over MCP to check the client. When an MCP write is in scope, use an approved scratch project and check that the dashboard shows the write without a reload.

## Connect agents

Start each agent from the repo whose project it should see. Use the full `https://<hostname>/mcp` URL. Follow [Connect agents](https://github.com/michaeldwan/rotta/blob/main/docs/connect-agents.md) for the install and sign-in commands and for choosing a project. Get approval before changing an agent's existing rotta setup.

- **Claude Code.** `claude plugin marketplace add michaeldwan/rotta`, then `claude plugin install rotta@rotta`. Start Claude Code with `ROTTA_MCP_URL` set. In `/mcp`, select the plugin's rotta server and authenticate in the browser.
- **pi.** `pi install npm:pi-rotta`. Start pi with `ROTTA_MCP_URL` set. In the interactive `/mcp` menu, choose `rotta` and sign in. A project `.pi/mcp.json` entry named `rotta` takes precedence over the extension. Check for one if pi connects to the wrong server.
- **Codex.** `codex plugin marketplace add michaeldwan/rotta`, then `codex plugin add rotta@rotta`. Add the `[mcp_servers.rotta]` entry from the guide to the user's Codex `config.toml`, with the URL and the plugin-cache `http_headers_helper`. Codex runs the helper without `CODEX_HOME`, so with a custom `CODEX_HOME` write that directory's absolute path into the helper, double-quoted, with the `*` outside the quotes. Use `codex mcp login rotta` for OAuth. The project header comes from the session repo's `git config rotta.project <project>` or its `origin` repo name. Codex reads the URL from its config and ignores `ROTTA_MCP_URL` and `ROTTA_PROJECT`.

Use `prime` to confirm the client resolved the expected project. Connecting and reading leave the project list alone. A project's first write creates it.

## Move a project in

After approval, follow [Move a project in or out](https://github.com/michaeldwan/rotta/blob/main/docs/cloudflare.md#move-a-project-in-or-out), which runs `npx rotta` with `--dir`, from a machine where the human can finish browser sign-in. Use a scratch project for a rehearsal.

## Update to a new release

If the deployment repo depends on a clone through a `link:` dependency, follow the guide's [Move a linked deployment to the package](https://github.com/michaeldwan/rotta/blob/main/docs/cloudflare.md#move-a-linked-deployment-to-the-package) instead. Otherwise, in the deployment repo, run `pnpm add --save-exact @michaeldwan/rotta-worker@<version>`, and bring the development dependencies into line with `examples/cloudflare/package.json` at that release's tag if they changed. Keep the Worker name, hostname, Access application, backup binding and SQLite `Project` and `Directory` classes. Run the same dry run, check the existing Access configuration, get approval, and deploy again. Repeat the signed-out checks, check that `/_/health` reports the new version and read an existing project to confirm its data is still there. Commit the version change.

Database upgrades go forward. An older build refuses a project or directory after a newer build migrates it. A Worker version rollback alone can't undo a database migration. [Hosted recovery](https://github.com/michaeldwan/rotta/blob/main/docs/cloudflare.md#recover-from-a-bad-upgrade)

## Clean up a throwaway deployment

For a throwaway deployment, record the resource names and IDs as you create them. With approval, delete the Worker before lifting Access protection, then delete its dedicated Access application and policy and any storage created for that deployment, including the R2 bucket. In non-interactive sessions, `cf` delete commands can silently cancel without `--force`. Use it only for a specifically approved deletion and read the account inventory back to confirm the resources are gone.
