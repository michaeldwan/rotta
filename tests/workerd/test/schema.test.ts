// The core's migrations and views on Durable Object SQLite, through
// @effect/sql-sqlite-do: they load, and the frontier queries return what they
// return on node:sqlite.
import { SqliteClient } from "@effect/sql-sqlite-do";
import { IdCounter, migrate } from "@things/core";
import {
  expectedFrontier,
  expectedReasons,
  readFrontier,
  seedFrontierFixture,
} from "@things/core/testing";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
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

it("DO SQLite refuses a compound SELECT of more than 5 terms", async () => {
  // The limit the frontier_reasons split works around.
  const terms = (n: number) =>
    Array.from({ length: n }, (_, i) => `SELECT ${i}`).join(" UNION ALL ");
  await runInDurableObject(env.PROJECT.getByName("limit"), (_instance, state) => {
    expect(state.storage.sql.exec(terms(5)).toArray()).toHaveLength(5);
    expect(() => state.storage.sql.exec(terms(6))).toThrow(/too many terms in compound SELECT/);
  });
});

it("runs the migrations once and creates the views", async () => {
  const [first, second] = await inProject("migrate", Effect.all([migrate, migrate]));
  expect(first).toEqual({
    applied: [
      [1, "init"],
      [2, "claim_expiry"],
    ],
    viewsRecreated: true,
  });
  expect(second).toEqual({ applied: [], viewsRecreated: false });
});

it("derives every frontier value and reason", async () => {
  const result = await inProject(
    "frontier",
    Effect.gen(function* () {
      yield* migrate;
      const ids = yield* seedFrontierFixture;
      const all = yield* readFrontier(ids);

      // One thing's reasons, as a detail read asks for them.
      const sql = yield* SqlClient;
      const gated = yield* sql<{ readonly type: string }>`
        SELECT type FROM frontier_reasons WHERE thing_id = ${ids.get("gated")!} ORDER BY type
      `;
      return { ...all, gated: gated.map((row) => row.type) };
    }),
  );
  expect(result.frontier).toEqual(expectedFrontier);
  expect(result.reasons).toEqual(expectedReasons);
  expect(result.gated).toEqual(["open_blocker", "open_child"]);
});
