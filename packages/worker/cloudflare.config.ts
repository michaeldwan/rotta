// The hosted things: a Worker in front of one SQLite Durable Object per project
// (Project) and one that holds the directory of users, projects and aliases
// (Directory).
//
// `cf dev` serves it locally with no Cloudflare account and no Access: a
// loopback request is DEV_EMAIL's, named by PEOPLE, both from .dev.vars.
// `cf deploy --mode <name>` deploys the deployment packages/worker/deployments/
// <name>.json describes (scripts/settings.ts): the Worker under the
// deployment's name, on its domain, accepting the Access tokens its team
// domain signs for its application's AUD, and recording each of its people
// under their name. Its Access application, policy and identity provider are
// applied separately (scripts/access.ts).
//
// Summaries come from Workers AI (src/summaries.ts), which runs only on a
// Cloudflare account, even under `cf dev`. A deployed Worker always has the AI
// binding; `cf dev` has it only with THINGS_DEV_AI=1 in its environment. With
// the binding, `cf dev` connects to the account cf is signed in to as it
// starts, and exits when cf isn't signed in. Without it, local development,
// the tests and worker-demo touch no account, and generate no summaries.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bindings, defineConfig, exports } from "cf/config";
import { namesByEmail, onWorkersDev, parseSettings } from "./scripts/settings.ts";

/** The Workers AI text model hosted summaries are generated with. */
export const summaryModel = "@cf/zai-org/glm-5.3-flash";

/** The settings of the deployment `name`, which must say how to verify its Access tokens. */
const deployment = (name: string) => {
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) {
    throw new Error(`--mode ${name}: name a file in packages/worker/deployments, without .json`);
  }
  const file = join(dirname(fileURLToPath(import.meta.url)), "deployments", `${name}.json`);
  const settings = parseSettings(readFileSync(file, "utf8"), `deployments/${name}.json`);
  const { teamDomain, aud } = settings;
  if (teamDomain === undefined || aud === undefined) {
    throw new Error(
      `deployments/${name}.json needs "teamDomain" and "aud" to deploy: ` +
        "mise run worker-access prints both once the Access application exists",
    );
  }
  return { ...settings, teamDomain, aud };
};

export default defineConfig({
  worker: ({ mode }) => {
    const settings = mode === undefined ? undefined : deployment(mode);
    const ai = settings !== undefined || process.env["THINGS_DEV_AI"] === "1";
    return {
      name: settings?.name ?? "things",
      // The newest date the workerd bundled with wrangler supports.
      compatibilityDate: "2026-08-15",
      compatibilityFlags: ["nodejs_compat"],
      entrypoint: "src/worker.ts",
      // The Worker reaches its own Durable Objects through `ctx.exports` (the
      // `exports` of cloudflare:workers), on by default since compatibility
      // date 2025-11-17, rather than through `env` bindings.
      exports: {
        Project: exports.durableObject({ storage: "sqlite" }),
        Directory: exports.durableObject({ storage: "sqlite" }),
      },
      env: {
        // Cloudflare Access: the team domain (`<team>.cloudflareaccess.com`)
        // and the application's AUD tag. Both empty only in local development,
        // where a loopback request with no credentials is DEV_EMAIL's.
        ACCESS_TEAM_DOMAIN: bindings.text(settings?.teamDomain ?? ""),
        ACCESS_AUD: bindings.text(settings?.aud ?? ""),
        DEV_EMAIL: bindings.text(""),
        // Each person's name by their lowercased email, as JSON: whom a
        // signed-in email is recorded as. An email without one is refused.
        PEOPLE: bindings.text(JSON.stringify(settings ? namesByEmail(settings.people) : {})),
        // The store's config.json, as JSON: models, hooks, harness overrides.
        THINGS_CONFIG: bindings.text("{}"),
        ...(ai ? { AI: bindings.ai(), SUMMARY_MODEL: bindings.text(summaryModel) } : {}),
      },
      // Only the deployment's domain reaches it, which Access protects: a
      // custom domain, or the Worker's workers.dev URL. No preview URLs.
      domains: settings === undefined || onWorkersDev(settings) ? [] : [settings.domain],
      workersDev: settings !== undefined && onWorkersDev(settings),
      previewUrls: false,
      observability: { enabled: true },
    };
  },
});
