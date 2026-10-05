// The directory's schema and operations: users, projects and aliases in a
// database of their own.
import { SqliteClient } from "@effect/sql-sqlite-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Directory from "../src/directory/index.ts";
import { migrate, UnknownMigrationError } from "../src/schema/migrate.ts";
import { exerciseDirectory, expectedDirectory } from "../src/testing.ts";

const memory = SqliteClient.layer({ filename: ":memory:" });

describe("directory", () => {
  it.effect("registers, aliases, resolves and lists as the shared cases expect", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* exerciseDirectory, expectedDirectory);
    }).pipe(Effect.provide(memory)),
  );

  it.effect("records when a user, project and alias were added", () =>
    Effect.gen(function* () {
      yield* Directory.migrate;
      yield* TestClock.setTime(1_000);
      yield* Directory.registerUser("md");
      yield* Directory.registerProject("things");
      yield* TestClock.setTime(2_000);
      yield* Directory.addAlias("things", "t");
      yield* Directory.registerProject("things");
      const sql = yield* SqlClient;
      assert.deepStrictEqual(yield* sql`SELECT name, created_at FROM users`, [
        { name: "md", created_at: 1_000 },
      ]);
      assert.deepStrictEqual(yield* sql`SELECT name, created_at FROM projects`, [
        { name: "things", created_at: 1_000 },
      ]);
      assert.deepStrictEqual(yield* sql`SELECT name, created_at FROM aliases`, [
        { name: "t", created_at: 2_000 },
      ]);
    }).pipe(Effect.provide(memory)),
  );

  it.effect("names what it refuses as an alias or a project name", () =>
    Effect.gen(function* () {
      yield* Directory.migrate;
      yield* Directory.registerProject("things");
      const alias = yield* Effect.flip(Directory.addAlias("things", "a+b"));
      assert.include(alias.message, 'alias "a+b" isn\'t usable as an alias');
      const project = yield* Effect.flip(Directory.registerProject("a+b"));
      assert.include(project.message, 'project "a+b" isn\'t usable as a project name');
    }).pipe(Effect.provide(memory)),
  );

  it.effect("refuses a project's database without writing to it", () =>
    Effect.gen(function* () {
      yield* migrate;
      const exit = yield* Effect.exit(Directory.migrate);
      assert.isTrue(Exit.isFailure(exit));
      const sql = yield* SqlClient;
      assert.lengthOf(yield* sql`SELECT name FROM sqlite_schema WHERE name = 'users'`, 0);
    }).pipe(Effect.provide(memory)),
  );

  it.effect("a project's migrate refuses the directory's database", () =>
    Effect.gen(function* () {
      yield* Directory.migrate;
      const error = yield* Effect.flip(migrate);
      assert.instanceOf(error, UnknownMigrationError);
      assert.deepStrictEqual((error as UnknownMigrationError).unknown, [[1, "directory"]]);
    }).pipe(Effect.provide(memory)),
  );
});
