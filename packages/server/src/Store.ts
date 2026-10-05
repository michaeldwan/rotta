import { type ConfigFile, Directory, type IdCounter } from "@things/core";
import { Context, Data, Effect, type Layer, type Scope } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";
import { isSqlError, type SqlError } from "effect/sql/SqlError";

/** The store couldn't be read: its config or its project databases. */
export class StoreError extends Data.TaggedError("StoreError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

/**
 * The store a host serves: one database per project, the directory of its
 * users, projects and aliases, and the install's config. The host provides it
 * (the Node host from a directory of `projects/<project>.db` files, a `/` in a
 * name stored as `+`, a `directory.db` and a `config.json`). The directory
 * lists the projects. A project's first write registers it there before its
 * database is created (`layerProjectDatabase`), and a database the directory
 * lacks, such as one another process created while the server runs, is
 * registered by the next request that names a project or lists them
 * (`registerDatabases`).
 */
export class Store extends Context.Service<
  Store,
  {
    /**
     * The projects that have a database now, by name, sorted: the names the
     * databases are under, which the directory keeps its projects' names the
     * same as, case included (`Directory.registerDatabases`). Of several
     * whose names differ only in case, only the one
     * `Directory.projectDatabases` keeps.
     */
    readonly projects: Effect.Effect<ReadonlyArray<string>, StoreError>;
    /**
     * The project's shared connection, migrated, opened by its first use and
     * kept for the store's life, creating the database when the project doesn't
     * exist yet, without registering it in the directory. Everything in the server that reads or writes a project runs
     * on it, so the client's lock orders their statements and transactions:
     * a second connection's write would wait for SQLite's lock synchronously,
     * blocking the process, while the first is suspended mid-transaction.
     */
    readonly connection: (
      project: string,
    ) => Effect.Effect<Context.Context<SqlClient | IdCounter>, unknown, Scope.Scope>;
    /**
     * Opens a new connection to a project's database, migrated, for as long as
     * the layer lives, creating it, unregistered, when the project doesn't
     * exist yet. Only
     * for what must see the shared connection's writes from outside, such as
     * `PRAGMA data_version`; it mustn't write.
     */
    readonly database: (project: string) => Layer.Layer<SqlClient | IdCounter, unknown>;
    /**
     * Runs `effect` on a new, empty, migrated database that is no project's,
     * and discards the database after: what a project with no database reads
     * as, and where its first write is tried before the project is created.
     * A database that can't be made is a defect.
     */
    readonly withEmptyDatabase: <A, E>(
      effect: Effect.Effect<A, E, SqlClient | IdCounter>,
    ) => Effect.Effect<A, E>;
    /**
     * The store's directory, as the server reads and writes it. Nothing read
     * through it is cached: another process may write the directory (a
     * `things` command beside the server), and the next operation sees what
     * it committed.
     */
    readonly directory: StoreDirectory;
    /**
     * The install's config, read on each use so an edit reaches the next
     * request that renders from it.
     */
    readonly config: Effect.Effect<ConfigFile, StoreError>;
  }
>()("@things/server/Store") {}

/**
 * The directory operations the server runs, each the core's `Directory`
 * operation of the same name. A host answers them from wherever its directory
 * is: the Node host from `directory.db` (`makeStoreDirectory`), the Cloudflare
 * host from its Directory Durable Object. A failure to reach or read the
 * directory is a `StoreError`.
 */
export interface StoreDirectory {
  /**
   * The project `name` is the name or an alias of, ignoring case, by its own
   * name, or `undefined` when it's neither.
   */
  readonly resolveProject: (name: string) => Effect.Effect<string | undefined, StoreError>;
  /** Every project with its aliases, by name. */
  readonly listProjects: Effect.Effect<ReadonlyArray<Directory.DirectoryProject>, StoreError>;
  /**
   * Adds a project, or does nothing when the directory has one by this name,
   * ignoring case. Refuses a name that breaks the project name rule, and one
   * taken by an alias.
   */
  readonly registerProject: (
    name: string,
  ) => Effect.Effect<
    { readonly project: string; readonly registered: boolean },
    Directory.NameTakenError | Directory.InvalidNameError | StoreError
  >;
  /** Removes a project, by its own name ignoring case, with its aliases. */
  readonly unregisterProject: (
    name: string,
  ) => Effect.Effect<void, Directory.ProjectNotFoundError | StoreError>;
  /**
   * Brings the directory into agreement with the host's project databases,
   * `databases` (`Directory.registerDatabases`): registers those it lacks,
   * and renames a project whose database's name changed case.
   */
  readonly registerDatabases: (databases: ReadonlyArray<string>) => Effect.Effect<void, StoreError>;
}

/**
 * `StoreDirectory` over a database the host runs the core's directory
 * operations on: `run` gives an operation the directory's connection. A
 * database error is a `StoreError`.
 */
export const makeStoreDirectory = (
  run: <A, E>(operation: Effect.Effect<A, E, SqlClient>) => Effect.Effect<A, E>,
): StoreDirectory => {
  const runOn = <A, E>(
    operation: Effect.Effect<A, E | SqlError, SqlClient>,
  ): Effect.Effect<A, Exclude<E, SqlError> | StoreError> =>
    run(operation).pipe(
      Effect.catchIf(isSqlError, (cause) =>
        Effect.fail(new StoreError({ message: `directory: ${cause.message}`, cause })),
      ),
    ) as Effect.Effect<A, Exclude<E, SqlError> | StoreError>;
  return {
    resolveProject: (name) => runOn(Directory.resolveProject(name)),
    listProjects: runOn(Directory.listProjects),
    registerProject: (name) => runOn(Directory.registerProject(name)),
    unregisterProject: (name) => Effect.asVoid(runOn(Directory.unregisterProject(name))),
    registerDatabases: (databases) => Effect.asVoid(runOn(Directory.registerDatabases(databases))),
  };
};
