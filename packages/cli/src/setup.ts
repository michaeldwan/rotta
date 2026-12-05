// `rotta setup`: connects this machine's harnesses to a rotta server, once.
// It saves the server URL in the config file, signs in when the server needs
// it, records the absolute Node and CLI paths a harness starts the relay with
// (through a version manager's or Homebrew's link where there is one),
// and runs each harness's adapter (harnesses/). Running it again changes only
// what's out of date.
import { isLoopbackHost } from "@rotta/server";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  configFile,
  editConfig,
  readConfig,
  real,
  recordRelay,
  type RelayPaths,
  urlError,
  withMcpPath,
} from "./config.ts";
import { authorize, loginFix, originOf, saveSignIn } from "./credentials.ts";
import {
  type AdapterContext,
  type Detection,
  findOnPath,
  type HarnessAdapter,
  type IntegrationSource,
  relayCommand,
  type RunCommand,
  runWith,
  type StepResult,
} from "./harnesses/adapter.ts";
import { adapters as knownAdapters } from "./harnesses/index.ts";
import { identify } from "./identify.ts";
import type { SignedIn } from "./signIn.ts";
import { send } from "./upstream.ts";

/** A setup that can't start: an unknown harness, a bad URL or checkout, an unreadable config file. */
export class SetupError extends Error {
  readonly _tag = "SetupError";
}

export interface SetupOptions {
  /** The harnesses to set up, by name. Default: every installed one. */
  readonly harnesses?: ReadonlyArray<string>;
  /** The server's URL, saved as the config file's `url`. Default: the URL already configured. */
  readonly url?: string | undefined;
  /** A rotta checkout to install the integrations from, instead of the published ones. */
  readonly from?: string | undefined;
  /** Where the generic adapter installs skills. */
  readonly skillsDir?: string | undefined;
  /** Take the harnesses' registrations out instead of setting them up. */
  readonly remove?: boolean | undefined;
  /** The Node and CLI a harness starts the relay with. */
  readonly paths: RelayPaths;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly cwd?: string | undefined;
  /** Default: every adapter rotta has. */
  readonly adapters?: ReadonlyArray<HarnessAdapter> | undefined;
  /** Runs the harnesses' programs. Default: with `env`. */
  readonly run?: RunCommand | undefined;
  /** Signs in in the browser. Default: signIn.ts. */
  readonly signIn?: ((origin: string) => Promise<SignedIn>) | undefined;
  /** For checking a stored sign-in with the server and renewing it. Default: fetch. */
  readonly fetchFn?: typeof fetch | undefined;
  /** Progress, a line at a time. Default: stderr. */
  readonly log?: ((line: string) => void) | undefined;
}

/**
 * The sign-in setup found or made: `not_needed` for a loopback server,
 * `signed_in` when a stored sign-in works, `new` when setup signed in, and
 * `failed` with the reason and fix.
 */
export type SignInReport =
  | { readonly status: "not_needed" | "signed_in" | "new"; readonly server: string }
  | {
      readonly status: "failed";
      readonly server: string;
      readonly reason: string;
      readonly fix: string;
    };

export interface HarnessReport {
  readonly name: string;
  readonly title: string;
  readonly detected: Detection;
  /** What each step did, by step: register and skills, or remove. Absent when the harness isn't installed. */
  readonly steps?: Readonly<Record<string, StepResult>>;
}

export interface SetupReport {
  readonly config: string;
  /** The server URL and whether setup changed the config file's. Absent for a removal. */
  readonly url?: { readonly value: string; readonly changed: boolean; readonly note?: string };
  readonly sign_in?: SignInReport;
  /** The recorded Node and CLI paths, and whether the record changed. */
  readonly relay?: RelayPaths & { readonly changed: boolean; readonly warning?: string };
  readonly source: IntegrationSource;
  readonly harnesses: ReadonlyArray<HarnessReport>;
  /** A note when no harness was named or found. */
  readonly note?: string;
  /** Whether the sign-in and every step worked, and every harness named was installed. */
  readonly ok: boolean;
}

