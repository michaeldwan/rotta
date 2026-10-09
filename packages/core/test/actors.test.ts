// Recording who made a write as parts: the actors table, the migration that
// turned the text writer columns into references to it, and the by-fields as
// objects of the set parts.
import { SqliteClient } from "@effect/sql-sqlite-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { agentOfClient } from "../src/Actor.ts";
import { Caller } from "../src/Caller.ts";
import { Thing } from "../src/dashboard/schema.ts";
import { ClaimHeldError, toRefusal } from "../src/errors.ts";
import { IdCounter } from "../src/IdCounter.ts";
import { legacyActor } from "../src/model/actors.ts";
import { legacyActorCount, legacyWriters, migrateLegacyWriters } from "../src/testing.ts";
import { ShowOutput } from "../src/tools/outputs.ts";
import { author, create, type Json, run, runAs, show, test } from "./helpers.ts";

const actorRows = Effect.gen(function* () {
  const sql = yield* SqlClient;
  return yield* sql<Json>`SELECT user, host, agent, model, session FROM actors ORDER BY id`;
});

describe("legacyActor", () => {
  it("maps each form of text writer value to its part", () => {
    const cases: ReadonlyArray<readonly [string, Json | undefined]> = [
      ["", undefined],
      ["  ", undefined],
      ["unknown", undefined],
      ["claude-code_2-1-207_agent", { agent: "claude-code" }],
      ["claude-code/2.1.289", { agent: "claude-code" }],
      ["pi/1.0.0", { agent: "pi" }],
      ["curl/0", { agent: "curl" }],
      ["pi", { agent: "pi" }],
      ["codex", { agent: "codex" }],
      ["migration", { agent: "migration" }],
      ["migration_013", { agent: "migration_013" }],
      ["01krqnn2mjq1pnf4g7xyzgxbwh", { session: "01krqnn2mjq1pnf4g7xyzgxbwh" }],
      ["md", { user: "md" }],
      ["mdwan", { user: "mdwan" }],
      [" md ", { user: "md" }],
    ];
    for (const [value, actor] of cases) {
      assert.deepStrictEqual(legacyActor(value), actor, JSON.stringify(value));
    }
  });
});

describe("agentOfClient", () => {
  it("names Codex's client codex and every other client by its trimmed name", () => {
    const cases: ReadonlyArray<readonly [string | undefined, string | undefined]> = [
      [undefined, undefined],
      ["", ""],
      ["codex-mcp-client", "codex"],
      [" codex-mcp-client ", "codex"],
      ["claude-code", "claude-code"],
      ["pi", "pi"],
      ["codex", "codex"],
    ];
    for (const [name, agent] of cases) {
      assert.strictEqual(agentOfClient(name), agent, JSON.stringify(name));
    }
  });
});

