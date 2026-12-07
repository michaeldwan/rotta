// The `pi` adapter. The rotta extension for pi (`@michaeldwan/pi-rotta`,
// `harness/pi` in a checkout) registers the relay itself in each session,
// with pi's session id and model in its environment, from the command setup
// recorded, and carries the skills and `/rotta-*` commands. So setting pi up
// is installing that extension as a pi package: from npm, or with `--from`,
// the checkout's `harness/pi`, which pi loads in place. Any other copy of the
// extension is removed, so a session loads only the one asked for.
import { Effect, FileSystem, Path } from "effect";
import { real } from "../config.ts";
import { exists } from "../exists.ts";
import {
  type AdapterContext,
  detectProgram,
  HarnessError,
  type HarnessAdapter,
  type InstalledVersion,
  isPublishedRepositoryUrl,
  packageName,
  packageVersion,
  runOrFail,
  type StepResult,
} from "./adapter.ts";

const name = "pi";
export const piPackage = "@michaeldwan/pi-rotta";
const npmSource = `npm:${piPackage}`;

/** A package in `pi list`: its source as pi's settings hold it, and where pi loads it from. */
export interface PiPackage {
  readonly source: string;
  readonly path?: string;
}

/**
 * The user packages `pi list` prints: under `User packages:`, each source
 * indented two spaces, followed by the path pi loads it from, indented
 * further. Project packages aren't setup's to change.
 */
export const parsePiList = (output: string): ReadonlyArray<PiPackage> => {
  const packages: Array<{ source: string; path?: string }> = [];
  let user = false;
  for (const line of output.split("\n")) {
    if (line.trim() === "") continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      user = line.trim() === "User packages:";
      continue;
    }
    if (!user) continue;
    const last = packages.at(-1);
    if (indent > 2 && last !== undefined && last.path === undefined) last.path = line.trim();
    // pi marks a package whose resources are filtered, which isn't part of its source.
    else if (indent <= 2) packages.push({ source: line.trim().replace(/ \(filtered\)$/, "") });
  }
  return packages;
};

const isNpmRotta = (source: string) => source === npmSource || source.startsWith(`${npmSource}@`);

/**
 * Whether the package is the rotta repository, whose root package.json
 * (`rotta-workspace`) loads the extension: from GitHub, as
 * `pi install https://github.com/michaeldwan/rotta` installs it, or a checkout.
 */
const isRepository = (installed: PiPackage) =>
  isPublishedRepositoryUrl(installed.source.replace(/@[^/@]*$/, ""))
    ? Effect.succeed(true)
    : Effect.map(packageName(installed.path), (name) => name === "rotta-workspace");

/** Whether the package is a copy of the rotta extension, from npm, GitHub or a directory. */
const isRotta = (installed: PiPackage) =>
  Effect.gen(function* () {
    if (isNpmRotta(installed.source)) return true;
    if ((yield* packageName(installed.path)) === piPackage) return true;
    return yield* isRepository(installed);
  });

/** What `pi install` takes for the extension setup installs. */
const wantedSource = (context: AdapterContext, path: Path.Path): string =>
  context.source.kind === "checkout" ? path.join(context.source.root, "harness", "pi") : npmSource;

/** Whether the installed copy is the one setup installs. */
const isWanted = (
  context: AdapterContext,
  installed: PiPackage,
): Effect.Effect<boolean, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    if (context.source.kind !== "checkout") return isNpmRotta(installed.source);
    if (installed.path === undefined) return false;
    const path = yield* Path.Path;
    return (yield* real(installed.path)) === (yield* real(wantedSource(context, path)));
  });

/** What `pi remove` takes for an installed copy: npm's source, or a directory's path. */
const removeArgument = (installed: PiPackage): string =>
  installed.source.includes(":") || installed.path === undefined
    ? installed.source
    : installed.path;

const reload = "start a new pi session or run /reload to load it";

/**
 * Where pi runs: a directory with no project of its own, since in a trusted
 * project `pi update` also updates the project's copy, which isn't setup's.
 */
const outsideProjects = { cwd: "/" };

const piCommand = (context: AdapterContext, args: ReadonlyArray<string>) =>
  runOrFail(context, "pi", args, outsideProjects);

/** The rotta copies pi has installed. */
const installedCopies = (context: AdapterContext) =>
  Effect.flatMap(piCommand(context, ["list"]), ({ stdout }) =>
    Effect.filter(parsePiList(stdout), isRotta),
  );

/** Removes each copy, returning what `pi remove` was given for each. */
const removeCopies = (context: AdapterContext, copies: ReadonlyArray<PiPackage>) =>
  Effect.forEach(copies, (copy) => {
    const argument = removeArgument(copy);
    return Effect.as(piCommand(context, ["remove", argument]), argument);
  });

/**
 * How to bring the extension pi installed at `path` up to `expected`. pi
 * installs npm packages into its own directory (`~/.pi/agent/npm`), with npm
 * or the `npmCommand` in its settings. pnpm holds back a version published
 * less than a day ago, and `pi update` succeeds without moving past it.
 */
