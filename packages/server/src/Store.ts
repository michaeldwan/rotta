import type { ConfigFile, IdCounter } from "@things/core";
import { Context, Data, type Effect, type Layer, type Scope } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";

/** The store couldn't be read: its config or its project databases. */
export class StoreError extends Data.TaggedError("StoreError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

/**
 * The store a host serves: one owner, one database per project, and the
 * install's config. The host provides it (the Node host from a directory of
 * `projects/<project>.db` files, a `/` in a name stored as `+`, and a
 * `config.json`). A project exists when its database does, so one created
 * while the server runs is served on its next request.
 */
export class Store extends Context.Service<
  Store,
  {
    /** The actor the dashboard's writes are recorded as. */
    readonly owner: string;
    /** The projects that exist now, by name, sorted. */
    readonly projects: Effect.Effect<ReadonlyArray<string>, StoreError>;
    /**
     * The project's shared connection, migrated, opened by its first use and
     * kept for the store's life, creating the database when the project doesn't
     * exist yet. Everything in the server that reads or writes a project runs
     * on it, so the client's lock orders their statements and transactions:
     * a second connection's write would wait for SQLite's lock synchronously,
     * blocking the process, while the first is suspended mid-transaction.
     */
    readonly connection: (
      project: string,
    ) => Effect.Effect<Context.Context<SqlClient | IdCounter>, unknown, Scope.Scope>;
    /**
     * Opens a new connection to a project's database, migrated, for as long as
     * the layer lives, creating it when the project doesn't exist yet. Only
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
     * The install's config, read on each use so an edit reaches the next
     * request that renders from it.
     */
    readonly config: Effect.Effect<ConfigFile, StoreError>;
  }
>()("@things/server/Store") {}
