import { assert, describe, it } from "@effect/vitest";
import { IdCounter, migrate } from "@things/core";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layerProjectDatabase } from "../src/ProjectDatabase.ts";

describe("layerProjectDatabase", () => {
  it.effect("migrates a new file, keeps its rows, and doesn't migrate it again", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "things-db-"))),
        (dir) => Effect.sync(() => rmSync(dir, { recursive: true })),
      );
      const filename = join(dir, "things.db");

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient;
        const id = yield* (yield* IdCounter).nextThingId;
        yield* sql`INSERT INTO things (id, type, title, created_at, updated_at) VALUES (${id}, 'note', 'kept', 0, 0)`;
      }).pipe(Effect.provide(layerProjectDatabase(filename)));

      const reopened = yield* Effect.gen(function* () {
        const sql = yield* SqlClient;
        const again = yield* migrate;
        const titles = yield* sql<{ readonly title: string }>`SELECT title FROM things_live`;
        const [journal] = yield* sql<{ readonly journal_mode: string }>`PRAGMA journal_mode`;
        const [foreignKeys] = yield* sql<{ readonly foreign_keys: number }>`PRAGMA foreign_keys`;
        return { again, titles, journal, foreignKeys };
      }).pipe(Effect.provide(layerProjectDatabase(filename)));

      assert.deepStrictEqual(reopened.again, { applied: [], viewsRecreated: false });
      assert.deepStrictEqual(
        reopened.titles.map((row) => row.title),
        ["kept"],
      );
      assert.strictEqual(reopened.journal?.journal_mode, "wal");
      assert.strictEqual(reopened.foreignKeys?.foreign_keys, 1);
    }),
  );
});
