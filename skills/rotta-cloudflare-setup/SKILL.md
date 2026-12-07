---
name: rotta-cloudflare-setup
description: Set up, redeploy or delete a rotta server from a separate deployment repo on Cloudflare Workers with Cloudflare Access. Use for choosing the hostname, creating the deployment repo from the @michaeldwan/rotta-worker package, configuring Access and Managed OAuth, updating to a new release, connecting agents with rotta setup, or deleting a deployment and removing rotta from a machine with rotta uninstall.
---

# Deploy rotta on Cloudflare

The deployment is a small repo of its own that depends on the `@michaeldwan/rotta-worker` npm package at an exact release version. It needs no checkout of rotta. One Worker serves the dashboard, MCP and project transfers. Every person the Access policy admits can read and write every project. rotta records their lowercased Access email as the author.

Get the human's approval before each account change, including enabling services, creating or changing Access policy or app configuration, deploying or redeploying the Worker and its bindings and routes, and deleting resources. State the account, what will change and which resources it affects. Have the human complete interactive sign-ins.

## Prepare a separate repo

Agree on a Worker name, hostname, Cloudflare account and the exact emails allowed in. For a fresh deployment, confirm the name and hostname are unused. A custom hostname must be in a Cloudflare zone in the chosen account. For workers.dev, use `<worker-name>.<account-subdomain>.workers.dev` with the account subdomain from Workers & Pages.

Use Node 24 and pnpm. If the human uses mise, `mise use node@24 pnpm` in the deployment repo sets both up.

