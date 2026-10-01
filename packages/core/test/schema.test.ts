import { SqliteClient } from "@effect/sql-sqlite-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import * as Migrator from "effect/sql/Migrator";
import { SqlClient } from "effect/sql/SqlClient";
import { IdCounter } from "../src/IdCounter.ts";
import { DatabaseTooNewError, makeMigrate, migrate } from "../src/schema/migrate.ts";
import { migrations } from "../src/schema/migrations/index.ts";
import { syncViews, views } from "../src/schema/views.ts";
import { layerMemoryDatabase } from "./layer.ts";

describe("migrate", () => {
  it.effect("creates the schema once and then does nothing", () =>
    Effect.gen(function* () {
      const first = yield* migrate;
      assert.deepStrictEqual(first.applied, [[1, "init"]]);
      assert.isTrue(first.viewsRecreated);

      const second = yield* migrate;
      assert.deepStrictEqual(second.applied, []);
      assert.isFalse(second.viewsRecreated);

      const sql = yield* SqlClient;
      const stored = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_schema WHERE type = 'view' ORDER BY name
      `;
      assert.deepStrictEqual(
        stored.map((row) => row.name),
        views.map((view) => view.name).toSorted(),
      );
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("runs a newer build's added migrations on a database an older build migrated", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      yield* migrate;

      const newer = makeMigrate({
        ...migrations,
        "0002_extra": Effect.asVoid(sql`CREATE TABLE extra (id INTEGER PRIMARY KEY) STRICT`),
      });
      const result = yield* newer;
      assert.deepStrictEqual(result, { applied: [[2, "extra"]], viewsRecreated: false });
      assert.lengthOf(yield* sql`SELECT name FROM sqlite_schema WHERE name = 'extra'`, 1);
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses a database a newer build migrated, before writing anything", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      yield* migrate;
      // What a newer build leaves: a migration this build doesn't have, and a
      // view definition it doesn't know.
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (2, 'future')`;
      yield* sql`DROP VIEW frontier_reasons`;
      yield* sql`CREATE VIEW frontier_reasons AS SELECT 1 AS thing_id`;
      const schemaBefore = yield* sql`SELECT type, name, sql FROM sqlite_schema ORDER BY name`;

      const error = yield* Effect.flip(migrate);
      assert.instanceOf(error, DatabaseTooNewError);
      assert.strictEqual(error.recorded, 2);
      assert.strictEqual(error.latest, 1);
      assert.include(error.message, "migration 2");
      assert.include(error.message, "migration 1");

      assert.deepStrictEqual(
        yield* sql`SELECT type, name, sql FROM sqlite_schema ORDER BY name`,
        schemaBefore,
      );
      const recorded = yield* sql<{ readonly migration_id: number }>`
        SELECT migration_id FROM effect_sql_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        recorded.map((row) => row.migration_id),
        [1, 2],
      );
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  );
});

// Why migrate checks the recorded id itself. If this starts failing, Effect's
// Migrator may now refuse on its own and migrate's check may be redundant.
describe("Effect's Migrator", () => {
  it.effect(
    "runs nothing, and doesn't fail, on a database recording a migration it doesn't have",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        yield* migrate;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (2, 'future')`;

        const applied = yield* Migrator.make({})({ loader: Migrator.fromRecord(migrations) });
        assert.deepStrictEqual(applied, []);
      }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  );
});

describe("syncViews", () => {
  it.effect("recreates the views when a stored definition differs", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      yield* sql`DROP VIEW frontier_reasons`;
      yield* sql`CREATE VIEW frontier_reasons AS SELECT 1 AS thing_id`;
      yield* sql`CREATE VIEW leftover AS SELECT 1`;

      assert.isTrue(yield* syncViews);
      const stored = yield* sql<{ readonly name: string; readonly sql: string }>`
        SELECT name, sql FROM sqlite_schema WHERE type = 'view'
      `;
      assert.deepStrictEqual(
        new Map(stored.map((row) => [row.name, row.sql])),
        new Map(views.map((view) => [view.name, view.sql])),
      );
      assert.isFalse(yield* syncViews);
    }).pipe(Effect.provide(layerMemoryDatabase())),
  );
});

describe("IdCounter", () => {
  it.effect("counts up and never hands out a number twice", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const counter = yield* IdCounter;
      const insert = Effect.gen(function* () {
        const id = yield* counter.nextThingId;
        yield* sql`
          INSERT INTO things (id, type, title, created_at, updated_at)
          VALUES (${id}, 'note', 'x', 0, 0)
        `;
        return id;
      });

      assert.deepStrictEqual([yield* insert, yield* insert, yield* insert], [1, 2, 3]);
      // Even a row removed outright doesn't give its number back.
      yield* sql`DELETE FROM things WHERE id = 3`;
      assert.strictEqual(yield* insert, 4);
      // A rolled-back insert never used its number.
      yield* sql
        .withTransaction(Effect.andThen(insert, Effect.fail("rollback")))
        .pipe(Effect.ignore);
      assert.strictEqual(yield* insert, 5);
    }).pipe(Effect.provide(layerMemoryDatabase())),
  );
});
