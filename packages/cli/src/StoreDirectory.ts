import { ConfigFile, Directory, projectNameError } from "@things/core";
import { Identity, makeStoreDirectory, Store, StoreError } from "@things/server";
import { Duration, Effect, Layer, RcMap, Schema } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { randomBytes } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  layerDirectoryDatabase,
  layerEmptyDatabase,
  layerProjectDatabase,
} from "./ProjectDatabase.ts";
import { describeCause } from "./describeCause.ts";

/**
 * A store directory:
 *
 *     config.json              owner, models, hooks, harness
 *     directory.db             the directory: users, projects and aliases
 *     projects/<project>.db    one database per project
 *     backups/<project>/       the project's backups
 *     backups/@directory/      the directory's backups
 *     backups/@hosted/<project>/
 *                              a hosted project's rows, saved by `things push
 *                              --replace` before it replaced them
 *     server.lock              the running server's pid and port
 *
 * `<project>` is the project's file name, `projectFileName`: its name with
 * each `/` as `+`, so `scratch/demo` is `projects/scratch+demo.db`. The
 * directory keeps a project's name the same as its database's, case
 * included (`openDirectory`), so a project's files are found by its name
 * exactly. No project's file name has an `@`, so the directory's backups and
 * the saved hosted rows are never taken for a project's.
 */
