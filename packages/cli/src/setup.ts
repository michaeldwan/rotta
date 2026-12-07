// `rotta setup`: connects this machine's harnesses to a rotta server, once.
// It saves the server URL in the config file, signs in when the server needs
// it, runs each harness's adapter (harnesses/), and records the command a
// harness starts the relay with. Run from the compiled binary, it copies the
// binary to a fixed path and records that path, so upgrading or uninstalling
// the copy a package manager installed leaves the relay working. Run as a
// script, from a checkout, it records the runtime and the script. It records
// the command only once every integration it set up is on this CLI's
// version (integrationVersion.ts), since an integration of another release
// may not read this one's record. Running it again changes only what's out
// of date.
import { isLoopbackHost } from "@rotta/server";
import { Data, Effect, FileSystem, Path } from "effect";
import type { PlatformError } from "effect/PlatformError";
import {
  type ConfigError,
  configFile,
  editConfig,
  homeOf,
  readConfig,
  real,
  recordRelay,
  relayError,
  type RelayRecord,
  shellPath,
  urlError,
  withMcpPath,
} from "./config.ts";
import { type Authorization, authorize, loginFix, originOf, saveSignIn } from "./credentials.ts";
import { exists } from "./exists.ts";
import {
  type AdapterContext,
  type AdapterServices,
  type Detection,
  findOnPath,
  type HarnessAdapter,
  type IntegrationSource,
  packageName,
  relayCommand,
  type RunCommand,
  runWith,
  type Step,
  type StepResult,
} from "./harnesses/adapter.ts";
import { adapters as knownAdapters } from "./harnesses/index.ts";
import { identify } from "./identify.ts";
import { checkVersion, expectedVersion } from "./integrationVersion.ts";
import type { SignedIn } from "./signIn.ts";
import { send } from "./upstream.ts";

/** A setup that can't start: an unknown harness, a bad URL or checkout, an unreadable config file. */
export class SetupError extends Data.TaggedError("SetupError")<{ readonly message: string }> {}

/** What setup does its file, path and process work with: the services adapters use. */
export type SetupServices = AdapterServices;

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
  /**
   * This CLI's release version, which the integrations setup installs should
   * be on. Default (`expectedVersion`): the version a packed CLI was built
   * as; none from source.
   */
  readonly release?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly cwd?: string | undefined;
  /** Default: every adapter rotta has. */
  readonly adapters?: ReadonlyArray<HarnessAdapter> | undefined;
  /** Runs the harnesses' programs. Default: with `env`. */
  readonly run?: RunCommand | undefined;
  /** Signs in in the browser. Default: signIn.ts. */
  readonly signIn?:
    | ((origin: string) => Effect.Effect<SignedIn, { readonly message: string }, SetupServices>)
    | undefined;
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
  /**
   * What each step did, by step: register, skills and, for a harness with an
   * integration of its own, version; or remove. Absent when the harness
   * isn't installed.
   */
  readonly steps?: Readonly<Record<string, StepResult>>;
  /**
   * The integration's installed version, when it could be read, and the
   * CLI's release it was compared with, when it was. Its `version` step says
   * whether they match.
   */
  readonly version?: { readonly installed?: string; readonly expected?: string };
}

export interface SetupReport {
  readonly config: string;
  /** The server URL and whether setup changed the config file's. Absent for a removal. */
  readonly url?: { readonly value: string; readonly changed: boolean; readonly note?: string };
  readonly sign_in?: SignInReport;
  /**
   * The command and arguments setup records; whether setup changed the
   * record or the binary at `command`; and the binary it copied there, when
   * it did. With `not_recorded`, setup left the record it found in place
   * instead, for the reason given, and `changed` is about the binary alone.
   */
  readonly relay?: RelayRecord & {
    readonly changed: boolean;
    readonly copied_from?: string;
    readonly not_recorded?: string;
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
export const mcpUrl = (url: string): Effect.Effect<string, SetupError> => {
  const problem = urlError(url);
  return problem
    ? Effect.fail(new SetupError({ message: problem }))
    : Effect.succeed(withMcpPath(url));
};

/** A rotta checkout's root, checked: the root of a repository with the CLI package and `harness/`. */
export const checkoutSource = (
  dir: string,
): Effect.Effect<IntegrationSource, SetupError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* real(path.resolve(dir));
    const name = yield* packageName(path.join(root, "packages", "cli"));
    const harness = yield* fs
      .stat(path.join(root, "harness"))
      .pipe(Effect.orElseSucceed(() => undefined));
    if (name !== "rotta" || harness?.type !== "Directory") {
      return yield* new SetupError({
        message: `${root} isn't a rotta checkout's root: it needs packages/cli (the rotta package) and harness/`,
      });
    }
    return { kind: "checkout", root } as const;
  });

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
): Effect.Effect<RunningCli, SetupError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    if (moduleUrl.startsWith("file:///$bunfs/")) {
      return { kind: "binary", path: process.execPath } as const;
    }
    if (script === undefined) {
      return yield* new SetupError({ message: "can't tell which script this CLI runs from" });
    }
    const path = yield* Path.Path;
    return {
      kind: "script",
      runtime: yield* lastingPath(process.execPath),
      script: yield* real(path.resolve(script)),
    } as const;
  });

