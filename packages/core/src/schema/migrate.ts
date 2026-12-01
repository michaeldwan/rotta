import { Data, Effect, Layer } from "effect";
import * as Migrator from "effect/sql/Migrator";
import { SqlClient } from "effect/sql/SqlClient";
import { migrations } from "./migrations/index.ts";
import { dropViews, makeSyncViews, views, type ViewDefinition } from "./views.ts";

/** Where Effect's `Migrator` records the migrations it has run (its default table). */
export const migrationsTable = "effect_sql_migrations";

/**
 * The database records a migration this build doesn't have: a newer build
 * wrote it. `migrate` refuses it rather than replace the newer build's views
 * with this build's.
 */
export class DatabaseTooNewError extends Data.TaggedError("DatabaseTooNewError")<{
  /** The highest migration id the database records. */
  readonly recorded: number;
  /** The highest migration id this build has. */
  readonly latest: number;
}> {
  override get message() {
    return `database has migration ${this.recorded}, newer than this build's latest migration ${this.latest}: open it with a newer build of things`;
  }
}

/** A migration's id and name, as `<id>_<name>` keys it in `./migrations/index.ts`. */
export type MigrationKey = readonly [id: number, name: string];

/**
 * The database records a migration, at or below this build's latest, that
 * this build doesn't have: no migration with its id, or one with its id and
 * another name. Another build of things migrated it (another branch's
 * migration, or one this build dropped). `migrate` refuses it rather than run
 * this build's later migrations on a schema they weren't written for.
 */
export class UnknownMigrationError extends Data.TaggedError("UnknownMigrationError")<{
  /** The recorded migrations this build doesn't have, by ascending id. */
  readonly unknown: ReadonlyArray<MigrationKey>;
  /** The highest migration id this build has. */
  readonly latest: number;
}> {
  override get message() {
    const list = this.unknown.map(([id, name]) => `${id} (${name})`).join(", ");
    return `database has ${this.unknown.length === 1 ? "migration" : "migrations"} ${list}, which this build of things doesn't have (its latest migration is ${this.latest}): another build of things migrated it; open it with that build`;
  }
}

/**
 * The database records a migration above one this build has that it never
 * ran: the migrations ran out of order (a build with the later migration and
 * not the earlier one opened it). The Migrator only runs migrations above the
 * highest recorded id, so it would never run the missing one. `migrate`
 * refuses it rather than leave the schema without it.
 */
export class SkippedMigrationError extends Data.TaggedError("SkippedMigrationError")<{
  /** This build's migrations below the highest recorded id that the database doesn't record, by ascending id. */
  readonly skipped: ReadonlyArray<MigrationKey>;
  /** The highest migration id the database records. */
  readonly recorded: number;
}> {
  override get message() {
    const list = this.skipped.map(([id, name]) => `${id} (${name})`).join(", ");
    return `database has migration ${this.recorded} but not ${list}, which ${this.skipped.length === 1 ? "comes" : "come"} before it: its migrations ran out of order; restore a backup taken before the later migration ran`;
  }
}

