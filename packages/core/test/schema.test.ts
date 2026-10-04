import { SqliteClient } from "@effect/sql-sqlite-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import * as Migrator from "effect/sql/Migrator";
import { SqlClient } from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { IdCounter } from "../src/IdCounter.ts";
import {
  DatabaseTooNewError,
  makeMigrate,
  migrate,
  SkippedMigrationError,
  UnknownMigrationError,
  type MigrationKey,
} from "../src/schema/migrate.ts";
import { migrations } from "../src/schema/migrations/index.ts";
import { syncViews, views } from "../src/schema/views.ts";
import { layerMemoryDatabase } from "./layer.ts";

describe("migrate", () => {
  it.effect("creates the schema once and then does nothing", () =>
    Effect.gen(function* () {
      const first = yield* migrate;
      assert.deepStrictEqual(first.applied, [
        [1, "init"],
        [2, "claim_expiry"],
        [3, "summaries"],
      ]);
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

  it.effect("gives a claim taken before claims expired a full lease from the migration", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      yield* makeMigrate({ "0001_init": migrations["0001_init"]! });
      yield* sql`INSERT INTO things (id, type, title, created_at, updated_at) VALUES (1, 'task', 'x', 0, 0)`;
      yield* sql`INSERT INTO claims (thing_id, token, claimed_at) VALUES (1, 't', 1000)`;
      yield* TestClock.setTime(5_000_000);
      assert.deepStrictEqual((yield* migrate).applied, [
        [2, "claim_expiry"],
        [3, "summaries"],
      ]);
      assert.deepStrictEqual(yield* sql`SELECT claimed_at, expires_at FROM claims`, [
        { claimed_at: 1000, expires_at: 5_000_000 + 30 * 60 * 1000 },
      ]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("runs a newer build's added migrations on a database an older build migrated", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      yield* migrate;

      const newer = makeMigrate({
        ...migrations,
        "0004_extra": Effect.asVoid(sql`CREATE TABLE extra (id INTEGER PRIMARY KEY) STRICT`),
      });
      const result = yield* newer;
      // The views are dropped for the migration and recreated after it.
      assert.deepStrictEqual(result, { applied: [[4, "extra"]], viewsRecreated: true });
      assert.lengthOf(yield* sql`SELECT name FROM sqlite_schema WHERE name = 'extra'`, 1);
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "runs a migration that rebuilds a table the views read, with no view handling of its own",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        yield* migrate;
        // SQLite re-checks every view on a rename, so with the views in place the
        // rename fails: they read a things table that, mid-rebuild, isn't there.
        const rebuild = Effect.gen(function* () {
          yield* sql`CREATE TABLE things_new AS SELECT * FROM things`;
          yield* sql`DROP TABLE things`;
          yield* sql`ALTER TABLE things_new RENAME TO things`;
        });
        const result = yield* makeMigrate({ ...migrations, "0004_rebuild": rebuild });
        assert.deepStrictEqual(result, { applied: [[4, "rebuild"]], viewsRecreated: true });
        const stored = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_schema WHERE type = 'view' ORDER BY name
      `;
        assert.deepStrictEqual(
          stored.map((row) => row.name),
          views.map((view) => view.name).toSorted(),
        );
        yield* sql`SELECT * FROM frontier_reasons`;
      }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("leaves the views and schema as they were when a pending migration fails", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      yield* migrate;
      const schemaBefore = yield* sql`SELECT type, name, sql FROM sqlite_schema ORDER BY name`;
      const failing = Effect.gen(function* () {
        yield* sql`CREATE TABLE extra (id INTEGER PRIMARY KEY) STRICT`;
        yield* sql`SELECT * FROM no_such_table`;
      });

      // The Migrator reports a failed migration as a defect.
      const exit = yield* Effect.exit(makeMigrate({ ...migrations, "0004_failing": failing }));
      assert.isTrue(Exit.isFailure(exit));
      assert.deepStrictEqual(
        yield* sql`SELECT type, name, sql FROM sqlite_schema ORDER BY name`,
        schemaBefore,
      );
      yield* sql`SELECT * FROM frontier_reasons`;
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses a database a newer build migrated, before writing anything", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      yield* migrate;
      // What a newer build leaves: a migration this build doesn't have, and a
      // view definition it doesn't know.
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (4, 'future')`;
      yield* sql`DROP VIEW frontier_reasons`;
      yield* sql`CREATE VIEW frontier_reasons AS SELECT 1 AS thing_id`;
      const schemaBefore = yield* sql`SELECT type, name, sql FROM sqlite_schema ORDER BY name`;

      const error = yield* Effect.flip(migrate);
      assert.instanceOf(error, DatabaseTooNewError);
      assert.strictEqual(error.recorded, 4);
      assert.strictEqual(error.latest, 3);
      assert.include(error.message, "migration 4");
      assert.include(error.message, "migration 3");

      assert.deepStrictEqual(
        yield* sql`SELECT type, name, sql FROM sqlite_schema ORDER BY name`,
        schemaBefore,
      );
      const recorded = yield* sql<{ readonly migration_id: number }>`
        SELECT migration_id FROM effect_sql_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        recorded.map((row) => row.migration_id),
        [1, 2, 3, 4],
      );
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "refuses a database recording a migration this build doesn't have below its latest, before writing anything",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        yield* migrate;
        // Another build ran a migration 4 this build doesn't have; this build
        // has a 5 of its own, which Effect's Migrator would run on top of it.
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (4, 'elsewhere')`;
        const schemaBefore = yield* sql`SELECT type, name, sql FROM sqlite_schema ORDER BY name`;
        const before: Array<ReadonlyArray<MigrationKey>> = [];
        const build = makeMigrate(
          {
            ...migrations,
            "0005_extra": Effect.asVoid(sql`CREATE TABLE extra (id INTEGER PRIMARY KEY) STRICT`),
          },
          { beforeMigrating: (pending) => Effect.sync(() => before.push(pending)) },
        );

        const error = yield* Effect.flip(build);
        assert.instanceOf(error, UnknownMigrationError);
        assert.deepStrictEqual(error.unknown, [[4, "elsewhere"]]);
        assert.strictEqual(error.latest, 5);
        assert.include(error.message, "migration 4 (elsewhere),");
        assert.include(error.message, "latest migration is 5");

        assert.deepStrictEqual(before, []);
        assert.deepStrictEqual(
          yield* sql`SELECT type, name, sql FROM sqlite_schema ORDER BY name`,
          schemaBefore,
        );
        const recorded = yield* sql<{ readonly migration_id: number }>`
          SELECT migration_id FROM effect_sql_migrations ORDER BY migration_id
        `;
        assert.deepStrictEqual(
          recorded.map((row) => row.migration_id),
          [1, 2, 3, 4],
        );
      }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses a database recording another migration under an id this build has", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      yield* migrate;
      // Two branches each added a migration 4.
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (4, 'elsewhere')`;
      const build = makeMigrate({
        ...migrations,
        "0004_extra": Effect.asVoid(sql`CREATE TABLE extra (id INTEGER PRIMARY KEY) STRICT`),
      });

      const error = yield* Effect.flip(build);
      assert.instanceOf(error, UnknownMigrationError);
      assert.deepStrictEqual(error.unknown, [[4, "elsewhere"]]);
      assert.strictEqual(error.latest, 4);
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses a database that skipped a migration below its highest recorded one", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      yield* migrate;
      // A build with migrations 1 to 3 and 5, and not 4, ran 5.
      yield* sql`CREATE TABLE more (id INTEGER PRIMARY KEY) STRICT`;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (5, 'more')`;
      const before: Array<ReadonlyArray<MigrationKey>> = [];
      const build = makeMigrate(
        {
          ...migrations,
          "0004_extra": Effect.asVoid(sql`CREATE TABLE extra (id INTEGER PRIMARY KEY) STRICT`),
          "0005_more": Effect.asVoid(sql`CREATE TABLE more (id INTEGER PRIMARY KEY) STRICT`),
        },
        { beforeMigrating: (pending) => Effect.sync(() => void before.push(pending)) },
      );

      const error = yield* Effect.flip(build);
      assert.instanceOf(error, SkippedMigrationError);
      assert.deepStrictEqual(error.skipped, [[4, "extra"]]);
      assert.strictEqual(error.recorded, 5);
      assert.include(error.message, "migration 5 but not 4 (extra)");
      assert.deepStrictEqual(before, []);
      const [extra] = yield* sql`SELECT name FROM sqlite_schema WHERE name = 'extra'`;
      assert.isUndefined(extra);
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("runs beforeMigrating with the pending migrations, only when there are some", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const before: Array<ReadonlyArray<MigrationKey>> = [];
      const record = {
        ...migrations,
        "0004_extra": Effect.asVoid(sql`CREATE TABLE extra (id INTEGER PRIMARY KEY) STRICT`),
        "0005_more": Effect.asVoid(sql`CREATE TABLE more (id INTEGER PRIMARY KEY) STRICT`),
      };
      yield* migrate;

      const build = makeMigrate(record, {
        beforeMigrating: (pending) =>
          Effect.gen(function* () {
            before.push(pending);
            // It runs before the first pending migration does.
            assert.lengthOf(yield* sql`SELECT name FROM sqlite_schema WHERE name = 'extra'`, 0);
          }),
      });
      assert.deepStrictEqual((yield* build).applied, [
        [4, "extra"],
        [5, "more"],
      ]);
      yield* build;
      assert.deepStrictEqual(before, [
        [
          [4, "extra"],
          [5, "more"],
        ],
      ]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("migrates nothing when beforeMigrating fails", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      yield* migrate;
      const build = makeMigrate(
        {
          ...migrations,
          "0004_extra": Effect.asVoid(sql`CREATE TABLE extra (id INTEGER PRIMARY KEY) STRICT`),
        },
        { beforeMigrating: () => Effect.fail("no backup") },
      );

      assert.strictEqual(yield* Effect.flip(build), "no backup");
      assert.lengthOf(yield* sql`SELECT name FROM sqlite_schema WHERE name = 'extra'`, 0);
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  );
});

// Why migrate checks the recorded ids itself. If these start failing, Effect's
// Migrator may now refuse on its own and migrate's checks may be redundant.
describe("Effect's Migrator", () => {
  it.effect(
    "runs nothing, and doesn't fail, on a database recording a migration it doesn't have",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        yield* migrate;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (4, 'future')`;

        const applied = yield* Migrator.make({})({ loader: Migrator.fromRecord(migrations) });
        assert.deepStrictEqual(applied, []);
      }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "runs a later migration on a database recording one below it that it doesn't have",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        yield* migrate;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (4, 'elsewhere')`;

        const applied = yield* Migrator.make({})({
          loader: Migrator.fromRecord({
            ...migrations,
            "0005_extra": Effect.asVoid(sql`CREATE TABLE extra (id INTEGER PRIMARY KEY) STRICT`),
          }),
        });
        assert.deepStrictEqual(applied, [[5, "extra"]]);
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