/**
 * Where setup copies the compiled CLI: `$XDG_DATA_HOME/rotta/bin/rotta`, else
 * `~/.local/share/rotta/bin/rotta`. The install script puts it there too.
 */
export const installedBinary = (
  env: NodeJS.ProcessEnv = process.env,
): Effect.Effect<string, never, Path.Path> =>
  Effect.map(Path.Path, (path) => {
    const xdg = env["XDG_DATA_HOME"];
    const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(homeOf(env), ".local", "share");
    return path.join(base, "rotta", "bin", "rotta");
  });

/**
 * The relay command to record for `cli`: the binary at its fixed path
 * (`installedBinary`), or the runtime and the script.
 */
export const relayRecord = (
  cli: RunningCli,
  env: NodeJS.ProcessEnv,
): Effect.Effect<RelayRecord, never, Path.Path> =>
  cli.kind === "binary"
    ? Effect.map(installedBinary(env), (command) => ({ command }))
    : Effect.succeed({ command: cli.runtime, args: [cli.script] });

/** Whether the first `length` bytes of `a` and `b` are the same. */
const sameChunk = (a: Uint8Array, b: Uint8Array, length: number): boolean => {
  for (let index = 0; index < length; index++) if (a[index] !== b[index]) return false;
  return true;
};

/**
 * Whether the files at `a` and `b` hold the same bytes; false when either
 * can't be found. Fails when one can be found but not read.
 */
const sameBytes = (
  a: string,
  b: string,
): Effect.Effect<boolean, PlatformError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const sizes = yield* Effect.all([fs.stat(a), fs.stat(b)]).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (sizes === undefined || sizes[0].size !== sizes[1].size) return false;
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const left = yield* fs.open(a, { flag: "r" });
        const right = yield* fs.open(b, { flag: "r" });
        const chunk = 1 << 20;
        const one = new Uint8Array(chunk);
        const two = new Uint8Array(chunk);
        for (;;) {
          const read = yield* left.read(one);
          if (read !== (yield* right.read(two))) return false;
          if (read === 0) return true;
          if (!sameChunk(one, two, read)) return false;
        }
      }),
    );
  });

const isSymlink = (path: string): Effect.Effect<boolean, never, FileSystem.FileSystem> =>
  FileSystem.FileSystem.use((fs) =>
    fs.lstat(path).pipe(
      Effect.map((info) => info.type === "SymbolicLink"),
      Effect.orElseSucceed(() => false),
    ),
  );

/**
 * Copies the binary at `source` to `target` and returns what it did: copied
 * it, made an identical copy executable again, or nothing, when `target` is
 * that file or an executable copy of it. A link at `target` is replaced with
 * a copy, since the file it links to can go away with the package that
 * installed it. The copy goes to a temporary file beside `target`, which is
 * then renamed over it, so a relay running the old copy keeps its file.
 */
export const installBinary = (
  source: string,
  target: string,
): Effect.Effect<
  "copied" | "made executable" | undefined,
  PlatformError,
  FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (!(yield* isSymlink(target))) {
      if ((yield* real(source)) === (yield* real(target))) return undefined;
      if (yield* sameBytes(source, target)) {
        if (((yield* fs.stat(target)).mode & 0o111) === 0o111) return undefined;
        yield* fs.chmod(target, 0o755);
        return "made executable" as const;
      }
    }
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    const partial = `${target}.${process.pid}.tmp`;
    yield* Effect.gen(function* () {
      yield* fs.copyFile(source, partial);
      yield* fs.chmod(partial, 0o755);
      yield* fs.rename(partial, target);
    }).pipe(Effect.onError(() => Effect.ignore(fs.remove(partial, { force: true }))));
    return "copied" as const;
  });