/** The migrations the database records, by ascending id; none before the first migration. */
export const recordedMigrations = Effect.gen(function* () {
  const sql = yield* SqlClient;
  const [table] = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_schema WHERE type = 'table' AND name = ${migrationsTable}
  `;
  if (table === undefined) return [];
  const rows = yield* sql<{ readonly id: number; readonly name: string }>`
    SELECT migration_id AS id, name FROM ${sql(migrationsTable)} ORDER BY migration_id
  `;
  return rows.map((row): MigrationKey => [row.id, row.name]);
});

export interface MigrateOptions<E, R> {
  /**
   * Runs after the database passes the checks and before the first pending
   * migration, only when there is one. A failure stops `migrate` before it
   * writes anything. A host takes its pre-migration backup here.
   */
  readonly beforeMigrating?: (pending: ReadonlyArray<MigrationKey>) => Effect.Effect<void, E, R>;
}

/**
 * Brings a database up to date with a set of migrations, keyed `<id>_<name>`
 * as in `./migrations/index.ts`, and a set of views: what `migrate` does for a
 * project's database, and the directory's `migrate` for the directory.
 */
export const makeDatabaseMigrate = <E = never, R = never>(
  record: Record<string, Effect.Effect<void, unknown, SqlClient>>,
  definitions: ReadonlyArray<ViewDefinition>,
  options: MigrateOptions<E, R> = {},
) => {
  const syncViews = makeSyncViews(definitions);
  const loader = Migrator.fromRecord(record);
  const runMigrations = Migrator.make({})({ loader, table: migrationsTable });
  return Effect.gen(function* () {
    // The Migrator runs every migration above the highest recorded id and
    // never compares the recorded ids with the ones it has. Without these
    // checks an older build opens a newer database and syncViews rewrites its
    // views, a build missing a recorded migration runs its own later ones on a
    // schema they weren't written for, and a migration below the highest
    // recorded one that never ran is never run.
    const recorded = yield* recordedMigrations;
    const known = (yield* loader).map(([id, name]): MigrationKey => [id, name]);
    const latest = Math.max(0, ...known.map(([id]) => id));
    const highest = Math.max(0, ...recorded.map(([id]) => id));
    if (highest > latest) return yield* new DatabaseTooNewError({ recorded: highest, latest });
    const knownNames = new Map(known);
    const unknown = recorded.filter(([id, name]) => knownNames.get(id) !== name);
    if (unknown.length > 0) return yield* new UnknownMigrationError({ unknown, latest });
    const recordedIds = new Set(recorded.map(([id]) => id));
    const skipped = known
      .filter(([id]) => id < highest && !recordedIds.has(id))
      .toSorted(([a], [b]) => a - b);
    if (skipped.length > 0) {
      return yield* new SkippedMigrationError({ skipped, recorded: highest });
    }

    const pending = known.filter(([id]) => id > highest).toSorted(([a], [b]) => a - b);
    if (pending.length === 0) {
      return { applied: yield* runMigrations, viewsRecreated: yield* syncViews };
    }
    if (options.beforeMigrating !== undefined) yield* options.beforeMigrating(pending);
    // SQLite re-checks every view when a table is renamed, so a migration that
    // rebuilds a table a view reads fails with the views in place. The
    // migrations run with none, and syncViews recreates them after, all in one
    // transaction: a failed migration leaves the views as they were.
    const sql = yield* SqlClient;
    const { applied, viewsRecreated } = yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* dropViews;
        return { applied: yield* runMigrations, viewsRecreated: yield* syncViews };
      }),
    );
    return { applied, viewsRecreated };
  });
};

/**
 * `migrate` over a given set of migrations, keyed `<id>_<name>` as in
 * `./migrations/index.ts`. Exported for a host that runs something before the
 * migrations (`options.beforeMigrating`), and for tests that need a build with
 * more migrations than this one.
 */
export const makeMigrate = <E = never, R = never>(
  record: Record<string, Effect.Effect<void, unknown, SqlClient>>,
  options: MigrateOptions<E, R> = {},
) => makeDatabaseMigrate(record, views, options);

/**
 * Brings a project's database up to date: applies the migrations it hasn't
 * run, then recreates the views if their definitions changed. Safe to run on
 * every open. Refuses, before writing anything, a database a newer build
 * migrated (`DatabaseTooNewError`) and one recording a migration this build
 * doesn't have (`UnknownMigrationError`) or skipping one it has
 * (`SkippedMigrationError`). Works on any SQLite `SqlClient`
 * (node:sqlite, Durable Object).
 */
export const migrate = makeMigrate(migrations);

/** `migrate` as a layer, for a host to run once when it opens a database. */
export const layerMigrate = Layer.effectDiscard(migrate);
