import { Data, Effect, Layer } from "effect";
import * as Migrator from "effect/sql/Migrator";
import { SqlClient } from "effect/sql/SqlClient";
import { migrations } from "./migrations/index.ts";
import { syncViews } from "./views.ts";

/** Where Effect's `Migrator` records the migrations it has run (its default table). */
const migrationsTable = "effect_sql_migrations";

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

/** The highest migration id the database records, 0 before the first migration. */
const recordedMigration = Effect.gen(function* () {
  const sql = yield* SqlClient;
  const [table] = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_schema WHERE type = 'table' AND name = ${migrationsTable}
  `;
  if (table === undefined) return 0;
  const [row] = yield* sql<{ readonly id: number | null }>`
    SELECT MAX(migration_id) AS id FROM ${sql(migrationsTable)}
  `;
  return row?.id ?? 0;
});

/**
 * `migrate` over a given set of migrations, keyed `<id>_<name>` as in
 * `./migrations/index.ts`. Exported for tests that need a build with more
 * migrations than this one.
 */
export const makeMigrate = (record: Record<string, Effect.Effect<void, unknown, SqlClient>>) => {
  const loader = Migrator.fromRecord(record);
  const runMigrations = Migrator.make({})({ loader, table: migrationsTable });
  return Effect.gen(function* () {
    // The Migrator runs only the migrations above the highest recorded id and
    // never compares that id with the ones it has, so without this an older
    // build opens a newer database and syncViews rewrites its views.
    const recorded = yield* recordedMigration;
    const latest = Math.max(0, ...(yield* loader).map(([id]) => id));
    if (recorded > latest) return yield* new DatabaseTooNewError({ recorded, latest });

    const applied = yield* runMigrations;
    const viewsRecreated = yield* syncViews;
    return { applied, viewsRecreated };
  });
};

/**
 * Brings a project's database up to date: applies the migrations it hasn't
 * run, then recreates the views if their definitions changed. Safe to run on
 * every open. Refuses a database a newer build migrated (`DatabaseTooNewError`)
 * before writing anything. Works on any SQLite `SqlClient` (node:sqlite,
 * Durable Object).
 */
export const migrate = makeMigrate(migrations);

/** `migrate` as a layer, for a host to run once when it opens a database. */
export const layerMigrate = Layer.effectDiscard(migrate);