/**
 * The server's MCP URL as setup saves it: the URL given, with `/mcp` as its
 * path when it names only the server, such as `https://rotta.example.com`.
 */
export const mcpUrl = (url: string): string => {
  const problem = urlError(url);
  if (problem) throw new SetupError(problem);
  return withMcpPath(url);
};

/** A rotta checkout's root, checked: the root of a repository with the CLI package and `harness/`. */
export const checkoutSource = (dir: string): IntegrationSource => {
  const root = real(resolve(dir));
  let name: unknown;
  try {
    name = JSON.parse(readFileSync(join(root, "packages", "cli", "package.json"), "utf8")).name;
  } catch {
    name = undefined;
  }
  const harness = join(root, "harness");
  if (name !== "rotta" || !existsSync(harness) || !statSync(harness).isDirectory()) {
    throw new SetupError(
      `${root} isn't a rotta checkout's root: it needs packages/cli (the rotta package) and harness/`,
    );
  }
  return { kind: "checkout", root };
};

/**
 * The Node and CLI paths to record for the running CLI: this Node, and the
 * entry script with symlinks resolved, so a global install's `bin` link
 * isn't recorded in place of the package's script. Both go through a link
 * that outlasts an upgrade when there is one (`lastingPaths`).
 */
export const runningPaths = (script: string | undefined = process.argv[1]): RelayPaths => {
  if (script === undefined) throw new SetupError("can't tell which script this CLI runs from");
  return lastingPaths({ node: process.execPath, cli: real(resolve(script)) });
};

/**
 * The same Node and CLI through a link that outlasts an upgrade, when one
 * exists, else `paths` as given. mise keeps each Node version in its own
 * directory, with links to it by major and minor version
 * (`installs/node/24 -> 24.23.0`); Homebrew keeps `opt/<formula>` linked to
 * the version in `Cellar`. The shortest such link to the running Node's
 * version directory replaces that directory in both paths, so a patch or
 * minor upgrade, which moves the link, keeps the recorded paths working.
 */
export const lastingPaths = (paths: RelayPaths): RelayPaths => {
  const node = real(paths.node);
  if (basename(dirname(node)) !== "bin") return paths;
  // The version's directory, holding bin/node and lib/node_modules.
  const installed = dirname(dirname(node));
  const link = versionLink(installed) ?? homebrewLink(installed);
  if (link === undefined) return paths;
  const through = (path: string): string => {
    const target = real(path);
    return target.startsWith(`${installed}${sep}`) ? join(link, relative(installed, target)) : path;
  };
  const lasting = { node: through(node), cli: through(paths.cli) };
  return real(lasting.node) === node && real(lasting.cli) === real(paths.cli) ? lasting : paths;
};

/** The shortest link beside `installed` named by a prefix of its version, such as `24` for `24.23.0`. */
const versionLink = (installed: string): string | undefined => {
  const parent = dirname(installed);
  const version = basename(installed);
  let names: ReadonlyArray<string>;
  try {
    names = readdirSync(parent);
  } catch {
    return undefined;
  }
  const [shortest] = names
    .filter((name) => version.startsWith(`${name}.`) && real(join(parent, name)) === installed)
    .toSorted((a, b) => a.length - b.length);
  return shortest === undefined ? undefined : join(parent, shortest);
};

/** Homebrew's `<prefix>/opt/<formula>` for `<prefix>/Cellar/<formula>/<version>`. */
const homebrewLink = (installed: string): string | undefined => {
  const formula = dirname(installed);
  const cellar = dirname(formula);
  if (basename(cellar) !== "Cellar") return undefined;
  const link = join(dirname(cellar), "opt", basename(formula));
  return real(link) === installed ? link : undefined;
};