/**
 * The runtime at `path` through a link that outlasts an upgrade, when one
 * exists, else `path`. mise keeps each Node version in its own directory,
 * with links to it by major and minor version (`installs/node/24 ->
 * 24.23.0`); Homebrew keeps `opt/<formula>` linked to the version in
 * `Cellar`. The shortest such link to the version's directory replaces that
 * directory, so a patch or minor upgrade, which moves the link, keeps the
 * recorded command working.
 */
export const lastingPath = (
  file: string,
): Effect.Effect<string, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const runtime = yield* real(file);
    if (path.basename(path.dirname(runtime)) !== "bin") return file;
    // The version's directory, holding bin/node.
    const installed = path.dirname(path.dirname(runtime));
    const link = (yield* versionLink(installed)) ?? (yield* homebrewLink(installed));
    if (link === undefined) return file;
    const lasting = path.join(link, path.relative(installed, runtime));
    return (yield* real(lasting)) === runtime ? lasting : file;
  });

/** The shortest link beside `installed` named by a prefix of its version, such as `24` for `24.23.0`. */
const versionLink = (
  installed: string,
): Effect.Effect<string | undefined, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = path.dirname(installed);
    const version = path.basename(installed);
    const names = yield* fs.readDirectory(parent).pipe(Effect.orElseSucceed(() => undefined));
    if (names === undefined) return undefined;
    const links = yield* Effect.filter(
      names.filter((name) => version.startsWith(`${name}.`)),
      (name) => Effect.map(real(path.join(parent, name)), (target) => target === installed),
    );
    const [shortest] = links.toSorted((a, b) => a.length - b.length);
    return shortest === undefined ? undefined : path.join(parent, shortest);
  });

/** Homebrew's `<prefix>/opt/<formula>` for `<prefix>/Cellar/<formula>/<version>`. */
const homebrewLink = (
  installed: string,
): Effect.Effect<string | undefined, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const formula = path.dirname(installed);
    const cellar = path.dirname(formula);
    if (path.basename(cellar) !== "Cellar") return undefined;
    const link = path.join(path.dirname(cellar), "opt", path.basename(formula));
    return (yield* real(link)) === installed ? link : undefined;
  });

