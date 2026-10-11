// Deployment inputs are public configuration. Secrets stay in Worker bindings.
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { URL } from "node:url";

export interface Person {
  readonly name: string;
  readonly email: string;
}

export interface Settings {
  /** Keep this name stable to preserve the Worker's Durable Objects. */
  readonly name: string;
  readonly domain: string;
  readonly githubClientId: string;
  readonly people: ReadonlyArray<Person>;
}

export const deploymentKeys = [
  "THINGS_WORKER_NAME",
  "THINGS_DOMAIN",
  "GITHUB_CLIENT_ID",
  "PEOPLE",
] as const;
type Environment = Readonly<Record<string, string | undefined>>;
const hostname = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const nonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "" && value === value.trim();

/** Validate without echoing input values, unknown keys or JSON parser errors. */
export const parseSettings = (env: Environment): Settings => {
  const problems: string[] = [];
  const name = env["THINGS_WORKER_NAME"];
  const domain = env["THINGS_DOMAIN"];
  const githubClientId = env["GITHUB_CLIENT_ID"];
  if (typeof name !== "string" || !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(name)) {
    problems.push(
      "THINGS_WORKER_NAME must be a lowercase Worker name (1–63 letters, digits, hyphens or underscores)",
    );
  }
  if (typeof domain !== "string" || !hostname.test(domain)) {
    problems.push("THINGS_DOMAIN must be a lowercase hostname, without a scheme or path");
  }
  if (domain?.endsWith(".workers.dev")) {
    const labels = domain.split(".");
    if (labels.length !== 4 || labels[0] !== name) {
      problems.push(
        "THINGS_DOMAIN on workers.dev must be the Worker's own URL, <name>.<subdomain>.workers.dev",
      );
    }
  }
  if (typeof githubClientId !== "string" || !/^[A-Za-z0-9]+$/.test(githubClientId)) {
    problems.push("GITHUB_CLIENT_ID must be the GitHub OAuth app's Client ID");
  }
  let people: unknown;
  try {
    people = JSON.parse(env["PEOPLE"] ?? "");
  } catch {
    problems.push("PEOPLE must be a JSON array of {name, email}");
  }
  if (!Array.isArray(people) || people.length === 0) {
    problems.push("PEOPLE must list at least one person as {name, email}");
  } else {
    const names = new Set<string>();
    const emails = new Set<string>();
    people.forEach((person: unknown, index) => {
      const at = `PEOPLE[${index}]`;
      if (!isObject(person)) {
        problems.push(`${at} must be {name, email}`);
        return;
      }
      if (Object.keys(person).some((key) => !["name", "email"].includes(key))) {
        problems.push(`${at} has unsupported fields; only name and email are allowed`);
      }
      const { name, email: address } = person;
      if (!nonEmpty(name)) problems.push(`${at}: name must be a nonempty string`);
      else if (names.has(name)) problems.push(`${at}: duplicate name`);
      else names.add(name);
      if (typeof address !== "string" || !email.test(address)) {
        problems.push(`${at}: email must be an email address`);
      } else if (emails.has(address.toLowerCase())) problems.push(`${at}: duplicate email`);
      else emails.add(address.toLowerCase());
    });
  }
  if (problems.length > 0) {
    throw new Error(
      `Cloudflare deployment configuration:\n${problems.map((problem) => `  ${problem}`).join("\n")}`,
    );
  }
  return {
    name: name!,
    domain: domain!,
    githubClientId: githubClientId!,
    people: people as Person[],
  };
};

/** Shell values win, even when blank. Complete shell configuration needs no file. */
export const loadSettings = (
  env: Environment = process.env,
  file: string | URL = new URL("../../../.env.cloudflare", import.meta.url),
): Settings => {
  let values: Environment = {};
  if (deploymentKeys.some((key) => env[key] === undefined)) {
    try {
      values = parseEnv(readFileSync(file, "utf8"));
    } catch (error) {
      if (!(isObject(error) && error["code"] === "ENOENT")) {
        throw new Error(
          "Couldn't read .env.cloudflare as an environment file; keep only public deployment settings there",
        );
      }
    }
    if (Object.keys(values).some((key) => !deploymentKeys.some((allowed) => allowed === key))) {
      throw new Error(
        ".env.cloudflare has unsupported fields; only THINGS_WORKER_NAME, THINGS_DOMAIN, GITHUB_CLIENT_ID and PEOPLE are allowed. Secrets belong in Cloudflare bindings",
      );
    }
  }
  return parseSettings(
    Object.fromEntries(deploymentKeys.map((key) => [key, env[key] ?? values[key]])),
  );
};

export const settingsEnv = (settings: Settings): Record<string, string> => ({
  THINGS_WORKER_NAME: settings.name,
  THINGS_DOMAIN: settings.domain,
  GITHUB_CLIENT_ID: settings.githubClientId,
  PEOPLE: JSON.stringify(settings.people),
});
export const onWorkersDev = (settings: Settings) => settings.domain.endsWith(".workers.dev");
export const namesByEmail = (people: ReadonlyArray<Person>): Record<string, string> =>
  Object.fromEntries(people.map((person) => [person.email.toLowerCase(), person.name]));
