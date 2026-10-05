// The directory's migrations and operations on Durable Object SQLite, through
// @effect/sql-sqlite-do: each step returns or refuses what it does on
// node:sqlite.
import { SqliteClient } from "@effect/sql-sqlite-do";
import { exerciseDirectory, expectedDirectory } from "@things/core/testing";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Effect } from "effect";
import { expect, it } from "vitest";

it("registers, aliases, resolves and lists as the shared cases expect", async () => {
  const outcomes = await runInDurableObject(
    env.DIRECTORY.getByName("directory"),
    (_instance, state) =>
      Effect.runPromise(
        exerciseDirectory.pipe(Effect.provide(SqliteClient.layer({ storage: state.storage }))),
      ),
  );
  expect(outcomes).toEqual(expectedDirectory);
});
