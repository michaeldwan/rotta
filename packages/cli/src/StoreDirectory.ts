import { ConfigFile } from "@things/core";
import { projectNameError, Store, StoreError } from "@things/server";
import { Duration, Effect, Layer, RcMap, Schema } from "effect";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { layerEmptyDatabase, layerProjectDatabase } from "./ProjectDatabase.ts";

/**
 * A store directory:
 *
 *     config.json              owner, models, hooks, harness, summaries
 *     projects/<project>.db    one database per project
 *     backups/<project>/       the project's backups
 *     server.lock              the running server's pid and port
 *
 * `<project>` is the project's file name, `projectFileName`: its name with
 * each `/` as `+`, so `scratch/demo` is `projects/scratch+demo.db`.
 */
export const paths = (dir: string) => ({
  dir,
  config: join(dir, "config.json"),
  projects: join(dir, "projects"),
  database: (project: string) => join(dir, "projects", `${projectFileName(project)}.db`),
  backupsRoot: join(dir, "backups"),
  backups: (project: string) => join(dir, "backups", projectFileName(project)),
  lock: join(dir, "server.lock"),
});

/**
 * The name a project's database (with `.db`) and backup directory take in the
 * store: the project name with each `/` as `+`. No project name contains a
 * `+`, so `projectFromFileName` reverses it, and a name with no `/` is its own
 * file name.
 */
export const projectFileName = (project: string): string => project.replaceAll("/", "+");

/**
 * The project a database (without `.db`) or backup directory name in the
 * store belongs to, or `undefined` when the name isn't one `projectFileName`
 * gives for a usable project name.
 */
export const projectFromFileName = (name: string): string | undefined => {
  const project = name.replaceAll("+", "/");
  return projectNameError(project) === undefined ? project : undefined;
};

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

/** The store an installed CLI serves under `home` when neither `--dir` nor `THINGS_DIR` names one. */
export const defaultStoreDirectory = (home: string) => join(home, ".config", "things");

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
  return Effect.succeed(resolve(env || defaultStoreDirectory(homedir())));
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
  const defaults = [defaultStoreDirectory(homedir()), ...(env ? [resolve(env)] : [])];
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

/**
 * The store's owner, the actor the dashboard's writes are recorded as:
 * `config.json`'s `owner`, or else `$USER`.
 */
export const resolveOwner = (config: ConfigFile): string =>
  config.owner ?? process.env["USER"] ?? userInfo().username;

/**
 * The projects in the directory, by name and sorted: one for every
 * `projects/<project>.db` whose file name maps back to a usable project name.
 * A directory without `projects/` has none.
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
        .map((name) => projectFromFileName(name.slice(0, -".db".length)))
        .filter((project) => project !== undefined)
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
      const owner = resolveOwner(yield* readConfig(dir));
      const database = (project: string) =>
        layerProjectDatabase(paths(dir).database(project), paths(dir).backups(project));
      const connections = yield* RcMap.make({
        lookup: (project: string) => Layer.build(database(project)),
        idleTimeToLive: Duration.infinity,
      });
      return Store.of({
        owner,
        projects: listProjects(dir),
        config: readConfig(dir),
        connection: (project) => RcMap.get(connections, project),
        database,
        emptyDatabase: layerEmptyDatabase,
      });
    }),
  );
