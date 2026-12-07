// `rotta setup`: connects this machine's harnesses to a rotta server, once.
// It saves the server URL in the config file, signs in when the server needs
// it, records the command a harness starts the relay with, and runs each
// harness's adapter (harnesses/). Run from the compiled binary, it copies the
// binary to a fixed path and records that path, so upgrading or uninstalling
// the copy a package manager installed leaves the relay working. Run as a
// script, from a checkout, it records the runtime and the script. Running it
// again changes only what's out of date.
import { isLoopbackHost } from "@rotta/server";
import { Effect, type Layer } from "effect";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  configFile,
  editConfig,
  homeOf,
  readConfig,
  recordRelay,
  relayError,
  type RelayRecord,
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
  packageName,
  real,
  relayCommand,
  type RunCommand,
  runWith,
  type StepResult,
} from "./harnesses/adapter.ts";
import { adapters as knownAdapters } from "./harnesses/index.ts";
import { identify } from "./identify.ts";
import { layerServices } from "./platform.ts";
import type { SignedIn } from "./signIn.ts";
import { send } from "./upstream.ts";

/** Runs one of the Effects this module's Promise code calls, with the platform's services. */
const run = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof layerServices>>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(layerServices)));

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
  /** The running CLI, which the recorded relay command runs (`runningCli`). */
  readonly cli: RunningCli;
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
  /**
   * The recorded command and arguments; whether setup changed the record or
   * the binary at `command`; and the binary it copied there, when it did.
   */
  readonly relay?: RelayRecord & {
    readonly changed: boolean;
    readonly copied_from?: string;
  };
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
  const name = packageName(join(root, "packages", "cli"));
  const harness = join(root, "harness");
  if (name !== "rotta" || !existsSync(harness) || !statSync(harness).isDirectory()) {
    throw new SetupError(
      `${root} isn't a rotta checkout's root: it needs packages/cli (the rotta package) and harness/`,
    );
  }
  return { kind: "checkout", root };
};

/**
 * How the CLI runs: as a binary scripts/build-cli.ts compiled, at `path`, or
 * as a `script` that a `runtime` (Node, from a checkout) runs.
 */
export type RunningCli =
  | { readonly kind: "binary"; readonly path: string }
  | { readonly kind: "script"; readonly runtime: string; readonly script: string };

/**
 * The running CLI. A compiled binary holds its modules in Bun's embedded file
 * system, so a module's URL starts with `file:///$bunfs/`, and
 * `process.execPath` is the binary. Otherwise it's the entry script, with
 * symlinks resolved, and the runtime running it, through a link that
 * outlasts an upgrade when there is one (`lastingPath`).
 */
export const runningCli = (
  moduleUrl: string = import.meta.url,
  script: string | undefined = process.argv[1],
): RunningCli => {
  if (moduleUrl.startsWith("file:///$bunfs/")) return { kind: "binary", path: process.execPath };
  if (script === undefined) throw new SetupError("can't tell which script this CLI runs from");
  return { kind: "script", runtime: lastingPath(process.execPath), script: real(resolve(script)) };
};

/**
 * Where setup copies the compiled CLI: `$XDG_DATA_HOME/rotta/bin/rotta`, else
 * `~/.local/share/rotta/bin/rotta`. The install script puts it there too.
 */
export const installedBinary = (env: NodeJS.ProcessEnv = process.env): string => {
  const xdg = env["XDG_DATA_HOME"];
  const base = xdg && isAbsolute(xdg) ? xdg : join(homeOf(env), ".local", "share");
  return join(base, "rotta", "bin", "rotta");
};

/**
 * The relay command to record for `cli`: the binary at its fixed path
 * (`installedBinary`), or the runtime and the script.
 */
const relayRecord = (cli: RunningCli, env: NodeJS.ProcessEnv): RelayRecord =>
  cli.kind === "binary"
    ? { command: installedBinary(env) }
    : { command: cli.runtime, args: [cli.script] };

/** Whether the files at `a` and `b` hold the same bytes; false when either can't be read. */
const sameBytes = (a: string, b: string): boolean => {
  try {
    if (statSync(a).size !== statSync(b).size) return false;
  } catch {
    return false;
  }
  const left = openSync(a, "r");
  try {
    const right = openSync(b, "r");
    try {
      const chunk = 1 << 20;
      const one = Buffer.alloc(chunk);
      const two = Buffer.alloc(chunk);
      for (;;) {
        const read = readSync(left, one, 0, chunk, null);
        if (read !== readSync(right, two, 0, chunk, null)) return false;
        if (read === 0) return true;
        if (!one.subarray(0, read).equals(two.subarray(0, read))) return false;
      }
    } finally {
      closeSync(right);
    }
  } finally {
    closeSync(left);
  }
};

const isSymlink = (path: string): boolean => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};

/**
 * Copies the binary at `source` to `target` and returns what it did: copied
 * it, made an identical copy executable again, or nothing, when `target` is
 * that file or an executable copy of it. A link at `target` is replaced with
 * a copy, since the file it links to can go away with the package that
 * installed it. The copy goes to a temporary file beside `target`, which is
 * then renamed over it, so a relay running the old copy keeps its file.
 */
const installBinary = (
  source: string,
  target: string,
): "copied" | "made executable" | undefined => {
  if (!isSymlink(target)) {
    if (real(source) === real(target)) return undefined;
    if (sameBytes(source, target)) {
      if ((statSync(target).mode & 0o111) === 0o111) return undefined;
      chmodSync(target, 0o755);
      return "made executable";
    }
  }
  mkdirSync(dirname(target), { recursive: true });
  const partial = `${target}.${process.pid}.tmp`;
  try {
    copyFileSync(source, partial);
    chmodSync(partial, 0o755);
    renameSync(partial, target);
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  }
  return "copied";
};