/** Picks the adapters to run: the named ones, else every installed one setup may choose. */
const choose = (
  all: ReadonlyArray<HarnessAdapter>,
  named: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<HarnessAdapter>, SetupError> => {
  if (named.length === 0) {
    return Effect.succeed(all.filter((adapter) => adapter.onlyWhenNamed !== true));
  }
  const unknown = named.filter((name) => !all.some((adapter) => adapter.name === name));
  if (unknown.length > 0) {
    return Effect.fail(
      new SetupError({
        message: `no harness named ${unknown.map((name) => JSON.stringify(name)).join(", ")}: rotta sets up ${all.map((adapter) => adapter.name).join(", ")}`,
      }),
    );
  }
  return Effect.succeed(all.filter((adapter) => named.includes(adapter.name)));
};

/** Signs in to the server at `url` unless a stored sign-in works or it needs none. */
const ensureSignIn = (
  url: string,
  env: NodeJS.ProcessEnv,
  log: (line: string) => void,
  signIn: NonNullable<SetupOptions["signIn"]>,
  fetchFn?: typeof fetch,
): Effect.Effect<SignInReport, never, SetupServices> =>
  Effect.gen(function* () {
    const server = originOf(url);
    if (isLoopbackHost(new URL(url).host)) return { status: "not_needed", server } as const;
    let authorization: Authorization = yield* authorize(url, { env, fetchFn });
    // A token that hasn't expired by its own clock may still have been revoked:
    // ask the server, and renew it once if the server refuses it. A server that
    // can't be reached leaves the stored sign-in as it is. Once the server has
    // refused it, a renewal that fails for any reason means signing in again.
    let refused = false;
    for (let attempt = 0; authorization.kind === "bearer"; attempt++) {
      const checked = yield* send({
        url,
        method: "server/discover",
        params: {},
        authorization: `Bearer ${authorization.token}`,
        timeoutMs: 10_000,
        fetchFn,
      });
      if (checked.kind !== "unauthorized") return { status: "signed_in", server } as const;
      refused = true;
      if (attempt > 0) break;
      authorization = yield* authorize(url, { env, stale: authorization.token, fetchFn });
    }
    if (authorization.kind === "none") return { status: "signed_in", server } as const;
    if (authorization.kind === "unavailable" && !refused) {
      return {
        status: "failed",
        server,
        reason: authorization.reason,
        fix: `check the network, then run \`rotta setup\` again or ${loginFix(url)}`,
      } as const;
    }
    yield* Effect.sync(() => log(`signing in to ${server} in the browser`));
    return yield* signIn(server).pipe(
      Effect.flatMap((signedIn) => saveSignIn(url, signedIn, env)),
      Effect.as<SignInReport>({ status: "new", server }),
      Effect.catch((error) =>
        Effect.succeed<SignInReport>({
          status: "failed",
          server,
          reason: `sign-in failed: ${error.message}`,
          fix: `${loginFix(url)} to try again`,
        }),
      ),
    );
  });

/** Runs one adapter step, turning a failure into a failed step. */
const attempt = (
  step: Step,
  context: AdapterContext,
): Effect.Effect<StepResult, never, SetupServices> =>
  step(context).pipe(
    Effect.catch((error) =>
      Effect.succeed<StepResult>({ status: "failed", detail: error.message }),
    ),
  );

/**
 * Sets up (or, with `remove`, takes out) the named harnesses, or every
 * installed one. Fails with `SetupError` when it can't start, before changing
 * anything but a `relay` in the config file that isn't a record, which it
 * replaces anyway; otherwise reports each part, with `ok` false when one
 * failed. It records the relay command after setting up the harnesses, and
 * keeps the record it found while an integration's version step failed.
 * `remove` leaves the config file and the copied binary in place.
 */
export const runSetup = (
  options: SetupOptions,
): Effect.Effect<SetupReport, SetupError | ConfigError | PlatformError, SetupServices> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const env = options.env ?? process.env;
    const log = options.log ?? ((line: string) => process.stderr.write(`rotta setup: ${line}\n`));
    const all = options.adapters ?? knownAdapters;
    const chosen = yield* choose(all, options.harnesses ?? []);
    const named = (options.harnesses ?? []).length > 0;
    const source: IntegrationSource =
      options.from === undefined ? { kind: "published" } : yield* checkoutSource(options.from);
    const file = yield* configFile(env);
    const { cli } = options;
    const record = yield* relayRecord(cli, env);
    const context: AdapterContext = {
      env,
      source,
      relay: (harness) => relayCommand(record, harness, env, path),
      which: (program) => findOnPath(program, env),
      run: options.run ?? runWith(env),
      skillsDir: options.skillsDir,
    };

    let url: SetupReport["url"];
    let signIn: SignInReport | undefined;
    let relay: SetupReport["relay"];
    /** Whether the config file held a relay record before this setup. */
    let hadRecord = false;
    /** What the binary's copy did, when setup runs from one. */
    let installed: "copied" | "made executable" | undefined;
    if (options.remove !== true) {
      // Removing needs only each harness's own registration, not the config file.
      const given = options.url === undefined ? undefined : yield* mcpUrl(options.url);
      if (cli.kind === "script" && !(yield* exists(cli.script))) {
        return yield* new SetupError({ message: `the CLI script ${cli.script} doesn't exist` });
      }
      const { config, error } = yield* readConfig(file);
      if (error)
        return yield* new SetupError({ message: `${file} ${error}; fix or remove it first` });
      // Every harness's integration reads the one relay record, and those of
      // an earlier rotta read only the `{node, cli}` form it wrote. Replacing
      // that record while setting up only some harnesses would leave the
      // others running an integration that can't read it.
      if (named && config.relay !== undefined && (yield* relayError(config.relay)) !== undefined) {
        return yield* new SetupError({
          message: `${file} holds the relay record of an earlier rotta, which the other harnesses' rotta integrations still read: run \`rotta setup\` without naming harnesses, to set them all up with this one`,
        });
      }
      hadRecord = config.relay !== undefined;
      const found = yield* findUrl(given, env, options.cwd);
      url = {
        ...found,
        changed: given !== undefined && (yield* editConfig("url", given, {}, env)).changed,
      };
      // The binary goes into place before the harnesses are set up, since
      // Codex registers its path. The record changes last, after the
      // integrations' versions are checked, so a setup that stops before it
      // leaves the one the harnesses read in place.
      if (cli.kind === "binary") installed = yield* installBinary(cli.path, record.command);
      signIn = yield* ensureSignIn(
        url.value,
        env,
        log,
        options.signIn ??
          ((origin) =>
            Effect.flatMap(
              Effect.promise(() => import("./signIn.ts")),
              (module) => module.signIn(origin, { refresh: true }),
            )),
        options.fetchFn,
      );
    }

    const expected = expectedVersion(source, options.release);
    const harnesses: Array<HarnessReport> = [];
    for (const adapter of chosen) {
      const report = { name: adapter.name, title: adapter.title };
      const detected: Detection = yield* adapter.detect(context);
      if (!detected.installed) {
        harnesses.push({ ...report, detected });
        continue;
      }
      yield* Effect.sync(() =>
        log(`${options.remove === true ? "removing" : "setting up"} ${adapter.name}`),
      );
      if (options.remove === true) {
        harnesses.push({
          ...report,
          detected,
          steps: { remove: yield* attempt(adapter.remove, context) },
        });
        continue;
      }
      const steps: Record<string, StepResult> = {
        register: yield* attempt(adapter.register, context),
        skills: yield* attempt(adapter.installSkills, context),
      };
      const checked = yield* checkVersion(adapter, context, expected);
      if (checked === undefined) {
        harnesses.push({ ...report, detected, steps });
        continue;
      }
      const { step, ...version } = checked;
      harnesses.push({ ...report, detected, steps: { ...steps, version: step }, version });
    }

    if (options.remove !== true) {
      // An integration on another version may not read this CLI's record, so
      // the one it reads stays until they match. With no record yet, there's
      // none to keep.
      const behind = harnesses
        .filter((harness) => harness.steps?.["version"]?.status === "failed")
        .map((harness) => harness.title);
      const binary = cli.kind === "binary" ? cli.path : undefined;
      const copied = installed === "copied" && binary !== undefined ? { copied_from: binary } : {};
      if (hadRecord && behind.length > 0) {
        relay = {
          ...record,
          changed: installed !== undefined,
          ...copied,
          not_recorded: `the rotta integration for ${behind.join(", ")} isn't on this CLI's version (see its version step), so setup kept the relay record it found, which the integrations read; fix each version step, then run \`rotta setup\` again`,
        };
      } else {
        const recorded = yield* recordRelay(record, env);
        relay = { ...record, changed: installed !== undefined || recorded.changed, ...copied };
      }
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
  });

