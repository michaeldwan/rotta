import type { ConfigFile, IdCounter } from "@things/core";
import { Context, Data, type Effect, type Layer } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";

/** The store couldn't be read: its config or its project databases. */
export class StoreError extends Data.TaggedError("StoreError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

/**
 * The store a host serves: one owner, one database per project, and the
 * install's config. The host provides it (the Node host from a directory of
 * `projects/<project>.db` files and a `config.json`). A project exists when its
 * database does, so one created while the server runs is served on its first
 * request.
 */
export class Store extends Context.Service<
  Store,
  {
    /** The first segment of every project's path. */
    readonly owner: string;
    /** The projects that exist now, sorted. */
    readonly projects: Effect.Effect<ReadonlyArray<string>, StoreError>;
    /**
     * Opens a project's database, migrated, for as long as the layer lives,
     * creating it when the project doesn't exist yet.
     */
    readonly database: (project: string) => Layer.Layer<SqlClient | IdCounter, unknown>;
    /**
     * The install's config, read on each use so an edit reaches the next
     * request that renders from it.
     */
    readonly config: Effect.Effect<ConfigFile, StoreError>;
  }
>()("@things/server/Store") {}
