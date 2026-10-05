// The database an MCP server's tools run on, for the one project the server
// serves. A project's database is created by its first write, never by
// connecting or reading: until then the server holds no database, reads run on
// an empty one, and the first write creates the project's.
import { Directory, type IdCounter } from "@things/core";
import { Context, Effect, Layer, Semaphore } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";
import { Store } from "./Store.ts";
import { notifyingDatabase } from "./summaries.ts";

type Database = SqlClient | IdCounter;

export class ProjectDatabase extends Context.Service<
  ProjectDatabase,
  {
    /** The project's name. */
    readonly project: string;
    /** Whether the project had no database when this server last looked. */
    readonly isNew: () => boolean;
    /**
     * Runs a read on the project's database, or, while the project has none,
     * on an empty one. A call that writes only what an empty database can't
     * hold (ready renewing claims) runs here too, so it never creates the
     * project.
     */
    readonly read: <A, E>(effect: Effect.Effect<A, E, Database>) => Effect.Effect<A, E>;
    /**
     * Runs a write on the project's database. While the project has none, the
     * write runs first on an empty one, so a refused write creates nothing;
     * when it succeeds there, the project is registered in the directory, its
     * database is created (a database that fails to open unregisters it
     * again) and the write runs on it, and `created` says this
     * write created the project. Running it twice is safe only because a
     * write's effects are all in its database. Fails with `NameTakenError`
     * when the directory refuses the name: an alias, ignoring case, added
     * since the request named it.
     */
    readonly write: <A, E>(
      effect: Effect.Effect<A, E, Database>,
    ) => Effect.Effect<
      { readonly result: A; readonly created: boolean },
      E | Directory.NameTakenError
    >;
  }
>()("@things/server/ProjectDatabase") {}

/**
 * The project's database, open for the layer's life from when it's opened:
 * now, when the project has one, so a database that won't open fails the
 * server's build; otherwise by the first call that finds one (another process
 * may have created it) or by the first write. A database that fails to open
 * after the build is a defect of the call that opened it.
 */
export const layerProjectDatabase = (project: string) =>
  Layer.effect(
    ProjectDatabase,
    Effect.gen(function* () {
      const store = yield* Store;
      const scope = yield* Effect.scope;
      const opening = yield* Semaphore.make(1);
      const exists = Effect.map(store.projects, (projects) => projects.includes(project));
      const open = Layer.buildWithScope(notifyingDatabase(store, project), scope);

      let database: Context.Context<Database> | undefined = (yield* exists)
        ? yield* open
        : undefined;

      // The project's database, opened if the project has one now.
      const existing = Effect.suspend(() =>
        database !== undefined
          ? Effect.succeed(database)
          : opening.withPermit(
              Effect.gen(function* () {
                if (database === undefined && (yield* exists)) database = yield* open;
                return database;
              }),
            ),
      ).pipe(Effect.orDie);

      // The project's database, created unless another call got there first.
      const create = opening.withPermit(
        Effect.gen(function* () {
          if (database !== undefined) return { database, created: false };
          // The request's name was resolved when it came in, but an alias
          // may have taken it since, so it now names the alias's project.
          // Registering refuses that before the host creates a database
          // under a name nothing would reach.
          const { registered } = yield* store
            .directory(Directory.registerProject(project))
            .pipe(Effect.catchTag(["InvalidNameError", "SqlError"], Effect.die));
          const created = !(yield* exists.pipe(Effect.orDie));
          // When the database fails to open, the registration this write
          // added is removed, so the directory doesn't list a project with no
          // database. If removing it fails too, the project stays listed.
          database = yield* open.pipe(
            Effect.orDie,
            Effect.onError(() =>
              registered
                ? store.directory(Directory.unregisterProject(project)).pipe(Effect.ignore)
                : Effect.void,
            ),
          );
          return { database, created };
        }),
      );

      const onEmpty = <A, E>(effect: Effect.Effect<A, E, Database>) =>
        Effect.scoped(
          Effect.flatMap(Layer.build(store.emptyDatabase).pipe(Effect.orDie), (empty) =>
            Effect.provideContext(effect, empty),
          ),
        );

      return ProjectDatabase.of({
        project,
        isNew: () => database === undefined,
        read: (effect) =>
          Effect.flatMap(existing, (current) =>
            current === undefined ? onEmpty(effect) : Effect.provideContext(effect, current),
          ),
        write: (effect) =>
          Effect.gen(function* () {
            const current = yield* existing;
            if (current !== undefined) {
              return { result: yield* Effect.provideContext(effect, current), created: false };
            }
            yield* onEmpty(effect);
            const opened = yield* create;
            const result = yield* Effect.provideContext(effect, opened.database);
            return { result, created: opened.created };
          }),
      });
    }),
  );
