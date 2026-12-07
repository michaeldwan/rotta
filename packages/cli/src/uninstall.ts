// `rotta uninstall`: takes rotta off this machine. With no harness named, it
// runs every installed harness's `remove` step, then removes what setup and
// install.sh wrote: the config file and the relay file beside it, the stored
// sign-ins, the binary at its fixed path (`installedBinary`), and install.sh's
// link to it in ~/.local/bin. A CLI that runs from anywhere else, as one npm,
// pnpm or mise installed does, isn't rotta's to remove: the report gives its
// path and the command that removes it. With harnesses named, or with
// --skills-dir alone, it runs only those `remove` steps and leaves the files.
import { Effect, FileSystem, Path } from "effect";
import type { PlatformError } from "effect/PlatformError";
import { configFile, homeOf, real, relayFile, shellPath } from "./config.ts";
import { credentialsFile } from "./credentials.ts";
import {
  type AdapterContext,
  findOnPath,
  type HarnessAdapter,
  type RunCommand,
  runWith,
  relayCommand,
} from "./harnesses/adapter.ts";
import { adapters as knownAdapters } from "./harnesses/index.ts";
import {
  attempt,
  choose,
  type HarnessReport,
  installedBinary,
  relayRecord,
  type RunningCli,
  type SetupError,
  type SetupServices,
} from "./setup.ts";

export interface UninstallOptions {
  /**
   * The harnesses to take rotta out of, by name. Default: every installed
   * one, and the files, unless `skillsDir` is given.
   */
  readonly harnesses?: ReadonlyArray<string>;
  /**
   * The directory `rotta setup generic --skills-dir` copied the skills to.
   * Given, the generic adapter's `remove` runs too, and removes them. Given
   * with no harness named, only that runs, and the files stay.
   */
  readonly skillsDir?: string | undefined;
  /** The running CLI (`runningCli`). */
  readonly cli: RunningCli;
  readonly env?: NodeJS.ProcessEnv | undefined;
  /** Default: every adapter rotta has. */
  readonly adapters?: ReadonlyArray<HarnessAdapter> | undefined;
  /** Runs the harnesses' programs. Default: with `env`. */
  readonly run?: RunCommand | undefined;
  /** Progress, a line at a time. Default: stderr. */
  readonly log?: ((line: string) => void) | undefined;
}

/** Something uninstall removed: the file or link at `path`. */
export interface Removed {
  readonly what: "config" | "relay" | "sign-ins" | "binary" | "link";
  readonly path: string;
}

/** A rotta CLI uninstall left in place, and the command that removes it. */
export interface CliLeft {
  readonly path: string;
  /** The package manager whose directories hold it, when its path shows one. */
  readonly installed_by?: "npm" | "pnpm" | "mise";
  readonly command: string;
}

export interface UninstallReport {
  /**
   * `machine` when no harness was named: every installed harness, and the
   * files. `agents` when some were: their integrations only.
   */
  readonly scope: "machine" | "agents";
  /** Each harness looked at, with its `remove` step when it's installed. */
  readonly harnesses: ReadonlyArray<HarnessReport>;
  /**
   * The files and links removed, for the `machine` scope. Absent when a
   * harness's step failed, since everything is then left for another run.
   */
  readonly removed?: ReadonlyArray<Removed>;
  /** The running CLI, when it isn't the binary at the fixed path, which uninstall removes. */
  readonly cli_left?: CliLeft;
  readonly note?: string;
  /** Whether every step worked, and every harness named was installed. */
  readonly ok: boolean;
}

/**
 * The command that removes the CLI at `file`, a real path: the package
 * manager's when the path is inside its directories, else `rm`. npm keeps a
 * package under `node_modules`; pnpm does too, under a `pnpm` or `.pnpm`
 * directory; mise keeps a tool under `mise/installs`.
 */
export const cliLeft = (file: string): CliLeft => {
  const parts = file.split(/[\\/]/);
  if (parts.includes("node_modules")) {
    return parts.includes(".pnpm") || parts.includes("pnpm")
      ? { path: file, installed_by: "pnpm", command: "pnpm remove -g rotta" }
      : { path: file, installed_by: "npm", command: "npm uninstall -g rotta" };
  }
  if (parts.some((part, index) => part === "mise" && parts[index + 1] === "installs")) {
    return { path: file, installed_by: "mise", command: "mise unuse -g github:michaeldwan/rotta" };
  }
  return { path: file, command: `rm ${shellPath(file)}` };
};

/** Removes the file or link at `file`, and says whether one was there. */
const removeFile = (file: string): Effect.Effect<boolean, PlatformError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    // lstat, since a link whose file is gone is still there to remove.
    const found = yield* fs.lstat(file).pipe(Effect.orElseSucceed(() => undefined));
    if (found === undefined) return false;
    yield* fs.remove(file);
    return true;
  });