/**
 * The runtime at `path` through a link that outlasts an upgrade, when one
 * exists, else `path`. mise keeps each Node version in its own directory,
 * with links to it by major and minor version (`installs/node/24 ->
 * 24.23.0`); Homebrew keeps `opt/<formula>` linked to the version in
 * `Cellar`. The shortest such link to the version's directory replaces that
 * directory, so a patch or minor upgrade, which moves the link, keeps the
 * recorded command working.
 */
export const lastingPath = (path: string): string => {
  const runtime = real(path);
  if (basename(dirname(runtime)) !== "bin") return path;
  // The version's directory, holding bin/node.
  const installed = dirname(dirname(runtime));
  const link = versionLink(installed) ?? homebrewLink(installed);
  if (link === undefined) return path;
  const lasting = join(link, relative(installed, runtime));
  return real(lasting) === runtime ? lasting : path;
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
  let authorization = await run(authorize(url, { env, fetchFn }));
  // A token that hasn't expired by its own clock may still have been revoked:
  // ask the server, and renew it once if the server refuses it. A server that
  // can't be reached leaves the stored sign-in as it is. Once the server has
  // refused it, a renewal that fails for any reason means signing in again.
  let refused = false;
  for (let attempt = 0; authorization.kind === "bearer"; attempt++) {
    const checked = await run(
      send({
        url,
        method: "server/discover",
        params: {},
        authorization: `Bearer ${authorization.token}`,
        timeoutMs: 10_000,
        fetchFn,
      }),
    );
    if (checked.kind !== "unauthorized") return { status: "signed_in", server };
    refused = true;
    if (attempt > 0) break;
    authorization = await run(authorize(url, { env, stale: authorization.token, fetchFn }));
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
    const signedIn = await signIn(server);
    await run(saveSignIn(url, signedIn, env));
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
 * installed one. Throws `SetupError` when it can't start, before changing
 * anything but a `relay` in the config file that isn't a record, which it
 * replaces anyway; otherwise reports each part, with `ok` false when one
 * failed. `remove` leaves the config file and the copied binary in place.
 */
export const runSetup = async (options: SetupOptions): Promise<SetupReport> => {
  const env = options.env ?? process.env;
  const log = options.log ?? ((line: string) => process.stderr.write(`rotta setup: ${line}\n`));
  const all = options.adapters ?? knownAdapters;
  const chosen = choose(all, options.harnesses ?? []);
  const named = (options.harnesses ?? []).length > 0;
  const source: IntegrationSource =
    options.from === undefined ? { kind: "published" } : checkoutSource(options.from);
  const file = await run(configFile(env));
  const { cli } = options;
  const record = relayRecord(cli, env);
  const context: AdapterContext = {
    env,
    source,
    relay: (harness) => relayCommand(record, harness, env),
    which: (program) => findOnPath(program, env),
    run: options.run ?? runWith(env),
    skillsDir: options.skillsDir,
  };

  let url: SetupReport["url"];
  let signIn: SignInReport | undefined;
  let relay: SetupReport["relay"];
  if (options.remove !== true) {
    // Removing needs only each harness's own registration, not the config file.
    const given = options.url === undefined ? undefined : mcpUrl(options.url);
    if (cli.kind === "script" && !existsSync(cli.script)) {
      throw new SetupError(`the CLI script ${cli.script} doesn't exist`);
    }
    const { config, error } = await run(readConfig(file));
    if (error) throw new SetupError(`${file} ${error}; fix or remove it first`);
    // Every harness's integration reads the one relay record, and those of
    // an earlier rotta read only the `{node, cli}` form it wrote. Replacing
    // that record while setting up only some harnesses would leave the
    // others running an integration that can't read it.
    if (
      named &&
      config.relay !== undefined &&
      (await run(relayError(config.relay))) !== undefined
    ) {
      throw new SetupError(
        `${file} holds the relay record of an earlier rotta, which the other harnesses' rotta integrations still read: run \`rotta setup\` without naming harnesses, to set them all up with this one`,
      );
    }
    const found = await findUrl(given, env, options.cwd);
    url = {
      ...found,
      changed: given !== undefined && (await run(editConfig("url", given, {}, env))).changed,
    };
    // The record changes last, so a setup that stops before it leaves the
    // one the harnesses read in place.
    const binary = cli.kind === "binary" ? cli.path : undefined;
    const installed = binary === undefined ? undefined : installBinary(binary, record.command);
    const recorded = await run(recordRelay(record, env));
    relay = {
      ...record,
      changed: installed !== undefined || recorded.changed,
      ...(installed === "copied" && binary !== undefined ? { copied_from: binary } : {}),
    };
    signIn = await ensureSignIn(
      url.value,
      env,
      log,
      options.signIn ??
        (async (origin) => run((await import("./signIn.ts")).signIn(origin, { refresh: true }))),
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

/** The URL given, else the one already configured, with a note when the config file doesn't hold it. */
const findUrl = async (
  given: string | undefined,
  env: NodeJS.ProcessEnv,
  cwd: string | undefined,
): Promise<{ readonly value: string; readonly note?: string }> => {
  if (given !== undefined) return { value: given };
  const { url } = await run(identify({ cwd, env, processes: Effect.succeed(undefined) }));
  if (url.value === undefined) {
    throw new SetupError(`${url.missing}: pass --url <the server's MCP URL>`);
  }
  return {
    value: url.value,
    ...(url.source === "ROTTA_MCP_URL"
      ? {
          note: "the URL is ROTTA_MCP_URL's, which the config file doesn't hold; a harness that doesn't pass your shell's environment on, such as Codex, won't see it. Pass it with --url to save it.",
        }
      : {}),
  };
};