describe("the actors migration", () => {
  it.effect("turns every writer column's text into the actor it maps to", () =>
    Effect.gen(function* () {
      const { actors, count } = yield* migrateLegacyWriters;
      assert.deepStrictEqual(
        actors,
        legacyWriters.map(([column, , actor]) => [column, actor]),
      );
      assert.strictEqual(count, legacyActorCount);
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("leaves no text column, and the migrated database takes writes as parts", () =>
    Effect.gen(function* () {
      yield* migrateLegacyWriters;
      const sql = yield* SqlClient;
      for (const [column] of legacyWriters) {
        const [table, name] = column.split(".") as [string, string];
        const info = yield* sql.unsafe<{ readonly name: string; readonly type: string }>(
          `SELECT name, type FROM pragma_table_info('${table}') WHERE name = '${name}'`,
        );
        assert.deepStrictEqual(
          info.map((row) => ({ ...row })),
          [{ name, type: "INTEGER" }],
        );
      }
      const [leftover] = yield* sql`SELECT name FROM sqlite_schema WHERE name = 'actor_values'`;
      assert.isUndefined(leftover);

      const created = yield* run("create", { title: "after" });
      const shown = yield* show(created.id as number);
      assert.deepStrictEqual(shown.created_by, author.actor);
      // The fixture's claude-code agent row is reused only for exactly those parts.
      const [agentOnly] = yield* sql<{ readonly n: number }>`
        SELECT count(*) AS n FROM actors WHERE agent = 'claude-code'
      `;
      assert.strictEqual(agentOnly!.n, 2);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(IdCounter.layer, Layer.succeed(Caller, author)).pipe(
          Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
        ),
      ),
    ),
  );
});

describe("recording a write's parts", () => {
  test("one actors row per distinct combination of parts", () =>
    Effect.gen(function* () {
      const a = yield* create("first");
      yield* create("second");
      const laptop = { actor: { user: "md", host: "laptop", agent: "pi", session: "s1" } };
      yield* runAs(laptop, "update", { id: a.id, title: "renamed" });
      yield* runAs(laptop, "add_comment", { id: a.id, body: "said" });
      assert.deepStrictEqual(yield* actorRows, [
        { user: "md", host: "", agent: "claude-code", model: "", session: "test" },
        { user: "md", host: "laptop", agent: "pi", model: "", session: "s1" },
      ]);
    }));

  test("a by-field holds only the set parts, trimmed, and is left out when none is set", () =>
    Effect.gen(function* () {
      const thing = yield* create("thing");
      yield* runAs(
        { actor: { user: " md ", host: "", agent: "claude-code", model: "opus", session: "  " } },
        "update",
        { id: thing.id, title: "renamed" },
      );
      const updated = yield* show(thing.id);
      assert.deepStrictEqual(updated.updated_by, {
        user: "md",
        agent: "claude-code",
        model: "opus",
      });
      assert.deepStrictEqual(Object.keys(updated.updated_by), ["user", "agent", "model"]);

      const nobody = yield* runAs({ actor: { user: " " } }, "create", { title: "anonymous" });
      const shown = yield* show(nobody.id as number);
      assert.notProperty(shown, "created_by");
      assert.notProperty(shown, "updated_by");
      assert.notProperty(shown, "properties");
      const sql = yield* SqlClient;
      const [row] = yield* sql<Json>`
        SELECT created_by, updated_by FROM things WHERE id = ${nobody.id as number}
      `;
      assert.deepStrictEqual({ ...row }, { created_by: null, updated_by: null });
    }));

  test("claims, stamps and comments record the caller's parts", () =>
    Effect.gen(function* () {
      const reviewer = { actor: { user: "md", agent: "pi", model: "sonnet" } };
      const plan = yield* create("plan", {
        goals: [{ outcome: "shipped", verification: "it runs" }],
      });
      yield* runAs(reviewer, "approve_goals", { id: plan.id });
      const comment = yield* runAs(reviewer, "add_comment", { id: plan.id, body: "ok" });
      const [held] = (yield* runAs(reviewer, "claim", { ids: [plan.id] })).items as Array<Json>;
      const shown = yield* show(plan.id);
      assert.deepStrictEqual(shown.goals[0].stamp_actor, reviewer.actor);
      assert.deepStrictEqual(shown.goals[0].created_by, author.actor);
      assert.deepStrictEqual(comment.created_by, reviewer.actor);
      assert.deepStrictEqual(held!.claimed_by, reviewer.actor);
      assert.deepStrictEqual(shown.claim.claimed_by, reviewer.actor);

      const error = yield* Effect.flip(run("claim", { ids: [plan.id] }));
      assert.include(toRefusal(error).message, "claimed by user md, agent pi, model sonnet");
    }));

  test("the tool and dashboard schemas carry a by-field as an object of parts", () =>
    Effect.gen(function* () {
      const thing = yield* create("thing");
      const shown = yield* run("show", { ids: [thing.id] });
      const decoded = Schema.decodeUnknownSync(ShowOutput)(shown);
      assert.deepStrictEqual(decoded.items[0]!.created_by, author.actor);
      const asThing = Schema.decodeUnknownSync(Thing)(shown.items[0]);
      assert.deepStrictEqual(asThing.updated_by, author.actor);
      assert.throws(() =>
        Schema.decodeUnknownSync(Thing)({ ...shown.items[0], created_by: "claude-code/1" }),
      );
    }));
});

describe("ClaimHeldError", () => {
  it("names the holder by its parts", () => {
    const error = new ClaimHeldError({ thing_id: 4, claimed_by: { user: "md", host: "laptop" } });
    assert.strictEqual(error.message, "#4 is already claimed by user md, host laptop");
  });
});
