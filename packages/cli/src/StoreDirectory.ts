import { ConfigFile } from "@things/core";
import { Identity, projectNameError, Store, StoreError } from "@things/server";
import { Duration, Effect, Layer, RcMap, Schema } from "effect";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { layerEmptyDatabase, layerProjectDatabase } from "./ProjectDatabase.ts";
import { developmentStore, environment, type Environment } from "./environment.ts";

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
  summaryCommand: join(dir, "summary-command"),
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

/** The real store under `home` when `THINGS_DIR` names none. */
export const defaultStoreDirectory = (home: string) => join(home, ".config", "things");

/**
 * The store directory to serve: `--dir` when given, else the default for the
 * `environment` this CLI was built for. Production's is `THINGS_DIR`, or
 * `~/.config/things`. Development's is the checkout's development store,
 * ignoring a `THINGS_DIR` inherited from a shell set up for the real one. Test
 * has none, so a test that forgets `--dir` touches neither.
 */
export const resolveDirectory = (
  flag: string | undefined,
  env: Environment = environment,
): Effect.Effect<string, StoreError> => {
  if (flag !== undefined) return Effect.succeed(resolve(flag));
  switch (env) {
    case "production": {
      const dir = process.env["THINGS_DIR"]?.trim();
      return Effect.succeed(resolve(dir || defaultStoreDirectory(homedir())));
    }
    case "development":
      return Effect.succeed(developmentStore);
    case "test":
      return Effect.fail(
        new StoreError({
          message: "this things runs under test, so it has no default store: pass --dir",
        }),
      );
  }
};

/**
 * Whether a server on `dir` writes real data, as the dashboard reports it: any
 * production store, or the store production would default to. Any doubt reads
 * as real, since that is the side a warning about irreversible writes should
 * err on; a development or test `--dir` on another store reads as not.
 */
export const isLiveStore = (dir: string, env: Environment = environment): boolean => {
  if (env === "production") return true;
  const thingsDir = process.env["THINGS_DIR"]?.trim();
  const defaults = [defaultStoreDirectory(homedir()), ...(thingsDir ? [resolve(thingsDir)] : [])];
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
 * The store's owner, the user every write to it is recorded as:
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
      const database = (project: string) =>
        layerProjectDatabase(paths(dir).database(project), paths(dir).backups(project));
      const connections = yield* RcMap.make({
        lookup: (project: string) => Layer.build(database(project)),
        idleTimeToLive: Duration.infinity,
      });
      return Store.of({
        projects: listProjects(dir),
        config: readConfig(dir),
        connection: (project) => RcMap.get(connections, project),
        database,
        emptyDatabase: layerEmptyDatabase,
      });
    }),
  );

/**
 * `Identity` for a store directory: every request is its owner's, read from
 * `config.json` when the layer is built.
 */
export const layerOwnerIdentity = (dir: string) =>
  Layer.effect(
    Identity,
    Effect.map(readConfig(dir), (config) => {
      const owner = Effect.succeed(resolveOwner(config));
      return Identity.of({ user: () => owner });
    }),
  );
