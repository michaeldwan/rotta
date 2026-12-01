import { SqliteClient } from "@effect/sql-sqlite-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import {
  loadSnapshot,
  readBackupSnapshot,
  readSnapshot,
  snapshotState,
  validateRestoreSnapshot,
} from "../src/snapshot.ts";
import {
  exerciseSnapshot,
  expectedNextCommentId,
  expectedSnapshot,
  migrationKeys,
  nextCommentId,
  seedSnapshotFixture,
} from "../src/testing.ts";
import { layerMemoryDatabase } from "./layer.ts";

/** The fixture's snapshot, read from a database of its own. */
const fixtureSnapshot = Effect.andThen(seedSnapshotFixture, readSnapshot).pipe(
  Effect.provide(layerMemoryDatabase()),
);

describe("snapshot", () => {
  it.effect("can restore every table discovered at the current project schema", () =>
    Effect.gen(function* () {
      yield* seedSnapshotFixture;
      const backup = yield* readBackupSnapshot;
      const transfer = yield* readSnapshot;
      assert.deepStrictEqual(
        backup,
        transfer,
        "keep the restore table inventory in sync with migrations",
      );
      assert.isUndefined(validateRestoreSnapshot(backup, backup));
      yield* loadSnapshot(backup, snapshotState(backup));
    }).pipe(Effect.provide(layerMemoryDatabase())),
  );

  it.effect("reads, refuses and replaces as the shared cases expect", () =>
    Effect.gen(function* () {
      yield* seedSnapshotFixture;
      const { snapshot, outcomes, restored } = yield* exerciseSnapshot;
      assert.deepStrictEqual(outcomes, expectedSnapshot);
      assert.deepStrictEqual(restored, snapshot);
    }).pipe(Effect.provide(layerMemoryDatabase())),
  );

  it.effect("copies every row into another database, and the ids that come next", () =>
    Effect.gen(function* () {
      const source = yield* fixtureSnapshot;
      assert.deepStrictEqual(source.migrations, migrationKeys);
      // The deleted comment's id was handed out, and stays so.
      assert.deepStrictEqual(source.sequences, [
        ["comments", 2],
        ["stamps", source.tables["stamps"]!.rows.length],
      ]);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient;
        // An actor of things since deleted, which a project with no things can hold.
        yield* sql`INSERT INTO actors (id, user) VALUES (1, 'someone else')`;
        const counts = yield* loadSnapshot(source);
        assert.strictEqual(counts["things"], source.tables["things"]!.rows.length);
        const copy = yield* readSnapshot;
        assert.deepStrictEqual(copy, source);
        assert.strictEqual(snapshotState(copy), snapshotState(source));
        // BLOBs are bytes again, not their JSON form.
        const [goal] = yield* sql<{ readonly kind: string; readonly bytes: number }>`
          SELECT typeof(content_digest) AS kind, length(content_digest) AS bytes FROM goals LIMIT 1
        `;
        assert.deepStrictEqual(goal, { kind: "blob", bytes: 16 });
        assert.strictEqual(yield* nextCommentId, expectedNextCommentId);
      }).pipe(Effect.provide(layerMemoryDatabase()));
    }),
  );

  it.effect("leaves the sequences at the highest ids loaded for a snapshot without them", () =>
    Effect.gen(function* () {
      const { sequences, ...source } = yield* fixtureSnapshot;
      assert.notStrictEqual(snapshotState(source), snapshotState({ ...source, sequences }));
      yield* Effect.gen(function* () {
        yield* loadSnapshot(source);
        assert.strictEqual(yield* nextCommentId, 2);
      }).pipe(Effect.provide(layerMemoryDatabase()));
    }),
  );

  it.effect("gives a state that follows the rows, whatever order the tables come in", () =>
    Effect.gen(function* () {
      const snapshot = yield* fixtureSnapshot;
      const reordered = {
        ...snapshot,
        tables: Object.fromEntries(Object.entries(snapshot.tables).toReversed()),
      };
      assert.strictEqual(snapshotState(reordered), snapshotState(snapshot));
      // As it arrives over HTTP.
      assert.strictEqual(
        snapshotState(JSON.parse(JSON.stringify(snapshot))),
        snapshotState(snapshot),
      );
      assert.match(snapshotState(snapshot), /^[0-9a-f]{64}$/);
    }),
  );

  it.effect("reads only the project tables, whatever else the database has", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const before = yield* readSnapshot;
      yield* sql`CREATE TABLE other (id INTEGER PRIMARY KEY AUTOINCREMENT)`;
      yield* sql`INSERT INTO other DEFAULT VALUES`;
      assert.deepStrictEqual(yield* readSnapshot, before);
    }).pipe(Effect.provide(layerMemoryDatabase())),
  );

  it.effect("reads a database that isn't a project as no migrations and no tables", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      yield* sql`CREATE TABLE other (id INTEGER PRIMARY KEY)`;
      assert.deepStrictEqual(yield* readSnapshot, { migrations: [], sequences: [], tables: {} });
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  );
});