Create the deployment repo in an empty directory the human chooses, with `git init -b main`. Write the six files from step 1 of the [Cloudflare guide](https://github.com/michaeldwan/rotta/blob/main/docs/cloudflare.md#1-create-the-deployment-repo): `package.json`, `pnpm-workspace.yaml`, `tsconfig.json`, `rotta.ts`, `worker.ts` and `cloudflare.config.ts`. The same files are in [examples/cloudflare](https://github.com/michaeldwan/rotta/tree/main/examples/cloudflare).

- In `package.json`, set the deployment's package name and keep it private. Don't write dependency versions by hand: after the files are written, run `pnpm add --save-exact @michaeldwan/rotta-worker` and `pnpm add --save-dev --save-exact cf wrangler tsrs @cloudflare/workers-types`. Keep `pnpm-workspace.yaml` as given.
- In `rotta.ts`, set `name` to the Worker name and `domain` to the chosen bare hostname. Keep `auth: access()`. rotta's config disables preview URLs and disables workers.dev when you specify a custom domain.
- Keep `cloudflare.config.ts` and `worker.ts` as given. The package ships the built dashboard and agent instructions, so the build compiles only the Worker.

Ignore `node_modules/`, `.cloudflare/`, `.wrangler/`, `.env*` and `.dev.vars*` in the deployment repo. Commit the lockfile the `pnpm add` commands wrote with the deployment files. Use a private remote if the human wants one. Run `pnpm exec cf deploy --mode deploy --dry-run` from the deployment repo. Use `pnpm exec cf dev --mode dev` for a local run, with `ROTTA_DEV_EMAIL` set in the deployment repo's `.dev.vars`; without it every route but `/_/health` returns 401. A local run starts with no projects.

## Protect the hostname before deploying

Use the deployment's pinned CLI. Discover commands with `pnpm exec cf cli search 'create Access application'` and similar generic searches. Use the matching command's `--help` and `pnpm exec cf schema <command>` for its flags and API path. Use `--dry-run` where supported to review the request before asking for approval. See [Cloudflare's cf agent guide](https://developers.cloudflare.com/cf/agents/) and [cf CLI quirks](#cf-cli-quirks) below.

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

Have an allowed user sign in to the dashboard at `$origin/`. Open `$origin/_/me` to check the recorded identity and `$origin/_/health` to check that the reported version is the `@michaeldwan/rotta-worker` version in `package.json`. The project list starts empty: projects are created only with `create_project`.

If you check the signed-in routes from a terminal with `cloudflared` instead, never print an access token. Run `cloudflared access login --quiet "$origin"`: it signs in through the browser and stores the token, and without `--quiet` it prints the token. Then `cloudflared access curl "$origin/_/me"` and `cloudflared access curl "$origin/_/health"` send the stored token in a request header, so add no curl flag that prints request headers, such as `-v` or `--trace`. Never run `cloudflared access token`, which prints the token, and never put a token in a command's output, a file in the repo, or the conversation.

Then [connect agents](#connect-agents) and end with the [check from a fresh session](#check-from-a-fresh-session-in-another-repo).

## Move a project in

After approval, follow [Move a project in or out](https://github.com/michaeldwan/rotta/blob/main/docs/cloudflare.md#move-a-project-in-or-out), which runs `npx rotta` with `--dir`, from a machine where the human can finish browser sign-in. Use a scratch project for a rehearsal.

## Update to a new release

In the deployment repo, run `pnpm update --latest`, which moves every dependency to its latest release and keeps the versions exact. Keep the Worker name, hostname, Access application, backup binding and SQLite `Project` and `Directory` classes. Run the same dry run, check the existing Access configuration, get approval, and deploy again. Repeat the signed-out checks, check that `/_/health` reports the new version and read an existing project to confirm its data is still there. Commit the version change.

Database upgrades go forward. An older build refuses a project or directory after a newer build migrates it. A Worker version rollback alone can't undo a database migration. [Hosted recovery](https://github.com/michaeldwan/rotta/blob/main/docs/cloudflare.md#recover-from-a-bad-upgrade)

## Delete a deployment

Deleting is permanent: once the Worker and its bucket are deleted, treat every project and backup as gone. Get the human's approval before each deletion, one resource at a time, stating the account, the resource's name and ID, and what is lost with it. For a throwaway deployment, record the resource names and IDs as you create them.

1. **Confirm the target.** Agree on the account, Worker name and hostname. Verify the selected account, then read the inventory with the pinned CLI: `pnpm exec cf workers list`, `pnpm exec cf r2 buckets list`, `pnpm exec cf zero-trust access applications list` and `pnpm exec cf zero-trust access policies list`. Show the human the Worker, the backup bucket, and the Access application and policy that belong to this deployment. Leave out anything another deployment or application uses.
2. **Offer a copy of each project first.** List the projects with the rotta `projects` tool, or have the human read the dashboard's project list. Offer to pull each one, and pull only the ones the human approves, into a directory they choose outside the deployment repo: `rotta pull <project> https://<hostname> --dir <dir>`. The human finishes the browser sign-in for each pull. Confirm each pull reported its rows before going on. If the human declines, have them say the projects can be lost.
3. **Delete the Worker** after approval, while Access still protects the hostname: `pnpm exec cf workers delete <worker>`.
4. **Delete the Access application, then its policy,** each after approval: `pnpm exec cf zero-trust access applications delete <app id>` and `pnpm exec cf zero-trust access policies delete <policy id>`. Keep a policy that another application uses.
5. **Delete the backup bucket** after approval: `pnpm exec cf r2 buckets delete <bucket name>`. If Cloudflare refuses a bucket that still holds backups, get approval to empty it first.
6. **Read the inventory back** with the list commands from step 1 and confirm each resource is gone. Pass `--force` only for a specifically approved deletion (see [cf CLI quirks](#cf-cli-quirks)).
7. **Remove rotta from each machine that connected,** after approval. `rotta uninstall` takes rotta out of every agent installed there and removes the config file, the sign-ins, and the binary that setup or the install script put in place. It doesn't ask first. It leaves a CLI that npm, pnpm or mise installed and prints the command that removes it. If an agent's step fails, it keeps the files and exits 1; fix the problem and run it again. On a machine that also uses another rotta server, don't uninstall: run `rotta logout https://<hostname>`, and set the other server's URL with `rotta config set url <url>`.

Leave the deployment repo for the human to delete.

## cf CLI quirks

- `cf deploy` and `cf dev` always need `--mode`: `deploy` for production, `dev` or `dev-ai` for a local run.
- Access commands are account-scoped. Pin `CLOUDFLARE_ACCOUNT_ID` to the agreed account and clear any zone override before running them.
- `cf zero-trust access applications create` takes the application as a JSON `--body`.
- Find commands with `cf cli search`, and read a command's flags and API path with its `--help` and `cf schema <command>`.
- In a non-interactive session, `cf` delete commands can cancel silently without `--force`. Check the inventory after a delete rather than trusting its exit.

## Connect agents

Agents connect through the `rotta` CLI, installed once per machine. Follow [Connect agents](https://github.com/michaeldwan/rotta/blob/main/docs/connect-agents.md) for details.

1. **Check what's there.** Setup changes the human's agent configuration, so get approval before running it on a machine that already has a rotta setup. Look first: if `rotta` is installed, run `rotta identify` in the human's home directory and note the `url` and `config.file` it reports. Without `--url`, setup keeps the URL already configured.
2. **Install the CLI** after approval, unless `rotta --version` already works: `curl -fsSL https://raw.githubusercontent.com/michaeldwan/rotta/main/install.sh | sh`. It's a single binary for macOS and Linux and doesn't need Node. The script installs it at `~/.local/share/rotta/bin/rotta` and links `~/.local/bin/rotta` to it. If `~/.local/bin` isn't on `PATH`, it says so; then run `~/.local/bin/rotta` by its path. `npm install -g rotta` and `mise use -g github:michaeldwan/rotta` install it too.
3. **Run setup** after approval: `rotta setup --url https://<hostname> --json`. It saves the URL in `~/.config/rotta/config.json`, opens the browser for the human to sign in through Access, copies the CLI's binary to `~/.local/share/rotta/bin/rotta` and records that path for the agents to run, and installs the integration for each of Claude Code, Codex, pi and Antigravity on `PATH`. `--json` prints the report as JSON, which it would print anyway under an agent. Read it: `ok` must be true, `sign_in.status` `new` or `signed_in`, and each found agent's steps `changed` or `unchanged`. A `failed` step's `detail` says what went wrong, and its `fix`, when there is one, how to fix it. A failed `version` step means that agent's rotta integration isn't on the CLI's release, so setup kept the agents' existing relay record; apply the fix and run setup again.
4. **Choose projects.** By default a repo's project is its `origin` repository name. Set another with `rotta config set project <name> --path <dir>` for a directory tree, or `git config rotta.project <name>` in a repo. A project the server doesn't have is refused until an agent calls `create_project`, so create projects only when the human names them.

## Check from a fresh session in another repo

End every setup, redeploy or connection change with a check in each agent the human uses, Claude Code, Codex, pi and Antigravity, from a repo other than the deployment repo, such as one the human works in. Use a new session in each, started after setup, so it loads the new integration: restart Claude Code, start a new Codex thread, or start a new pi or Antigravity session.

1. In a terminal in that repo, run `rotta identify`. Check that `url` is `https://<hostname>/mcp` and that `project.value` is the project the human expects. A `missing` value comes with its `fix`.
2. In each agent's session there, ask it to call the rotta `prime` tool with `{"topic":"reference"}`. It should return rotta's reference for types, goals and claims. This shows the server is reachable and the sign-in works.
3. Ask it to call `list`. On an existing project it returns that project's open things. On a fresh deployment it's refused with `unknown_project` and the server's existing projects; create the project with `create_project` only if the human approves the name, then `list` again.

Each refused call's result has a `code` and a `fix`, such as `not_signed_in` with `rotta login <origin>`. The [error table](https://github.com/michaeldwan/rotta/blob/main/docs/connect-agents.md#when-a-call-fails) lists them all. After a fix, retry in the same session; it doesn't need restarting. If an agent has no rotta tools at all, run `rotta setup --json` again and read its report: in Claude Code, the plugin's `rotta` server's instructions and its MCP log say what's wrong; pi warns at the start of the session; and `codex mcp list` or `agy mcp list` shows the registered command.