/** Why the recorded CLI may not last, or undefined. */
const transientCli = (cli: string): string | undefined =>
  cli.split(sep).some((segment) => segment === "_npx" || segment === "dlx")
    ? `${cli} is in a package runner's cache, which can be cleared; install the CLI (npm install -g rotta) and run \`rotta setup\` again`
    : undefined;

/** Picks the adapters to run: the named ones, else every installed one setup may choose. */
const choose = (
  all: ReadonlyArray<HarnessAdapter>,
  named: ReadonlyArray<string>,
): ReadonlyArray<HarnessAdapter> => {
  if (named.length === 0) return all.filter((adapter) => adapter.onlyWhenNamed !== true);
  const unknown = named.filter((name) => !all.some((adapter) => adapter.name === name));
  if (unknown.length > 0) {
    throw new SetupError(
      `no harness named ${unknown.map((name) => JSON.stringify(name)).join(", ")}: rotta sets up ${all.map((adapter) => adapter.name).join(", ")}`,
    );
  }
  return all.filter((adapter) => named.includes(adapter.name));
};

/** Signs in to the server at `url` unless a stored sign-in works or it needs none. */
const ensureSignIn = async (
  url: string,
  env: NodeJS.ProcessEnv,
  log: (line: string) => void,
  signIn: (origin: string) => Promise<SignedIn>,
  fetchFn?: typeof fetch,
): Promise<SignInReport> => {
  const server = originOf(url);
  if (isLoopbackHost(new URL(url).host)) return { status: "not_needed", server };
  let authorization = await authorize(url, { env, fetchFn });
  // A token that hasn't expired by its own clock may still have been revoked:
  // ask the server, and renew it once if the server refuses it. A server that
  // can't be reached leaves the stored sign-in as it is. Once the server has
  // refused it, a renewal that fails for any reason means signing in again.
  let refused = false;
  for (let attempt = 0; authorization.kind === "bearer"; attempt++) {
    const checked = await send({
      url,
      method: "server/discover",
      params: {},
      authorization: authorization.header,
      timeoutMs: 10_000,
      fetchFn,
    });
    if (checked.kind !== "unauthorized") return { status: "signed_in", server };
    refused = true;
    if (attempt > 0) break;
    authorization = await authorize(url, { env, stale: authorization.token, fetchFn });
  }
  if (authorization.kind === "none") return { status: "signed_in", server };
  if (authorization.kind === "unavailable" && !refused) {
    return {
      status: "failed",
      server,
      reason: authorization.reason,
      fix: `check the network, then run \`rotta setup\` again or ${loginFix(url)}`,
    };
  }
  log(`signing in to ${server} in the browser`);
  try {
    await saveSignIn(url, await signIn(server), env);
    return { status: "new", server };
  } catch (error) {
    return {
      status: "failed",
      server,
      reason: `sign-in failed: ${(error as Error).message}`,
      fix: `${loginFix(url)} to try again`,
    };
  }
};

/** Runs one adapter step, turning a thrown error into a failed step. */
const attempt = async (
  step: (context: AdapterContext) => Promise<StepResult>,
  context: AdapterContext,
): Promise<StepResult> => {
  try {
    return await step(context);
  } catch (error) {
    return { status: "failed", detail: (error as Error).message };
  }
};

/**
 * Sets up (or, with `remove`, takes out) the named harnesses, or every
 * installed one. Throws `SetupError` before changing anything when it can't
 * start; otherwise reports each part, with `ok` false when one failed.
 */
