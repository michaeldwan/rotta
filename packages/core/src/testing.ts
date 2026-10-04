// A small graph that reaches every frontier value and every frontier reason,
// shared by the core's tests (node:sqlite) and the workerd test (Durable Object
// SQLite) so both check the views against the same expectations. It writes rows
// directly rather than through the core's operations.
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { contentDigest } from "./contentDigest.ts";
import { IdCounter } from "./IdCounter.ts";
import { actorJson } from "./model/actors.ts";
import { makeMigrate, migrate } from "./schema/migrate.ts";
import { migrations } from "./schema/migrations/index.ts";
import type { ThingId } from "./ThingId.ts";

type Type = "note" | "task" | "plan";
type Status = "open" | "done" | "canceled";
type Verdict = "approved" | "rejected" | "achieved" | "unmet";

interface FixtureThing {
  readonly name: string;
  readonly type: Type;
  readonly status?: Status;
  readonly parent?: string;
  readonly deleted?: boolean;
  /** One goal per entry, stamped with these verdicts in order. */
  readonly goals?: ReadonlyArray<{
    readonly stamps: ReadonlyArray<Verdict>;
    readonly edited?: boolean;
  }>;
}

const things: ReadonlyArray<FixtureThing> = [
  // An approved plan with work under it: a ready task, a blocked task and its
  // blocker, a task behind a note, and finished, deleted and canceled tasks.
  { name: "approved", type: "plan", goals: [{ stamps: ["approved"] }] },
  { name: "ready", type: "task", parent: "approved" },
  { name: "blocked", type: "task", parent: "approved" },
  { name: "blocker", type: "task", parent: "approved" },
  { name: "note", type: "note", parent: "approved" },
  { name: "under-note", type: "task", parent: "note" },
  { name: "finished", type: "task", status: "done", parent: "approved" },
  { name: "gone", type: "task", parent: "approved", deleted: true },
  // A plan blocked by a task elsewhere hands that blocker to its children.
  { name: "gated", type: "plan", goals: [{ stamps: ["approved"] }] },
  { name: "inherits-blocker", type: "task", parent: "gated" },
  // A goalless plan blocks itself and gates its subtree.
  { name: "goalless", type: "plan" },
  { name: "under-goalless", type: "task", parent: "goalless" },
  // An approved plan whose child is a goalless plan.
  { name: "parent-of-unplanned", type: "plan", goals: [{ stamps: ["approved"] }] },
  { name: "unplanned", type: "plan", parent: "parent-of-unplanned" },
  // Goals at each state.
  { name: "declared", type: "plan", goals: [{ stamps: [] }] },
  { name: "rejected", type: "plan", goals: [{ stamps: ["approved", "rejected"] }] },
  { name: "edited", type: "plan", goals: [{ stamps: ["approved"], edited: true }] },
  { name: "unmet-after-approval", type: "plan", goals: [{ stamps: ["approved", "unmet"] }] },
  { name: "unmet-only", type: "plan", goals: [{ stamps: ["unmet"] }] },
  // A plan whose goals are achieved, with an open note left under a done task.
  {
    name: "achieved",
    type: "plan",
    goals: [{ stamps: ["approved", "achieved"] }, { stamps: ["achieved"] }],
  },
  { name: "achieved-task", type: "task", status: "done", parent: "achieved" },
  { name: "leftover", type: "note", parent: "achieved-task" },
  // Status passes through for notes and closed work.
  { name: "loose-note", type: "note" },
  { name: "canceled", type: "task", status: "canceled", parent: "approved" },
];

const blocks: ReadonlyArray<readonly [source: string, target: string]> = [
  ["blocker", "blocked"],
  ["blocker", "gated"],
  ["finished", "ready"], // a finished blocker blocks nothing
];

/** The expected `things_frontier` row for every live fixture thing. */
export const expectedFrontier: Readonly<Record<string, string>> = {
  approved: "blocked",
  ready: "ready",
  blocked: "blocked",
  blocker: "ready",
  note: "open",
  "under-note": "ready",
  finished: "done",
  gated: "blocked",
  "inherits-blocker": "blocked",
  goalless: "blocked",
  "under-goalless": "blocked",
  "parent-of-unplanned": "blocked",
  unplanned: "blocked",
  declared: "blocked",
  rejected: "blocked",
  edited: "blocked",
  "unmet-after-approval": "ready",
  "unmet-only": "blocked",
  achieved: "reviewable",
  "achieved-task": "done",
  leftover: "open",
  "loose-note": "open",
  canceled: "canceled",
};

/**
 * The expected `frontier_reasons` rows as `thing type source`, sorted. A goal
 * source is written `thing/goal-number`.
 */
