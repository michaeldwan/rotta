import type { ConfigFile, IdCounter } from "@things/core";
import { Context, Data, type Effect, type Layer, type Scope } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";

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
     * A new, empty, migrated database that lasts as long as the layer and is
     * no project's: what a project with no database reads as.
     */
    readonly emptyDatabase: Layer.Layer<SqlClient | IdCounter, unknown>;
    /**
     * Runs a directory operation (`Directory` in the core: `resolveProject`,
     * `listProjects`, `addAlias`, `removeAlias`, ...) on the store's directory,
     * through one shared connection. Nothing read through it is cached:
     * another process may write the directory (a `things` command beside the
     * server), and the next operation sees what it committed.
     */
    readonly directory: <A, E>(operation: Effect.Effect<A, E, SqlClient>) => Effect.Effect<A, E>;
    /**
     * The install's config, read on each use so an edit reaches the next
     * request that renders from it.
     */
    readonly config: Effect.Effect<ConfigFile, StoreError>;
  }
>()("@things/server/Store") {}