export const paths = (dir: string) => ({
  dir,
  config: join(dir, "config.json"),
  directory: join(dir, "directory.db"),
  directoryBackups: join(dir, "backups", "@directory"),
  projects: join(dir, "projects"),
  database: (project: string) => join(dir, "projects", `${projectFileName(project)}.db`),
  backups: (project: string) => join(dir, "backups", projectFileName(project)),
  hostedBackups: (project: string) => join(dir, "backups", "@hosted", projectFileName(project)),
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

const developmentStore = fileURLToPath(new URL("../../../storage/dev", import.meta.url));

// Resolve existing ancestors even if the final store has not been created.
const canonical = (path: string): string => {
  try {
    return realpathSync(path);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    return join(canonical(dirname(path)), basename(path));
  }
};

const contains = (parent: string, path: string): boolean => {
  const child = relative(parent, path);
  return child !== ".." && !child.startsWith(`..${sep}`);
};

/**
 * The checkout's default store must be local to the checkout. Refuse symlinks
 * in its path beneath the checkout root and overlap with a legacy store.
 */
export const checkDevelopmentStore = (dir: string): Effect.Effect<string, StoreError> =>
  Effect.try({
    try: () => {
      for (const path of [dirname(dir), dir]) {
        if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
          throw new Error(`${path} is a symlink. Pass --dir to select a development store.`);
        }
      }
      const legacy = process.env["THINGS_DIR"]?.trim();
      if (legacy) {
        const dev = canonical(dir);
        const old = canonical(resolve(legacy));
        if (contains(old, dev) || contains(dev, old)) {
          throw new Error(
            `${dir} overlaps the legacy store in THINGS_DIR. Pass --dir to select a separate development store.`,
          );
        }
      }
      return dir;
    },
    catch: (cause) => new StoreError({ message: describeCause(cause), cause }),
  });

/** Lets web-dev find the same checked store that source serve will open. */
export const developmentStorePath = (): string =>
  Effect.runSync(checkDevelopmentStore(developmentStore));

/** A test must name its scratch store explicitly. */
export const resolveDirectory = (flag: string | undefined): Effect.Effect<string, StoreError> => {
  if (flag !== undefined) return Effect.succeed(resolve(flag));
  if (process.env["VITEST"]) {
    return Effect.fail(
      new StoreError({
        message: "this things runs under test, so it has no default store: pass --dir",
      }),
    );
  }
  return checkDevelopmentStore(developmentStore);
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
 * The project databases in the store, by the project names their file names
 * map to, sorted: one for every `projects/<project>.db` whose file name maps
 * back to a usable project name. A store without `projects/` has none. On a
 * case-sensitive filesystem two can differ only in case.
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

/** Reports a problem that doesn't stop the store opening: by default, a line on stderr. */
export type Warn = (message: string) => Effect.Effect<void>;

const warnOnStderr: Warn = (message) =>
  Effect.sync(() => process.stderr.write(`things: ${message}\n`));

/**
 * Opens the store's directory, `directory.db`, for as long as the scope lasts,
 * creating and migrating it as needed, and returns a function that runs a
 * directory operation (`Directory` in the core) on it. Each open registers the
 * store's owner (`resolveOwner`) as a user, and every project in `projects/`
 * the directory doesn't have yet, so the first open of a store that predates
 * the directory registers all of them. A database whose name differs only in
 * case from a registered project's is that project's, renamed by hand or
 * made on another filesystem: the project takes the database's name
 * (`Directory.registerDatabases`). Left out and reported through `warn`,
 * while the store still opens: a database named like an alias, which the
 * directory refuses, and, of several databases whose names differ only in
 * case, each but the one `Directory.projectDatabases` keeps.
 *
 * Another process may open the same directory at once (a `things` command
 * beside a running server): its database is in WAL mode with a busy timeout,
 * like a project's, and nothing read from it is cached, so each operation sees
 * the other process's committed writes.
 */
export const openDirectory = (dir: string, warn: Warn = warnOnStderr) =>
  Effect.gen(function* () {
    const config = yield* readConfig(dir);
    const context = yield* Layer.build(
      layerDirectoryDatabase(paths(dir).directory, paths(dir).directoryBackups),
    );
    const run = <A, E>(operation: Effect.Effect<A, E, SqlClient>) =>
      Effect.provideContext(operation, context);
    yield* run(Directory.registerUser(resolveOwner(config)));
    const { leftOut, refused } = yield* run(Directory.registerDatabases(yield* listProjects(dir)));
    for (const { database, error } of refused) {
      yield* warn(
        `${paths(dir).database(database)} isn't registered in ${paths(dir).directory}: ${error.message}`,
      );
    }
    for (const { database, kept } of leftOut) {
      yield* warn(
        `${paths(dir).database(database)} is left out: its name differs only in case from ${paths(dir).database(kept)}, project ${JSON.stringify(kept)}'s database`,
      );
    }
    return run;
  });

/**
 * The project `name` names, by the rule the server resolves the
 * `X-Things-Project` header by (`resolveProjectName` in the server): for a
 * project's name or one of its aliases in `directory.db`, ignoring case, the
 * project's own name as registered; otherwise `name` as given. A name that
 * isn't a usable project name is given back for the caller to refuse. Opens
 * `directory.db` (`openDirectory`) only when it exists: a store without one
 * has registered no names.
 */
export const resolveProjectName = (dir: string, name: string) =>
  projectNameError(name) !== undefined || !existsSync(paths(dir).directory)
    ? Effect.succeed(name)
    : Effect.scoped(
        Effect.flatMap(openDirectory(dir), (directory) =>
          directory(Effect.map(Directory.resolveProject(name), (project) => project ?? name)),
        ),
      );

/**
 * Builds a new project's database and puts it at `database`, which must not
 * exist: `write` runs on a migrated database in memory, which is then written
 * to a temporary file beside `database` and hard-linked to it. So the
 * database is at its path only once it is complete, and nothing here ever
 * removes a file at that path, which a server may have opened.
 *
 * The temporary file's name doesn't end in `.db`, so nothing that lists
 * `projects/` takes it for a project (`listProjects`). It is removed whether
 * this succeeds, fails or is interrupted; a process killed outright, or a
 * machine that loses power, between writing it and removing it leaves it
 * there, where nothing sweeps it up and nothing takes it for a project.
 * Linking fails when `database` exists by then, in any case on a filesystem
 * that ignores case: another process created the project meanwhile, and its
 * database is left as it is. `VACUUM INTO` writes the file in
 * rollback-journal mode with nothing beside it, and so it stays until the
 * first open as a project moves it to WAL (`layerClient`).
 */
const createProjectDatabase = <A, E, R>(database: string, write: Effect.Effect<A, E, R>) => {
  const temporary = `${database}.creating-${randomBytes(6).toString("hex")}`;
  const failure = (cause: unknown) =>
    new StoreError({ message: `create ${database}: ${describeCause(cause)}`, cause });
  return Effect.gen(function* () {
    const result = yield* Effect.gen(function* () {
      const result = yield* write;
      const sql = yield* SqlClient;
      yield* Effect.mapError(sql`VACUUM INTO ${temporary}`, failure);
      return result;
    }).pipe(Effect.provide(layerEmptyDatabase));
    yield* Effect.try({
      try: () => linkSync(temporary, database),
      catch: (cause) =>
        (cause as NodeJS.ErrnoException).code === "EEXIST"
          ? new StoreError({
              message: `${database} was created by another process while this ran, so nothing was written to it: run this again`,
              cause,
            })
          : failure(cause),
    });
    return result;
  }).pipe(
    // Nothing opens the temporary file, so it has no file beside it.
    Effect.ensuring(Effect.sync(() => rmSync(temporary, { force: true }))),
  );
};

/**
 * Runs `write` on a project's database from a command beside the server,
 * which may be running on the store. `name` is the project's name, in any
 * case; the result names the project as the directory has it.
 *
 * A project with a database is written in place, on a connection of its own,
 * and nothing is removed if `write` fails: the database is left as `write`
 * left it. A project with none is registered, built and put in place
 * complete (`createProjectDatabase`), so a failed `write` leaves no database,
 * and `created` says this call made it. The project is registered first, as
 * the server registers one, so a name the directory refuses (an alias,
 * ignoring case) gets no database. If building the database then fails, the
 * registration this call added is removed again unless a database is at the
 * project's path by then.
 */
export const writeProject = <A, E, R>(dir: string, name: string, write: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    yield* Effect.try({
      try: () => mkdirSync(paths(dir).projects, { recursive: true }),
      catch: (cause) =>
        new StoreError({ message: `create ${paths(dir).projects}: ${String(cause)}`, cause }),
    });
    const onDirectory = <B, F>(operation: Effect.Effect<B, F, SqlClient>) =>
      Effect.scoped(Effect.flatMap(openDirectory(dir), (directory) => directory(operation)));
    const { project, registered } = yield* onDirectory(Directory.registerProject(name)).pipe(
      Effect.mapError(
        (cause) =>
          new StoreError({
            message: `register ${name} in ${paths(dir).directory}: ${describeCause(cause)}`,
            cause,
          }),
      ),
    );
    const database = paths(dir).database(project);
    const created = !existsSync(database);
    const result = created
      ? yield* createProjectDatabase(database, write).pipe(
          Effect.onError(() =>
            registered && !existsSync(database)
              ? onDirectory(Directory.unregisterProject(project)).pipe(Effect.ignore)
              : Effect.void,
          ),
        )
      : yield* Effect.provide(write, layerProjectDatabase(database, paths(dir).backups(project)));
    return { project, database, created, result };
  });

/**
 * `Store` over a directory, creating its `projects/` directory if missing and
 * opening its directory (`openDirectory`) for the layer's life. `projects`
 * lists the databases in `projects/`, leaving out those
 * `Directory.projectDatabases` does. Opening a project with no database
 * creates it without registering it: the server registers a project before its first write
 * creates its database (`layerProjectDatabase` in the server), which refuses
 * a name the directory refuses as a typed MCP refusal.
 */
export const layerStoreDirectory = (dir: string, options: { readonly warn?: Warn } = {}) =>
  Layer.effect(
    Store,
    Effect.gen(function* () {
      yield* Effect.tryPromise({
        try: () => mkdir(paths(dir).projects, { recursive: true }),
        catch: (cause) =>
          new StoreError({ message: `create ${paths(dir).projects}: ${String(cause)}`, cause }),
      });
      const directory = yield* openDirectory(dir, options.warn);
      const database = (project: string) =>
        layerProjectDatabase(paths(dir).database(project), paths(dir).backups(project));
      const connections = yield* RcMap.make({
        lookup: (project: string) => Layer.build(database(project)),
        idleTimeToLive: Duration.infinity,
      });
      const projects = Effect.flatMap(listProjects(dir), (databases) =>
        directory(Directory.projectDatabases(databases)).pipe(
          Effect.map((kept) => kept.databases),
          Effect.mapError(
            (cause) =>
              new StoreError({ message: `read ${paths(dir).directory}: ${String(cause)}`, cause }),
          ),
        ),
      );
      return Store.of({
        projects,
        config: readConfig(dir),
        connection: (project) => RcMap.get(connections, project),
        database,
        withEmptyDatabase: (effect) =>
          Effect.scoped(
            Effect.flatMap(Layer.build(layerEmptyDatabase).pipe(Effect.orDie), (empty) =>
              Effect.provideContext(effect, empty),
            ),
          ),
        directory: makeStoreDirectory(directory),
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