export const expectedReasons: ReadonlyArray<string> = [
  "approved open_child blocked",
  "approved open_child blocker",
  "approved open_child ready",
  "approved open_child under-note",
  "blocked open_blocker blocker",
  "declared goal_unapproved declared/1",
  "edited goal_unapproved edited/1",
  "gated open_blocker blocker",
  "gated open_child inherits-blocker",
  "goalless no_goals goalless",
  "goalless open_child under-goalless",
  "inherits-blocker ancestor_blocker blocker",
  "parent-of-unplanned unplanned_child unplanned",
  "rejected goal_unapproved rejected/1",
  "under-goalless ancestor_unapproved goalless",
  "unmet-only goal_unapproved unmet-only/1",
  "unplanned no_goals unplanned",
  "achieved open_descendant leftover",
].toSorted();

const now = 1_790_000_000_000;

/** Writes the fixture and returns each thing's id by name. */
export const seedFrontierFixture = Effect.gen(function* () {
  const sql = yield* SqlClient;
  const counter = yield* IdCounter;
  const ids = new Map<string, ThingId>();
  // The fixture records no actor: the frontier reads none.
  const actor = null;

  for (const thing of things) {
    const id = yield* counter.nextThingId;
    ids.set(thing.name, id);
    yield* sql`
      INSERT INTO things (id, type, status, title, created_at, created_by, updated_at, updated_by, deleted_at)
      VALUES (${id}, ${thing.type}, ${thing.status ?? "open"}, ${thing.name}, ${now}, ${actor},
              ${now}, ${actor}, ${thing.deleted ? now : null})
    `;
    for (const [index, goal] of (thing.goals ?? []).entries()) {
      const number = index + 1;
      const outcome = `${thing.name} outcome ${number}`;
      const verification = `${thing.name} verification ${number}`;
      const digest = yield* contentDigest(outcome, verification);
      yield* sql`
        INSERT INTO goals (thing_id, id, outcome, verification, position, content_digest,
                           created_at, created_by, updated_at, updated_by)
        VALUES (${id}, ${number}, ${outcome}, ${verification}, ${number}, ${digest},
                ${now}, ${actor}, ${now}, ${actor})
      `;
      for (const verdict of goal.stamps) {
        yield* sql`
          INSERT INTO stamps (thing_id, goal_id, verdict, bound_digest, created_at, created_by)
          VALUES (${id}, ${number}, ${verdict}, ${digest}, ${now}, ${actor})
        `;
      }
      if (goal.edited) {
        const editedDigest = yield* contentDigest(`${outcome}, edited`, verification);
        yield* sql`
          UPDATE goals SET outcome = ${`${outcome}, edited`}, content_digest = ${editedDigest}
          WHERE thing_id = ${id} AND id = ${number}
        `;
      }
    }
  }

  const edge = (source: string, target: string, type: string) =>
    sql`
      INSERT INTO edges (source_id, target_id, type, created_at, created_by, updated_at, updated_by)
      VALUES (${ids.get(source)!}, ${ids.get(target)!}, ${type}, ${now}, ${actor}, ${now}, ${actor})
    `;
  for (const thing of things) {
    if (thing.parent !== undefined) {
      yield* edge(thing.name, thing.parent, "child_of");
    }
  }
  for (const [source, target] of blocks) {
    yield* edge(source, target, "blocks");
  }
  return ids;
});

/**
 * Reads `things_frontier` and `frontier_reasons` back in the shape of
 * `expectedFrontier` and `expectedReasons`.
 */
export const readFrontier = (ids: ReadonlyMap<string, ThingId>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const names = new Map([...ids].map(([name, id]) => [id as number, name]));
    const name = (id: number) => names.get(id) ?? `#${id}`;

    const frontierRows = yield* sql<{ readonly id: number; readonly frontier: string }>`
      SELECT id, frontier FROM things_frontier
    `;
    const frontier = Object.fromEntries(frontierRows.map((row) => [name(row.id), row.frontier]));

    const reasonRows = yield* sql<{
      readonly thing_id: number;
      readonly type: string;
      readonly source_id: number;
    }>`
      SELECT thing_id, type, source_id FROM frontier_reasons
    `;
    const reasons = reasonRows
      .map((row) => {
        const source =
          row.type === "goal_unapproved"
            ? `${name(row.thing_id)}/${row.source_id}`
            : name(row.source_id);
        return `${name(row.thing_id)} ${row.type} ${source}`;
      })
      .toSorted();

    return { frontier, reasons };
  });

// ---------------------------------------------------------------------------
// Writer values from before the actors table, and what the actors migration
// makes of them: one value in every writer column, of every form a store
// recorded. Shared with the workerd test, so the migration's column swap is
// checked on Durable Object SQLite too.

/**
 * Each writer column's value in the legacy fixture, keyed `table.column`, and
 * the actor (its set parts, or null for none) the migration maps it to.
 */
export const legacyWriters: ReadonlyArray<
  readonly [column: string, value: string | null, actor: Record<string, string> | null]