/** Removes the directory `dir` if it's empty. One that isn't, or can't be read, stays. */
const removeIfEmpty = (dir: string): Effect.Effect<void, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const names = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => undefined));
    if (names?.length === 0) yield* Effect.ignore(fs.remove(dir, { recursive: true }));
  });

/**
 * Removes the files setup and install.sh wrote, and the directories they
 * leave empty: the config file, the relay file, the sign-ins, the binary at
 * its fixed path, and `~/.local/bin/rotta` when it's a link to that binary.
 */
const removeFiles = (
  env: NodeJS.ProcessEnv,
): Effect.Effect<ReadonlyArray<Removed>, PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* configFile(env);
    const binary = yield* installedBinary(env);
    const link = path.join(homeOf(env), ".local", "bin", "rotta");
    // install.sh links to the binary's path. A `rotta` there that is a file,
    // or a link to anything else, is someone else's.
    const linked = yield* fs.readLink(link).pipe(
      Effect.map((target) => path.resolve(path.dirname(link), target) === binary),
      Effect.orElseSucceed(() => false),
    );
    const files: ReadonlyArray<Removed> = [
      { what: "sign-ins", path: yield* credentialsFile(env) },
      { what: "config", path: config },
      { what: "relay", path: yield* relayFile(env) },
      { what: "binary", path: binary },
      ...(linked ? [{ what: "link", path: link } as const] : []),
    ];
    const removed: Array<Removed> = [];
    for (const file of files) if (yield* removeFile(file.path)) removed.push(file);
    yield* removeIfEmpty(path.dirname(config));
    yield* removeIfEmpty(path.dirname(binary));
    yield* removeIfEmpty(path.dirname(path.dirname(binary)));
    return removed;
  });

/**
 * Takes rotta out of the named harnesses, or with none named, out of every
 * installed harness and off the machine. Fails with `SetupError` for an
 * unknown harness, before changing anything; otherwise reports each part,
 * with `ok` false when a step failed or a named harness isn't installed.
 * When a harness's step fails, the files stay, so the command can run again
 * once the problem is fixed.
 */
export const runUninstall = (
  options: UninstallOptions,
): Effect.Effect<UninstallReport, SetupError | PlatformError, SetupServices> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const env = options.env ?? process.env;
    const log =
      options.log ?? ((line: string) => process.stderr.write(`rotta uninstall: ${line}\n`));
    const all = options.adapters ?? knownAdapters;
    const names = options.harnesses ?? [];
    // --skills-dir with no harness named removes the skills only: it stands
    // for naming the generic adapter, and the files stay.
    const skillsOnly = names.length === 0 && options.skillsDir !== undefined;
    const named = names.length > 0 || skillsOnly;
    const picked = skillsOnly ? [] : yield* choose(all, names);
    // --skills-dir is the generic adapter's, which is otherwise run only when named.
    const withSkills =
      options.skillsDir === undefined
        ? []
        : all.filter((adapter) => adapter.onlyWhenNamed === true && !picked.includes(adapter));
    const chosen = [...picked, ...withSkills];
    const { cli } = options;
    const record = yield* relayRecord(cli, env);
    const context: AdapterContext = {
      env,
      source: { kind: "published" },
      relay: (harness) => relayCommand(record, harness, env, path),
      which: (program) => findOnPath(program, env),
      run: options.run ?? runWith(env),
      skillsDir: options.skillsDir,
    };

    const harnesses: Array<HarnessReport> = [];
    for (const adapter of chosen) {
      const report = { name: adapter.name, title: adapter.title };
      const detected = yield* adapter.detect(context);
      if (!detected.installed) {
        harnesses.push({ ...report, detected });
        continue;
      }
      yield* Effect.sync(() => log(`removing ${adapter.name}`));
      harnesses.push({
        ...report,
        detected,
        steps: { remove: yield* attempt(adapter.remove, context) },
      });
    }
    const ran = harnesses.filter((harness) => harness.steps !== undefined);
    const failed = ran.filter((harness) => harness.steps!["remove"]?.status === "failed");

    if (named) {
      return {
        scope: "agents",
        harnesses,
        ...(ran.length === 0 ? { note: "none of the named harnesses is installed" } : {}),
        // A harness named but not installed wasn't removed as asked.
        ok: failed.length === 0 && ran.length === harnesses.length,
      };
    }
    if (failed.length > 0) {
      return {
        scope: "machine",
        harnesses,
        note: `rotta is still in ${failed.map((harness) => harness.title).join(", ")}, so the config file, sign-ins and binary stay`,
        ok: false,
      };
    }
    // Compared before the binary goes, while its path still resolves.
    const left =
      cli.kind === "binary" &&
      (yield* real(cli.path)) !== (yield* real(yield* installedBinary(env)))
        ? cliLeft(yield* real(cli.path))
        : undefined;
    const removed = yield* removeFiles(env);
    return {
      scope: "machine",
      harnesses,
      removed,
      ...(left ? { cli_left: left } : {}),
      ok: true,
    };
  });
