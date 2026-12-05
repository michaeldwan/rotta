// The `pi` adapter. The rotta extension for pi (`@michaeldwan/pi-rotta`,
// `harness/pi` in a checkout) registers the relay itself in each session,
// with pi's session id and model in its environment, from the paths setup
// recorded, and carries the skills and `/rotta-*` commands. So setting pi up
// is installing that extension as a pi package: from npm, or with `--from`,
// the checkout's `harness/pi`, which pi loads in place. Any other copy of the
// extension is removed, so a session loads only the one asked for.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { real } from "../config.ts";
import {
  isPublishedRepositoryUrl,
  type AdapterContext,
  type CommandResult,
  describeFailure,
  type HarnessAdapter,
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

/** The `name` in the package.json at `dir`, or undefined. */
const packageName = (dir: string | undefined): unknown => {
  if (dir === undefined) return undefined;
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name;
  } catch {
    return undefined;
  }
};

const isNpmRotta = (source: string) => source === npmSource || source.startsWith(`${npmSource}@`);

/**
 * Whether the package is the rotta repository, whose root package.json
 * (`rotta-workspace`) loads the extension: from GitHub, as
 * `pi install https://github.com/michaeldwan/rotta` installs it, or a checkout.
 */
const isRepository = (installed: PiPackage) =>
  isPublishedRepositoryUrl(installed.source.replace(/@[^/@]*$/, "")) ||
  packageName(installed.path) === "rotta-workspace";

/** Whether the package is a copy of the rotta extension, from npm, GitHub or a directory. */
const isRotta = (installed: PiPackage) =>
  isNpmRotta(installed.source) ||
  packageName(installed.path) === piPackage ||
  isRepository(installed);

/** What `pi install` takes for the extension setup installs. */
const wantedSource = (context: AdapterContext): string =>
  context.source.kind === "checkout" ? join(context.source.root, "harness", "pi") : npmSource;

/** Whether the installed copy is the one setup installs. */
const isWanted = (context: AdapterContext, installed: PiPackage): boolean =>
  context.source.kind === "checkout"
    ? installed.path !== undefined && real(installed.path) === real(wantedSource(context))
    : isNpmRotta(installed.source);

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

/** pi's absolute path, or a failed step. */
const piProgram = (context: AdapterContext): string | StepResult =>
  context.which("pi") ?? {
    status: "failed",
    detail: "no executable pi on PATH",
  };

/** The rotta copies pi has installed, or a failed step. */
const installedCopies = (
  context: AdapterContext,
  pi: string,
): ReadonlyArray<PiPackage> | StepResult => {
  const listed = context.run(pi, ["list"], outsideProjects);
  if (listed.status !== 0)
    return { status: "failed", detail: describeFailure(pi, ["list"], listed) };
  return parsePiList(listed.stdout).filter(isRotta);
};

/** Removes each copy, returning the removed sources or the first failure. */
const removeCopies = (
  context: AdapterContext,
  pi: string,
  copies: ReadonlyArray<PiPackage>,
): ReadonlyArray<string> | StepResult => {
  const removed: Array<string> = [];
  for (const copy of copies) {
    const args = ["remove", removeArgument(copy)];
    const result: CommandResult = context.run(pi, args, outsideProjects);
    if (result.status !== 0) return { status: "failed", detail: describeFailure(pi, args, result) };
    removed.push(removeArgument(copy));
  }
  return removed;
};

const isStep = (value: unknown): value is StepResult =>
  typeof value === "object" && value !== null && "status" in value;

export const pi: HarnessAdapter = {
  name,
  title: "pi",
  detect: (context) => {
    const program = context.which("pi");
    return program === undefined
      ? { installed: false, reason: "no executable pi on PATH" }
      : { installed: true, detail: program };
  },
  register: async (context) => {
    const program = piProgram(context);
    if (isStep(program)) return program;
    const source = wantedSource(context);
    if (context.source.kind === "checkout" && packageName(source) !== piPackage) {
      return { status: "failed", detail: `${source} isn't the rotta extension for pi` };
    }
    const copies = installedCopies(context, program);
    if (isStep(copies)) return copies;
    const removed = removeCopies(
      context,
      program,
      copies.filter((copy) => !isWanted(context, copy)),
    );
    if (isStep(removed)) return removed;
    const replaced = removed.length > 0 ? `; removed ${removed.join(", ")}` : "";

    if (copies.some((copy) => isWanted(context, copy))) {
      if (context.source.kind === "checkout") {
        return {
          status: removed.length > 0 ? "changed" : "unchanged",
          detail: `the extension is installed from ${source}, which pi loads in place${replaced}`,
        };
      }
      const args = ["update", npmSource];
      const updated = context.run(program, args, outsideProjects);
      if (updated.status !== 0) {
        return { status: "failed", detail: describeFailure(program, args, updated) };
      }
      const current = /already up to date/i.test(`${updated.stdout}\n${updated.stderr}`);
      return current && removed.length === 0
        ? { status: "unchanged", detail: `${npmSource} is up to date` }
        : { status: "changed", detail: `updated ${npmSource}${replaced}; ${reload}` };
    }

    const args = ["install", source];
    const installed = context.run(program, args, outsideProjects);
    if (installed.status !== 0) {
      return { status: "failed", detail: describeFailure(program, args, installed) };
    }
    return { status: "changed", detail: `installed ${source}${replaced}; ${reload}` };
  },
  installSkills: async () => ({
    status: "skipped",
    detail:
      "the rotta extension adds the rotta-plan, rotta-execute and rotta-triage skills and their /rotta-* commands",
  }),
  remove: async (context) => {
    const program = piProgram(context);
    if (isStep(program)) return program;
    const copies = installedCopies(context, program);
    if (isStep(copies)) return copies;
    const removed = removeCopies(context, program, copies);
    if (isStep(removed)) return removed;
    return removed.length > 0
      ? { status: "changed", detail: `removed ${removed.join(", ")}` }
      : { status: "unchanged", detail: "pi has no rotta extension installed" };
  },
};
