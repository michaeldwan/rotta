#!/usr/bin/env node
// Applies a deployment's settings file to Cloudflare Access with the cf CLI:
//
//   mise run worker-access -- packages/worker/deployments/<name>.json [--apply]
//
// Without --apply it's a dry run: it reads the account and prints what it
// would create or update, or that nothing needs changing. With --apply it
// makes those changes. Either way cf needs a login to the account (`cf auth
// login`, or CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID).
//
// For a deployment named <name> (scripts/settings.ts describes the file) it
// keeps three things in the account matching the file, each found by name:
//
// - the identity provider "<name> GitHub": the GitHub OAuth app's client ID
//   from the file. Its client secret is read from THINGS_GITHUB_CLIENT_SECRET,
//   needed only when the provider is created or its client ID changes: the
//   script doesn't compare secrets. When the file names an "identityProvider"
//   instead, that provider must already be in the account, and is used as it
//   is: the script never changes it.
// - the reusable Access policy "<name> people": Allow, including exactly the
//   people's emails, with no exclude or require rules.
// - the self-hosted Access application <name> on the domain: only that
//   policy, only that identity provider, straight to GitHub without a picker,
//   and Managed OAuth with dynamic client registration for clients
//   redirecting to localhost or a loopback address (Claude Code, pi).
//
// Only those fields are compared. An update sends the whole object, as the
// API's PUT replaces it, so whenever one runs, settings the file doesn't
// cover go back to their defaults.
//
// It also prints the account's Access team domain and, once the application
// exists, its AUD tag: the file's "teamDomain" and "aud", which a deploy
// needs (cloudflare.config.ts), saying when the file has other values.
import { readFileSync } from "node:fs";
import { cf } from "./cf.ts";
import { isObject, parseSettings, type Settings } from "./settings.ts";

type Json = Record<string, unknown>;

const usage = "usage: mise run worker-access -- <settings.json> [--apply]\n";
const secretVariable = "THINGS_GITHUB_CLIENT_SECRET";

const show = (value: unknown) => (value === undefined ? "none" : JSON.stringify(value));

/**
 * Every item a `cf … list` command returns. cf prints a page's items without
 * the API's page count, so it reads pages until one has nothing new.
 */
const listAll = async (command: ReadonlyArray<string>): Promise<Array<Json>> => {
  const items: Array<Json> = [];
  const seen = new Set<unknown>();
  for (let page = 1; ; page++) {
    const result = await cf([...command, "list", "--page", String(page), "--per-page", "100"]);
    const batch = result === null ? [] : result;
    if (!Array.isArray(batch)) throw new Error(`cf ${command.join(" ")} list: not a list`);
    const fresh = batch.filter(isObject).filter((item) => !seen.has(item["id"]));
    if (fresh.length === 0) return items;
    for (const item of fresh) {
      seen.add(item["id"]);
      items.push(item);
    }
  }
};

/** A kind of Access object, and its cf command. */
interface Kind {
  readonly what: string;
  readonly command: ReadonlyArray<string>;
}

const identityProviders: Kind = {
  what: "identity provider",
  command: ["zero-trust", "identity-providers"],
};
const policies: Kind = { what: "policy", command: ["zero-trust", "access", "policies"] };
const applications: Kind = {
  what: "application",
  command: ["zero-trust", "access", "applications"],
};

/** The one item of `kind` named `name`, read in full, or undefined for none. */
const find = async (kind: Kind, items: ReadonlyArray<Json>, name: string) => {
  const named = items.filter((item) => item["name"] === name);
  if (named.length > 1) {
    throw new Error(
      `there are ${named.length} Access ${kind.what} objects named "${name}"; delete or rename all but one`,
    );
  }
  const item = named[0];
  if (item === undefined) return undefined;
  const full = await cf([...kind.command, "get", String(item["id"])]);
  if (!isObject(full)) throw new Error(`reading ${kind.what} "${name}" returned nothing`);
  return full;
};

/**
 * Whether `actual` has every value in `desired`: objects key by key (other
 * keys in `actual` are ignored), arrays element by element. An empty array
 * also matches a missing one.
 */
const matches = (desired: unknown, actual: unknown): boolean => {
  if (Array.isArray(desired)) {
    if (desired.length === 0 && (actual === undefined || actual === null)) return true;
    return (
      Array.isArray(actual) &&
      actual.length === desired.length &&
      desired.every((item, index) => matches(item, actual[index]))
    );
  }
  if (isObject(desired)) {
    return isObject(actual) && Object.entries(desired).every(([k, v]) => matches(v, actual[k]));
  }
  return desired === actual;
};

/** The single id in `list`, whose items are ids or objects with one, or undefined. */
const onlyId = (list: unknown) =>
  Array.isArray(list) && list.length === 1
    ? isObject(list[0])
      ? list[0]["id"]
      : list[0]
    : undefined;