const updateFix = (
  path: string | undefined,
): Effect.Effect<(expected: string) => string, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const paths = yield* Path.Path;
    const again = "then run `rotta setup` again";
    const packageDir = paths.join("node_modules", piPackage);
    if (path === undefined || !path.endsWith(`${paths.sep}${packageDir}`)) {
      return () => `run \`pi install ${npmSource}\`, ${again}`;
    }
    const dir = path.slice(0, -packageDir.length - 1);
    if (yield* exists(paths.join(dir, "pnpm-lock.yaml"))) {
      return () =>
        `pi's pnpm holds back a version published less than a day ago: run \`pnpm update ${piPackage} --config.minimum-release-age=0\` in ${dir}, ${again}, or run \`rotta setup\` again a day after the release`;
    }
    return (expected: string) => `run \`npm install ${piPackage}@${expected}\` in ${dir}, ${again}`;
  });

/**
 * The extension's version: the copy setup installs when pi has it, else the
 * first copy pi lists, read from the package.json pi loads it from.
 */
const installedVersion: NonNullable<HarnessAdapter["installedVersion"]> = (context) =>
  Effect.gen(function* () {
    const copies = yield* installedCopies(context);
    const wanted = yield* Effect.filter(copies, (copy) => isWanted(context, copy));
    const copy = wanted[0] ?? copies[0];
    if (copy === undefined) return undefined;
    const version = yield* packageVersion(copy.path);
    if (version === undefined) {
      return yield* new HarnessError({
        message: `pi lists ${copy.source}, but no version can be read from ${copy.path === undefined ? "it" : `${copy.path}/package.json`}`,
      });
    }
    return {
      integration: piPackage,
      version,
      updateFix: yield* updateFix(copy.path),
    } satisfies InstalledVersion;
  });

export const pi: HarnessAdapter = {
  name,
  title: "pi",
  next: { restart: "start a new pi session or run /reload", plan: "/rotta-plan" },
  detect: detectProgram("pi"),
  register: (context) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const source = wantedSource(context, path);
      if (context.source.kind === "checkout" && (yield* packageName(source)) !== piPackage) {
        return {
          status: "failed",
          detail: `${source} isn't the rotta extension for pi`,
        } satisfies StepResult;
      }
      const copies = yield* installedCopies(context);
      const wanted = yield* Effect.filter(copies, (copy) => isWanted(context, copy));
      const removed = yield* removeCopies(
        context,
        copies.filter((copy) => !wanted.includes(copy)),
      );
      const replaced = removed.length > 0 ? `; removed ${removed.join(", ")}` : "";

      if (wanted.length > 0) {
        if (context.source.kind === "checkout") {
          return {
            status: removed.length > 0 ? "changed" : "unchanged",
            detail: `the extension is installed from ${source}, which pi loads in place${replaced}`,
            ...(removed.length > 0 ? { summary: `removed ${removed.join(", ")}` } : {}),
          } satisfies StepResult;
        }
        // pi's package manager may leave the version where it was, as pnpm
        // does with one published less than a day ago, and still succeed:
        // only a version that moved is an update.
        const before = yield* packageVersion(wanted[0]!.path);
        const updated = yield* piCommand(context, ["update", npmSource]);
        const after = yield* packageVersion(wanted[0]!.path);
        const current =
          before !== undefined && after !== undefined
            ? before === after
            : /already up to date/i.test(`${updated.stdout}\n${updated.stderr}`);
        if (current && removed.length === 0) {
          return {
            status: "unchanged",
            detail: `\`pi update\` left ${npmSource}${after === undefined ? "" : ` at ${after}`}`,
          } satisfies StepResult;
        }
        const moved =
          !current && before !== undefined && after !== undefined
            ? ` from ${before} to ${after}`
            : "";
        return {
          status: "changed",
          detail: `${current ? `kept ${npmSource}` : `updated ${npmSource}${moved}`}${replaced}; ${reload}`,
          summary: current ? `removed ${removed.join(", ")}` : `updated ${npmSource}${moved}`,
        } satisfies StepResult;
      }

      yield* piCommand(context, ["install", source]);
      return {
        status: "changed",
        detail: `installed ${source}${replaced}; ${reload}`,
        summary: `installed ${source}`,
      } satisfies StepResult;
    }),
  installSkills: () =>
    Effect.succeed({
      status: "skipped",
      detail:
        "the rotta extension adds the rotta-plan, rotta-execute and rotta-triage skills and their /rotta-* commands",
    }),
  remove: (context) =>
    Effect.gen(function* () {
      const removed = yield* removeCopies(context, yield* installedCopies(context));
      return removed.length > 0
        ? ({
            status: "changed",
            detail: `removed ${removed.join(", ")}`,
            summary: `removed ${removed.join(", ")}`,
          } as const)
        : ({ status: "unchanged", detail: "pi has no rotta extension installed" } as const);
    }),
  installedVersion,
};
