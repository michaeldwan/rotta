// The `pi` adapter. The rotta extension for pi (`@michaeldwan/pi-rotta`,
// `harness/pi` in a checkout) registers the relay itself in each session,
// with pi's session id and model in its environment, from the command setup
// recorded, and carries the skills and `/rotta-*` commands. So setting pi up
// is installing that extension as a pi package: from npm, or with `--from`,
// the checkout's `harness/pi`, which pi loads in place. Any other copy of the
// extension is removed, so a session loads only the one asked for.
import { Effect, type FileSystem, Path } from "effect";
import { real } from "../config.ts";
import {
  type AdapterContext,
  detectProgram,
  type HarnessAdapter,
  isPublishedRepositoryUrl,
  packageName,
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

export const pi: HarnessAdapter = {
  name,
  title: "pi",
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
          } satisfies StepResult;
        }
        const updated = yield* piCommand(context, ["update", npmSource]);
        const current = /already up to date/i.test(`${updated.stdout}\n${updated.stderr}`);
        return current && removed.length === 0
          ? ({ status: "unchanged", detail: `${npmSource} is up to date` } as const)
          : ({ status: "changed", detail: `updated ${npmSource}${replaced}; ${reload}` } as const);
      }

      yield* piCommand(context, ["install", source]);
      return {
        status: "changed",
        detail: `installed ${source}${replaced}; ${reload}`,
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
        ? ({ status: "changed", detail: `removed ${removed.join(", ")}` } as const)
        : ({ status: "unchanged", detail: "pi has no rotta extension installed" } as const);
    }),
};