export const runSetup = async (options: SetupOptions): Promise<SetupReport> => {
  const env = options.env ?? process.env;
  const log = options.log ?? ((line: string) => process.stderr.write(`rotta setup: ${line}\n`));
  const all = options.adapters ?? knownAdapters;
  const chosen = choose(all, options.harnesses ?? []);
  const source: IntegrationSource =
    options.from === undefined ? { kind: "published" } : checkoutSource(options.from);
  const file = configFile(env);
  const { paths } = options;
  const context: AdapterContext = {
    env,
    source,
    paths,
    relay: (harness) => relayCommand(paths, harness, env),
    which: (program) => findOnPath(program, env),
    run: options.run ?? runWith(env),
    skillsDir: options.skillsDir,
  };

  let url: SetupReport["url"];
  let signIn: SignInReport | undefined;
  let relay: SetupReport["relay"];
  if (options.remove !== true) {
    // Removing needs only each harness's own registration, not the config file.
    const { error } = readConfig(file);
    if (error) throw new SetupError(`${file} ${error}; fix or remove it first`);
    if (!existsSync(paths.cli)) throw new SetupError(`the CLI script ${paths.cli} doesn't exist`);
    url = saveUrl(options.url, env, options.cwd);
    const recorded = recordRelay(paths, env);
    const warning = transientCli(paths.cli);
    relay = { ...paths, changed: recorded.changed, ...(warning ? { warning } : {}) };
    signIn = await ensureSignIn(
      url.value,
      env,
      log,
      options.signIn ??
        (async (origin) => (await import("./signIn.ts")).signIn(origin, { refresh: true })),
      options.fetchFn,
    );
  }

  const harnesses: Array<HarnessReport> = [];
  for (const adapter of chosen) {
    const report = { name: adapter.name, title: adapter.title };
    let detected: Detection;
    try {
      detected = adapter.detect(context);
    } catch (error) {
      detected = { installed: false, reason: (error as Error).message };
    }
    if (!detected.installed) {
      harnesses.push({ ...report, detected });
      continue;
    }
    log(`${options.remove === true ? "removing" : "setting up"} ${adapter.name}`);
    const steps: Record<string, StepResult> =
      options.remove === true
        ? { remove: await attempt(adapter.remove, context) }
        : {
            register: await attempt(adapter.register, context),
            skills: await attempt(adapter.installSkills, context),
          };
    harnesses.push({ ...report, detected, steps });
  }

  const ran = harnesses.filter((harness) => harness.steps !== undefined);
  const named = (options.harnesses ?? []).length > 0;
  const failed =
    signIn?.status === "failed" ||
    // A harness named but not installed wasn't set up as asked.
    (named && ran.length < harnesses.length) ||
    ran.some((harness) => Object.values(harness.steps!).some((step) => step.status === "failed"));
  const detectable = all
    .filter((adapter) => adapter.onlyWhenNamed !== true)
    .map((adapter) => adapter.title);
  const note =
    ran.length > 0
      ? undefined
      : named
        ? "none of the named harnesses is installed"
        : `no harness found: ${detectable.length > 0 ? `install ${detectable.join(", ")}, or ` : ""}run \`rotta setup generic\` for any other agent`;
  return {
    config: file,
    ...(url ? { url } : {}),
    ...(signIn ? { sign_in: signIn } : {}),
    ...(relay ? { relay } : {}),
    source,
    harnesses,
    ...(note ? { note } : {}),
    ok: !failed,
  };
};

/** Saves the given URL as the config file's, or finds the one already configured. */
const saveUrl = (
  given: string | undefined,
  env: NodeJS.ProcessEnv,
  cwd: string | undefined,
): { readonly value: string; readonly changed: boolean; readonly note?: string } => {
  if (given !== undefined) {
    const value = mcpUrl(given);
    const { changed } = editConfig("url", value, {}, env);
    return { value, changed };
  }
  const { url } = identify({ cwd, env, processes: () => undefined });
  if (url.value === undefined) {
    throw new SetupError(`${url.missing}: pass --url <the server's MCP URL>`);
  }
  return {
    value: url.value,
    changed: false,
    ...(url.source === "ROTTA_MCP_URL"
      ? {
          note: "the URL is ROTTA_MCP_URL's, which the config file doesn't hold; a harness that doesn't pass your shell's environment on, such as Codex, won't see it. Pass it with --url to save it.",
        }
      : {}),
  };
};
