// A project's snapshot on Durable Object SQLite, through
// @effect/sql-sqlite-do: it reads, loads and refuses as on node:sqlite, and a
// snapshot read in one object loads into another.
import { SqliteClient } from "@effect/sql-sqlite-do";
import { IdCounter, loadSnapshot, migrate, readSnapshot, snapshotState } from "@things/core";
import {
  exerciseSnapshot,
  expectedNextCommentId,
  expectedSnapshot,
  nextCommentId,
  seedSnapshotFixture,
} from "@things/core/testing";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Effect, Layer } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";
import { expect, it } from "vitest";

const inProject = <A, E>(
  name: string,
  program: Effect.Effect<A, E, SqlClient | IdCounter>,
): Promise<A> =>
  runInDurableObject(env.PROJECT.getByName(name), (_instance, state) =>
    Effect.runPromise(
      program.pipe(
        Effect.provide(
          IdCounter.layer.pipe(Layer.provideMerge(SqliteClient.layer({ storage: state.storage }))),
        ),
      ),
    ),
  );

it("reads, refuses and replaces as the shared cases expect", async () => {
  const { snapshot, outcomes, restored } = await inProject(
    "snapshot",
    Effect.andThen(seedSnapshotFixture, exerciseSnapshot),
  );
  expect(outcomes).toEqual(expectedSnapshot);
  expect(restored).toEqual(snapshot);
});

it("copies every row from one object into another, and the ids that come next", async () => {
  const source = await inProject(
    "snapshot-source",
    Effect.andThen(seedSnapshotFixture, readSnapshot),
  );
  const { copy, next } = await inProject(
    "snapshot-copy",
    Effect.gen(function* () {
      yield* migrate;
      yield* loadSnapshot(source);
      return { copy: yield* readSnapshot, next: yield* nextCommentId };
    }),
  );
  expect(copy).toEqual(source);
  expect(snapshotState(copy)).toBe(snapshotState(source));
  // The source handed out the id of a comment since deleted, and so has the copy.
  expect(source.sequences).toContainEqual(["comments", expectedNextCommentId - 1]);
  expect(next).toBe(expectedNextCommentId);
  expect(await inProject("snapshot-source", nextCommentId)).toBe(expectedNextCommentId);
});
