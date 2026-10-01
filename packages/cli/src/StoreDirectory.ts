import { ConfigFile } from "@things/core";
import { isSegment, Store, StoreError } from "@things/server";
import { Effect, Layer, Schema } from "effect";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { layerProjectDatabase } from "./ProjectDatabase.ts";

/**
 * A store directory:
 *
 *     config.json              owner, models, hooks, harness
 *     projects/<project>.db    one database per project
 *     backups/<project>/       the project's backups
 *     server.lock              the running server's pid and port
 *
 * The Go CLI keeps its single database's backups at the top of `backups/`, as
 * files; a project's backups are a directory beside them, so neither prunes
 * the other's.
 */
export const paths = (dir: string) => ({
  dir,
  config: join(dir, "config.json"),
  projects: join(dir, "projects"),
  database: (project: string) => join(dir, "projects", `${project}.db`),
  backupsRoot: join(dir, "backups"),
  backups: (project: string) => join(dir, "backups", project),
  lock: join(dir, "server.lock"),
});

const reservedOwners = ["api", "_"];

/**
 * Whether this CLI runs from a git checkout rather than an installed copy.
 * A checkout's code is unreviewed on a branch, so it gets no default store.
 */
export const runsFromCheckout = (): boolean => {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (existsSync(join(dir, ".git"))) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
};

/**
 * The store directory to serve: `--dir` when given. Otherwise an installed CLI
 * serves `THINGS_DIR`, or `~/.config/things`, and a CLI run from a checkout
 * refuses: its code could migrate a store it shouldn't touch, and `THINGS_DIR`
 * may be inherited from a shell set up for the installed one.
 */
export const resolveDirectory = (flag: string | undefined): Effect.Effect<string, StoreError> => {
  if (flag !== undefined) return Effect.succeed(resolve(flag));
  if (runsFromCheckout()) {
    return Effect.fail(
      new StoreError({
        message:
          "this things runs from a source checkout, so it has no default store: pass --dir <store directory> (a dev or test store, never ~/.config/things)",
      }),
    );
  }
  const env = process.env["THINGS_DIR"]?.trim();
  return Effect.succeed(resolve(env || join(homedir(), ".config", "things")));
};

/**
 * Whether a server on `dir` writes real data, as the dashboard reports it: an
 * installed CLI's store, or the store an installed CLI would default to. Any
 * doubt reads as real, since that is the side a warning about irreversible
 * writes should err on; a checkout's `--dir` on a dev or test store reads as
 * not.
 */
export const isLiveStore = (dir: string): boolean => {
  if (!runsFromCheckout()) return true;
  const env = process.env["THINGS_DIR"]?.trim();
  const defaults = [join(homedir(), ".config", "things"), ...(env ? [resolve(env)] : [])];
  return defaults.includes(resolve(dir));
};

const decodeConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(ConfigFile));

/** Reads `config.json`; a missing file is an empty config. */
export const readConfig = (dir: string): Effect.Effect<ConfigFile, StoreError> =>
  Effect.tryPromise({
    try: () => readFile(paths(dir).config, "utf8"),
    catch: (cause) => cause,
  }).pipe(
    Effect.catch((cause) =>
      (cause as NodeJS.ErrnoException).code === "ENOENT"
        ? Effect.succeed("{}")
        : Effect.fail(
            new StoreError({ message: `read ${paths(dir).config}: ${String(cause)}`, cause }),
          ),
    ),
    Effect.flatMap((text) =>
      decodeConfig(text).pipe(
        Effect.mapError(
          (cause) =>
            new StoreError({ message: `parse ${paths(dir).config}: ${cause.message}`, cause }),
        ),
      ),
    ),
  );

/** The owner every path starts with: `config.json`'s `owner`, or else `$USER`. */
export const resolveOwner = (config: ConfigFile): Effect.Effect<string, StoreError> => {
  const owner = config.owner ?? process.env["USER"] ?? userInfo().username;
  if (!isSegment(owner) || reservedOwners.includes(owner)) {
    return Effect.fail(
      new StoreError({
        message: `owner ${JSON.stringify(owner)} isn't usable as a path segment (use letters, digits, '.', '_' and '-'; not ${reservedOwners.join(" or ")}); set "owner" in config.json`,
      }),
    );
  }
  return Effect.succeed(owner);
};

/**
 * The projects in the directory: every `projects/<project>.db`, sorted. A
 * directory without `projects/` has none.
 */
export const listProjects = (dir: string): Effect.Effect<ReadonlyArray<string>, StoreError> =>
  Effect.tryPromise({
    try: () =>
      readdir(paths(dir).projects).catch((error: NodeJS.ErrnoException) =>
        error.code === "ENOENT" ? [] : Promise.reject(error),
      ),
    catch: (cause) =>
      new StoreError({ message: `list ${paths(dir).projects}: ${String(cause)}`, cause }),
  }).pipe(
    Effect.map((names) =>
      names
        .filter((name) => name.endsWith(".db"))
        .map((name) => name.slice(0, -".db".length))
        .filter(isSegment)
        .toSorted(),
    ),
  );

/** `Store` over a directory, creating its `projects/` directory if missing. */
export const layerStoreDirectory = (dir: string) =>
  Layer.effect(
    Store,
    Effect.gen(function* () {
      yield* Effect.tryPromise({
        try: () => mkdir(paths(dir).projects, { recursive: true }),
        catch: (cause) =>
          new StoreError({ message: `create ${paths(dir).projects}: ${String(cause)}`, cause }),
      });
      const owner = yield* Effect.flatMap(readConfig(dir), resolveOwner);
      return Store.of({
        owner,
        projects: listProjects(dir),
        config: readConfig(dir),
        database: (project) =>
          layerProjectDatabase(paths(dir).database(project), paths(dir).backups(project)),
      });
    }),
  );