/** The identity provider's body, and how an existing one differs from it. */
const identityProvider = (settings: Settings) => {
  const body = (secret: string) => ({
    name: settings.identityProvider ?? `${settings.name} GitHub`,
    type: "github",
    config: { client_id: settings.githubClientId, client_secret: secret },
  });
  const want = body("");
  return {
    name: want.name,
    body,
    changes: (idp: Json) => {
      const changes: Array<string> = [];
      if (idp["type"] !== want.type) changes.push(`type ${show(idp["type"])} to "${want.type}"`);
      const clientId = isObject(idp["config"]) ? idp["config"]["client_id"] : undefined;
      if (clientId !== want.config.client_id) {
        changes.push(`client ID ${show(clientId)} to "${want.config.client_id}"`);
      }
      return changes;
    },
  };
};

/** The policy's body, and how an existing one differs from it. */
const policy = (settings: Settings) => {
  const emails = settings.people.map((person) => person.email);
  const body = {
    name: `${settings.name} people`,
    decision: "allow",
    include: emails.map((email) => ({ email: { email } })),
    exclude: [],
    require: [],
  };
  return {
    name: body.name,
    body,
    changes: (existing: Json) => {
      const changes: Array<string> = [];
      if (existing["decision"] !== body.decision) {
        changes.push(`decision ${show(existing["decision"])} to "${body.decision}"`);
      }
      const include = Array.isArray(existing["include"]) ? existing["include"] : [];
      const have = include.map((rule: unknown) =>
        isObject(rule) && isObject(rule["email"]) && typeof rule["email"]["email"] === "string"
          ? rule["email"]["email"].toLowerCase()
          : undefined,
      );
      const haveEmails = have.filter((email) => email !== undefined);
      const want = emails.map((email) => email.toLowerCase());
      const added = want.filter((email) => !haveEmails.includes(email));
      const removed = haveEmails.filter((email) => !want.includes(email));
      const others = have.length - haveEmails.length;
      if (added.length > 0) changes.push(`add ${added.join(", ")}`);
      if (removed.length > 0) changes.push(`remove ${removed.join(", ")}`);
      if (others > 0) changes.push(`remove ${others} include rule(s) other than an email`);
      if (haveEmails.length !== new Set(haveEmails).size) changes.push("remove repeated emails");
      for (const key of ["exclude", "require"]) {
        const rules = existing[key];
        if (Array.isArray(rules) && rules.length > 0) changes.push(`remove its ${key} rules`);
      }
      return changes;
    },
  };
};

/**
 * The application's body, given its identity provider's and policy's ids,
 * and how an existing one differs from it.
 */
const application = (settings: Settings, idpName: string, policyName: string) => {
  const body = (idpId: string | undefined, policyId: string | undefined) => ({
    name: settings.name,
    domain: settings.domain,
    type: "self_hosted",
    allowed_idps: [idpId],
    auto_redirect_to_identity: true,
    policies: [{ id: policyId, precedence: 1 }],
    oauth_configuration: {
      enabled: true,
      dynamic_client_registration: {
        enabled: true,
        allow_any_on_localhost: true,
        allow_any_on_loopback: true,
        allowed_uris: [],
      },
    },
  });
  return {
    name: settings.name,
    body,
    changes: (app: Json, idpId: string | undefined, policyId: string | undefined) => {
      const want = body(idpId, policyId);
      const changes: Array<string> = [];
      if (app["type"] !== want.type) changes.push(`type ${show(app["type"])} to "${want.type}"`);
      if (app["domain"] !== want.domain) {
        changes.push(`domain ${show(app["domain"])} to ${want.domain}`);
      }
      if (idpId === undefined || onlyId(app["allowed_idps"]) !== idpId) {
        changes.push(`allow only identity provider "${idpName}"`);
      }
      if (app["auto_redirect_to_identity"] !== want.auto_redirect_to_identity) {
        changes.push("send sign-ins straight to GitHub");
      }
      if (policyId === undefined || onlyId(app["policies"]) !== policyId) {
        changes.push(`use only policy "${policyName}"`);
      }
      if (!matches(want.oauth_configuration, app["oauth_configuration"])) {
        changes.push("Managed OAuth with dynamic client registration on localhost and loopback");
      }
      return changes;
    },
  };
};

/** One object's state in the account, and the change to make to it, if any. */
interface Step {
  readonly line: string;
  readonly change?: { readonly needsSecret: boolean; readonly apply: () => Promise<void> };
}

/**
 * Where an object of `kind` stands: its id once it exists, its latest
 * result from the API, and the step that creates or updates it, if needed.
 */
