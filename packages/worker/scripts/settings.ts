// A deployment's settings: the JSON file in packages/worker/deployments/ that
// says what one hosted things is called, where it's served, and who may sign
// in to it.
//
//   {
//     "name": "things",
//     "domain": "things.example.com",
//     "githubClientId": "Iv23li0123456789abcd",   (or "identityProvider": "GitHub")
//     "teamDomain": "example.cloudflareaccess.com",
//     "aud": "0123…cdef",
//     "people": [{ "name": "md", "email": "md@example.com" }]
//   }
//
// `scripts/access.ts` applies it to Cloudflare Access: the GitHub identity
// provider (the GitHub OAuth app's client ID; its secret is never in the
// file), or an identity provider already in the account, named by
// "identityProvider" and used as it is; the Allow policy built from the
// people's emails; and the Access application on the domain. A domain under
// workers.dev, `<name>.<subdomain>.workers.dev`, is the Worker's own
// workers.dev URL rather than a custom domain. It also prints the account's team domain and
// the application's AUD tag, which go in the file once the application
// exists. `cf deploy --mode <name>` deploys deployments/<name>.json
// (cloudflare.config.ts): the Worker named `name` on the domain, verifying
// Access tokens from `teamDomain` for `aud`, and recording each signed-in
// person under their name. This module uses no Node APIs, so the Worker's
// config can import it as well as the Node scripts can.

/** One person who may sign in: their email, and the name to record for them. */
export interface Person {
  readonly name: string;
  readonly email: string;
}

export interface Settings {
  /** Names the deployment's Access application, policy and identity provider. */
  readonly name: string;
  /** The hostname the Worker and its Access application are served on. */
  readonly domain: string;
  /** The GitHub OAuth app's client ID, for an identity provider this deployment owns. */
  readonly githubClientId?: string;
  /**
   * The name of an identity provider already in the account, used as it is
   * instead of one this deployment owns. Exactly one of this and
   * `githubClientId` is set.
   */
  readonly identityProvider?: string;
  /**
   * The account's Cloudflare Access team domain, `<team>.cloudflareaccess.com`,
   * which signs the tokens the Worker accepts. Needed to deploy.
   */
  readonly teamDomain?: string;
  /** The Access application's AUD tag, which those tokens carry. Needed to deploy. */
  readonly aud?: string;
  readonly people: ReadonlyArray<Person>;
}

const keys = [
  "name",
  "domain",
  "githubClientId",
  "identityProvider",
  "teamDomain",
  "aud",
  "people",
];
const personKeys = ["name", "email"];
const hostname = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Whether `value` is a JSON object: not null and not an array. */
export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "" && value === value.trim();

/**
 * Parses a settings file's text, or throws an Error naming `source` and every
 * problem found.
 */
export const parseSettings = (text: string, source: string): Settings => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`${source}: not JSON: ${(error as Error).message}`);
  }
  const problems: Array<string> = [];
  if (!isObject(value)) {
    throw new Error(`${source}: settings must be a JSON object`);
  }
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) problems.push(`unknown key "${key}"`);
  }
  if (!nonEmpty(value["name"])) problems.push(`"name" must be a nonempty string`);
  if (typeof value["domain"] !== "string" || !hostname.test(value["domain"])) {
    problems.push(`"domain" must be a lowercase hostname, like things.example.com`);
  }
  if (typeof value["domain"] === "string" && value["domain"].endsWith(".workers.dev")) {
    const labels = value["domain"].split(".");
    if (labels.length !== 4 || labels[0] !== value["name"]) {
      problems.push(
        `"domain" on workers.dev must be the Worker's own URL, <name>.<subdomain>.workers.dev`,
      );
    }
  }
  const idp = ["githubClientId", "identityProvider"].filter((key) => value[key] !== undefined);
  if (idp.length !== 1) {
    problems.push(
      `set exactly one of "githubClientId" (the GitHub OAuth app's client ID) and ` +
        `"identityProvider" (the name of one already in the account)`,
    );
  } else if (value["githubClientId"] !== undefined && !nonEmpty(value["githubClientId"])) {
    problems.push(`"githubClientId" must be the GitHub OAuth app's client ID`);
  } else if (value["identityProvider"] !== undefined && !nonEmpty(value["identityProvider"])) {
    problems.push(`"identityProvider" must name an identity provider in the account`);
  }
  if (
    value["teamDomain"] !== undefined &&
    (typeof value["teamDomain"] !== "string" || !hostname.test(value["teamDomain"]))
  ) {
    problems.push(`"teamDomain" must be a lowercase hostname, like example.cloudflareaccess.com`);
  }
  if (value["aud"] !== undefined && !nonEmpty(value["aud"])) {
    problems.push(`"aud" must be the Access application's AUD tag`);
  }
  const people = value["people"];
  if (!Array.isArray(people) || people.length === 0) {
    problems.push(`"people" must list at least one person as {"name", "email"}`);
  } else {
    const names = new Set<string>();
    const emails = new Set<string>();
    people.forEach((person: unknown, index) => {
      const at = `people[${index}]`;
      if (!isObject(person)) {
        problems.push(`${at} must be {"name", "email"}`);
        return;
      }
      for (const key of Object.keys(person)) {
        if (!personKeys.includes(key)) problems.push(`${at}: unknown key "${key}"`);
      }
      const { name, email: address } = person;
      if (!nonEmpty(name)) {
        problems.push(`${at}: "name" must be a nonempty string`);
      } else if (names.has(name)) {
        problems.push(`${at}: the name "${name}" is listed twice`);
      } else {
        names.add(name);
      }
      if (typeof address !== "string" || !email.test(address)) {
        problems.push(`${at}: "email" must be an email address`);
      } else if (emails.has(address.toLowerCase())) {
        problems.push(`${at}: the email ${address} is listed twice`);
      } else {
        emails.add(address.toLowerCase());
      }
    });
  }
  if (problems.length > 0) {
    throw new Error(`${source}:\n${problems.map((problem) => `  ${problem}`).join("\n")}`);
  }
  return value as unknown as Settings;
};

/** Whether the deployment is served on its Worker's workers.dev URL, not a custom domain. */
export const onWorkersDev = (settings: Settings) => settings.domain.endsWith(".workers.dev");

/**
 * Each person's name by their email, lowercased: whom the Worker records a
 * signed-in email as.
 */
export const namesByEmail = (people: ReadonlyArray<Person>): Record<string, string> =>
  Object.fromEntries(people.map((person) => [person.email.toLowerCase(), person.name]));