> = [
  ["things.created_by", "claude-code_2-1-207_agent", { agent: "claude-code" }],
  ["things.updated_by", "md", { user: "md" }],
  ["things.deleted_by", "pi", { agent: "pi" }],
  [
    "properties.updated_by",
    "01krqnn2mjq1pnf4g7xyzgxbwh",
    { session: "01krqnn2mjq1pnf4g7xyzgxbwh" },
  ],
  ["properties.deleted_by", "migration_013", { agent: "migration_013" }],
  ["edges.created_by", "claude-code/2.1.289", { agent: "claude-code" }],
  ["edges.updated_by", "codex", { agent: "codex" }],
  ["edges.deleted_by", "", null],
  ["comments.created_by", "unknown", null],
  ["comments.updated_by", "mdwan", { user: "mdwan" }],
  ["comments.deleted_by", null, null],
  ["goals.created_by", "pi/1.0.0", { agent: "pi" }],
  ["goals.updated_by", "curl/0", { agent: "curl" }],
  ["goals.deleted_by", "md", { user: "md" }],
  ["stamps.created_by", "claude-code/2.1.285", { agent: "claude-code" }],
  ["claims.claimed_by", "claude-code_2-1-283_agent", { agent: "claude-code" }],
];

/** The distinct actors the fixture's values map to: how many actors rows the migration adds. */
export const legacyActorCount = 8;

/**
 * On a fresh database, runs the migrations before the actors table, writes one
 * row to each writer table with the fixture's text values, then runs every
 * migration. Returns each column's actor as read back, in the shape of
 * `legacyWriters`, and how many actors rows there are.
 */
export const migrateLegacyWriters = Effect.gen(function* () {
  const sql = yield* SqlClient;
  const before = Object.fromEntries(
    Object.entries(migrations).filter(([key]) => key < "0004_actors"),
  );
  yield* makeMigrate(before);
  const value = (column: string) => legacyWriters.find(([name]) => name === column)![1];
  const at = now;
  yield* sql`
    INSERT INTO things (id, type, title, created_at, created_by, updated_at, updated_by, deleted_at, deleted_by)
    VALUES (1, 'plan', 'legacy', ${at}, ${value("things.created_by")!}, ${at},
            ${value("things.updated_by")!}, ${at}, ${value("things.deleted_by")})
  `;
  yield* sql`UPDATE counters SET value = 1 WHERE name = 'things'`;
  yield* sql`
    INSERT INTO properties (thing_id, key, value, updated_at, updated_by, deleted_at, deleted_by)
    VALUES (1, 'k', '1', ${at}, ${value("properties.updated_by")!}, ${at}, ${value("properties.deleted_by")})
  `;
  yield* sql`
    INSERT INTO edges (source_id, target_id, type, created_at, created_by, updated_at, updated_by, deleted_at, deleted_by)
    VALUES (1, 1, 'blocks', ${at}, ${value("edges.created_by")!}, ${at}, ${value("edges.updated_by")!},
            ${at}, ${value("edges.deleted_by")})
  `;
  yield* sql`
    INSERT INTO comments (id, thing_id, body, created_at, created_by, updated_at, updated_by, deleted_by)
    VALUES (1, 1, 'said', ${at}, ${value("comments.created_by")!}, ${at}, ${value("comments.updated_by")!},
            ${value("comments.deleted_by")})
  `;
  const digest = yield* contentDigest("outcome", "verification");
  yield* sql`
    INSERT INTO goals (thing_id, id, outcome, verification, position, content_digest,
                       created_at, created_by, updated_at, updated_by, deleted_at, deleted_by)
    VALUES (1, 1, 'outcome', 'verification', 1, ${digest}, ${at}, ${value("goals.created_by")!}, ${at},
            ${value("goals.updated_by")!}, ${at}, ${value("goals.deleted_by")})
  `;
  yield* sql`
    INSERT INTO stamps (thing_id, goal_id, verdict, bound_digest, created_at, created_by)
    VALUES (1, 1, 'approved', ${digest}, ${at}, ${value("stamps.created_by")!})
  `;
  yield* sql`
    INSERT INTO claims (thing_id, token, claimed_at, claimed_by, expires_at)
    VALUES (1, 'claim_00000000000000000000000000', ${at}, ${value("claims.claimed_by")!}, ${at})
  `;

  yield* migrate;

  const actors: Array<readonly [string, Record<string, string> | null]> = [];
  for (const [column] of legacyWriters) {
    const [table, name] = column.split(".") as [string, string];
    const [row] = yield* sql.unsafe<{ readonly actor: string | null }>(
      `SELECT ${actorJson(name)} AS actor FROM ${table}`,
    );
    actors.push([column, row!.actor === null ? null : JSON.parse(row!.actor)]);
  }
  const [count] = yield* sql<{ readonly n: number }>`SELECT count(*) AS n FROM actors`;
  return { actors, count: count!.n };
});