const plan = (
  kind: Kind,
  name: string,
  existing: Json | undefined,
  changes: (existing: Json) => Array<string>,
  create: string,
  body: () => Json,
  needsSecret: boolean,
) => {
  const label = `${kind.what} "${name}"`;
  const ref: { id: string | undefined; result: Json | undefined } = {
    id: existing === undefined ? undefined : String(existing["id"]),
    result: existing,
  };
  if (existing === undefined) {
    const step: Step = {
      line: `${label}: create, ${create}`,
      change: {
        needsSecret,
        apply: async () => {
          const result = await cf([...kind.command, "create"], body());
          if (!isObject(result) || typeof result["id"] !== "string") {
            throw new Error(`creating ${label} returned no id`);
          }
          ref.id = result["id"];
          ref.result = result;
        },
      },
    };
    return Object.assign(ref, { step });
  }
  const diff = changes(existing);
  const step: Step =
    diff.length === 0
      ? { line: `${label}: no changes` }
      : {
          line: `${label}: update, ${diff.join("; ")}`,
          change: {
            needsSecret,
            apply: async () => {
              const result = await cf([...kind.command, "update", ref.id!], body());
              if (isObject(result)) ref.result = result;
            },
          },
        };
  return Object.assign(ref, { step });
};

/** An identity provider the file names but doesn't own: it must exist, and is left as it is. */
const existingProvider = (name: string, found: Json | undefined) => {
  if (found === undefined) {
    throw new Error(`there is no Access identity provider named "${name}" to use`);
  }
  const step: Step = { line: `identity provider "${name}": exists, used as it is` };
  return { id: String(found["id"]), result: found, step };
};

const main = async (args: ReadonlyArray<string>) => {
  const apply = args.includes("--apply");
  const rest = args.filter((arg) => arg !== "--apply");
  const path = rest[0];
  if (path === undefined || rest.length > 1 || path.startsWith("-")) {
    process.stderr.write(usage);
    return 2;
  }
  const settings = parseSettings(readFileSync(path, "utf8"), path);
  const secret = process.env[secretVariable] || undefined;
  const idpWant = identityProvider(settings);
  const policyWant = policy(settings);
  const appWant = application(settings, idpWant.name, policyWant.name);

  const [idpList, policyList, appList, organization] = await Promise.all([
    listAll(identityProviders.command),
    listAll(policies.command),
    listAll(applications.command),
    cf(["zero-trust", "organization", "get"]),
  ]);
  const other = appList.find(
    (app) => app["domain"] === settings.domain && app["name"] !== appWant.name,
  );
  if (other !== undefined) {
    throw new Error(
      `the Access application "${String(other["name"])}" is already on ${settings.domain}; ` +
        `rename it to "${appWant.name}" or delete it`,
    );
  }
  const [idpFound, policyFound, appFound] = await Promise.all([
    find(identityProviders, idpList, idpWant.name),
    find(policies, policyList, policyWant.name),
    find(applications, appList, appWant.name),
  ]);

  const idp =
    settings.identityProvider === undefined
      ? plan(
          identityProviders,
          idpWant.name,
          idpFound,
          idpWant.changes,
          `GitHub with client ID "${settings.githubClientId}"`,
          () => idpWant.body(secret!),
          true,
        )
      : existingProvider(idpWant.name, idpFound);
  const allow = plan(
    policies,
    policyWant.name,
    policyFound,
    policyWant.changes,
    `Allow ${settings.people.map((person) => person.email).join(", ")}`,
    () => policyWant.body,
    false,
  );
  const app = plan(
    applications,
    appWant.name,
    appFound,
    (existing) => appWant.changes(existing, idp.id, allow.id),
    `on ${settings.domain} with Managed OAuth`,
    () => appWant.body(idp.id, allow.id),
    false,
  );
  const steps = [idp.step, allow.step, app.step];
  const changes = steps.flatMap((step) => (step.change === undefined ? [] : [step.change]));

  const out = (line: string) => process.stdout.write(`${line}\n`);
  out(`${path}: ${settings.name} on ${settings.domain}, ${settings.people.length} people`);
  const missingSecret = secret === undefined && changes.some((change) => change.needsSecret);
  if (apply && missingSecret) {
    throw new Error(
      `the GitHub identity provider needs its client secret: set ${secretVariable} ` +
        "to the GitHub OAuth app's client secret. Nothing was changed.",
    );
  }
  for (const step of steps) {
    if (apply && step.change !== undefined) {
      await step.change.apply();
      out(`  ${step.line}: done`);
    } else {
      out(`  ${step.line}`);
    }
  }
  if (changes.length === 0) {
    out("No changes: the account matches the settings.");
  } else if (apply) {
    out(`Applied ${changes.length} change(s).`);
  } else {
    out(`${changes.length} change(s) to make. This was a dry run; pass --apply to make them.`);
    if (missingSecret) {
      out(`Applying needs ${secretVariable}, the GitHub OAuth app's client secret.`);
    }
  }
  // What a deploy needs from the account, as the account has it.
  const deploy = {
    teamDomain: isObject(organization) ? organization["auth_domain"] : undefined,
    aud: app.result?.["aud"],
  };
  for (const [key, value] of Object.entries(deploy)) {
    if (typeof value !== "string") continue;
    const what = key === "aud" ? "Application AUD tag" : "Access team domain";
    out(`${what} ("${key}"): ${value}`);
    if (settings[key as keyof typeof deploy] !== value) {
      out(`  ${path} says ${show(settings[key as keyof typeof deploy])}; set it before deploying`);
    }
  }
  return 0;
};

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`access: ${(error as Error).message}\n`);
  process.exitCode = 1;
}
