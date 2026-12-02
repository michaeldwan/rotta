// The core's migrations and views on Durable Object SQLite, through
// @effect/sql-sqlite-do: they load, and the frontier queries return what they
// return on node:sqlite.
import { SqliteClient } from "@effect/sql-sqlite-do";
import {
  Caller,
  generateQueuedSummaries,
  IdCounter,
  migrate,
  SummaryGenerationError,
  SummaryGenerator,
  runTool,
  saveSummary,
  summarySource,
  type ThingId,
} from "@things/core";
import { projectActivity } from "@things/core/dashboard";
import {
  expectedFrontier,
  expectedProjectCounts,
  expectedReasons,
  legacyActorCount,
  legacyWriters,
  migrateLegacyWriters,
  readFrontier,
  readListedFrontier,
  seedFrontierFixture,
} from "@things/core/testing";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { expect, it } from "vitest";

const inProject = <A, E>(
  name: string,
  program: Effect.Effect<A, E, SqlClient | IdCounter | Caller>,
): Promise<A> =>
  runInDurableObject(env.PROJECT.getByName(name), (_instance, state) =>
    Effect.runPromise(
      program.pipe(
        Effect.provide(
          Layer.mergeAll(
            IdCounter.layer,
            Layer.succeed(Caller, { actor: { agent: "workerd", session: "test" } }),
          ).pipe(Layer.provideMerge(SqliteClient.layer({ storage: state.storage }))),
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
      [3, "summaries"],
      [4, "actors"],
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

it("reads the dashboard's list and counts as on node:sqlite", async () => {
  const result = await inProject(
    "dashboard",
    Effect.gen(function* () {
      yield* migrate;
      const ids = yield* seedFrontierFixture;
      const listed = yield* readListedFrontier(ids);
      const activity = yield* projectActivity;
      return { ...listed, counts: activity.counts };
    }),
  );
  expect(result.frontier).toEqual(expectedFrontier);
  expect(result.reasons).toEqual(expectedReasons);
  expect(result.counts).toEqual(expectedProjectCounts);
});

it("keeps content digests through writes and queues the summaries they make stale", async () => {
  const result = await inProject(
    "summaries",
    Effect.gen(function* () {
      yield* migrate;
      const sql = yield* SqlClient;
      const queue = Effect.map(
        sql<{ readonly thing_id: number }>`SELECT thing_id FROM summary_queue ORDER BY thing_id`,
        (rows) => rows.map((row) => row.thing_id),
      );
      const tool = (name: Parameters<typeof runTool>[0], args: unknown) =>
        runTool(name, args) as Effect.Effect<{ readonly id: ThingId }, unknown>;

      const home = yield* tool("create", { title: "the plan", body: "why" });
      yield* tool("create", { title: "a step", parent: home.id });
      const note = yield* tool("create", { title: "a note", body: "what" });
      const queued = yield* queue;

      for (const id of [home.id, note.id]) {
        const read = yield* summarySource(id);
        yield* saveSummary(id, "summary text", read!.digest, "test", 0);
      }
      yield* tool("add_comment", { id: home.id, body: "context" });
      const drained = yield* queue;

      yield* tool("update", { id: home.id, body: "why, rewritten" });
      const requeued = yield* queue;

      // A failed generation is recorded, and puts the summary off.
      let calls = 0;
      const failing = (pass: Effect.Effect<unknown, unknown, SummaryGenerator | SqlClient>) =>
        pass.pipe(
          Effect.provideService(SummaryGenerator, {
            name: "test",
            generate: () => {
              calls++;
              return Effect.fail(new SummaryGenerationError({ message: "it failed" }));
            },
          }),
        );
      yield* failing(generateQueuedSummaries(5, 2));
      yield* failing(generateQueuedSummaries(5, 2));
      const attempts = yield* sql`SELECT thing_id, failures, error FROM summary_attempts`;
      return { queued, drained, requeued, calls, attempts };
    }),
  );
  expect(result.queued).toEqual([1, 3]);
  expect(result.drained).toEqual([]);
  expect(result.requeued).toEqual([1]);
  expect(result.calls).toBe(1);
  expect(result.attempts).toEqual([{ thing_id: 1, failures: 1, error: "it failed" }]);
});

it("turns every text writer column into a reference to the actor it maps to", async () => {
  const result = await inProject(
    "actors",
    Effect.gen(function* () {
      const migrated = yield* migrateLegacyWriters;
      const created = yield* runTool("create", { title: "after" }) as Effect.Effect<
        { readonly id: ThingId },
        unknown
      >;
      const shown = yield* runTool("show", { ids: [created.id], fields: ["created_by"] });
      return { ...migrated, createdBy: shown.items[0]?.created_by };
    }),
  );
  expect(result.actors).toEqual(legacyWriters.map(([column, , actor]) => [column, actor]));
  expect(result.count).toBe(legacyActorCount);
  expect(result.createdBy).toEqual({ agent: "workerd", session: "test" });
});