/**
 * The URL given, else the one already configured, with a note when it's
 * ROTTA_MCP_URL's and the config file doesn't give the same one.
 */
const findUrl = (
  given: string | undefined,
  env: NodeJS.ProcessEnv,
  cwd: string | undefined,
): Effect.Effect<{ readonly value: string; readonly note?: string }, SetupError, SetupServices> =>
  Effect.gen(function* () {
    if (given !== undefined) return { value: given };
    const resolve = (env: NodeJS.ProcessEnv) =>
      Effect.map(
        identify({ cwd, env, processes: Effect.succeed(undefined) }),
        (identity) => identity.url,
      );
    const url = yield* resolve(env);
    if (url.value === undefined) {
      return yield* new SetupError({
        message: `${url.missing}: pass --url <the server's MCP URL>`,
      });
    }
    if (url.source !== "ROTTA_MCP_URL") return { value: url.value };
    // What a harness that doesn't pass the shell's environment on resolves:
    // the config file's `paths` rule for this directory, else its `url`.
    const without = yield* resolve({ ...env, ROTTA_MCP_URL: undefined });
    if (without.value === url.value) return { value: url.value };
    const harness = "a harness that doesn't pass your shell's environment on, such as Codex";
    if (without.value === undefined) {
      // The config file gives none, or one it can't use, as a `paths` rule's
      // bad URL: identify says why and how to fix it.
      return {
        value: url.value,
        note: `the URL is ROTTA_MCP_URL's, and ${harness} won't see it: without it, ${without.missing}. To fix it, ${without.fix}.`,
      };
    }
    // --url saves the global `url`, which a `paths` rule for the directory comes before.
    const rule = without.source === "paths" ? shellPath(without.path ?? "") : undefined;
    const note =
      rule !== undefined
        ? `the URL is ROTTA_MCP_URL's, but the config file's rule for ${without.path} gives ${without.value}, which ${harness} uses. Change the rule with \`rotta config set url <url> --path ${rule}\`, or remove it with \`rotta config unset url --path ${rule}\`.`
        : `the URL is ROTTA_MCP_URL's, which the config file doesn't hold; ${harness} won't see it. Pass it with --url to save it.`;
    return { value: url.value, note };
  });
