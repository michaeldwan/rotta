// A small graph that reaches every frontier value and every frontier reason,
// shared by the core's tests (node:sqlite) and the workerd test (Durable Object
// SQLite) so both check the views against the same expectations. It writes rows
// directly rather than through the core's operations.
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { contentDigest } from "./contentDigest.ts";
import { thingList } from "./dashboard/list.ts";
import * as Directory from "./directory/index.ts";
import { IdCounter } from "./IdCounter.ts";
import { actorJson } from "./model/actors.ts";
import { makeMigrate, migrate } from "./schema/migrate.ts";
import { migrationKeys, migrations } from "./schema/migrations/index.ts";
import { loadSnapshot, readSnapshot, snapshotState, type Snapshot } from "./snapshot.ts";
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

/**
 * The fixture's counts as `projectActivity` reads them: the plans that need a
 * person (achieved, reviewable; declared, rejected, edited and unmet-only,
 * with unapproved goals; goalless and unplanned, with none), the unclaimed
 * ready things, and the one note with no parent.
 */
export const expectedProjectCounts = {
  needs_you: 7,
  reviewable: 1,
  claimed: 0,
  ready: 4,
  inbox: 1,
};

/**
 * Reads the dashboard's list (`thingList`) back in the shape of
 * `expectedFrontier` and `expectedReasons`: every row's frontier, and its
 * reasons.
 */
export const readListedFrontier = (ids: ReadonlyMap<string, ThingId>) =>
  Effect.gen(function* () {
    const names = new Map([...ids].map(([name, id]) => [id as number, name]));
    const name = (id: number) => names.get(id) ?? `#${id}`;
    const { things } = yield* thingList;
    const frontier = Object.fromEntries(things.map((thing) => [name(thing.id), thing.frontier]));
    const reasons = things
      .flatMap((thing) =>
        (thing.frontier_reasons ?? []).map((reason) => {
          const source =
            reason.type === "goal_unapproved"
              ? `${name(thing.id)}/${reason.thing_id}`
              : name(reason.thing_id);
          return `${name(thing.id)} ${reason.type} ${source}`;
        }),
      )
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

// ---------------------------------------------------------------------------
// The directory's operations, one step after another on a fresh directory
// database, and what each returns or refuses. Shared with the workerd test, so
// the directory behaves the same on Durable Object SQLite.

/**
 * A step's result: `{ ok: value }`, or `{ refused: tag, ...fields }` for a
 * refusal, without its prose `reason`.
 */
const outcome = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.match(effect, {
    onSuccess: (ok): unknown => ({ ok }),
    onFailure: (error): unknown => {
      const {
        _tag,
        reason: _reason,
        ...fields
      } = { ...error } as typeof error & {
        reason?: string;
      };
      return { refused: _tag, ...fields };
    },
  });

const directorySteps: ReadonlyArray<
  readonly [step: string, run: Effect.Effect<unknown, { readonly _tag: string }, SqlClient>]
> = [
  ["migrate", Directory.migrate],
  ["migrate again", Directory.migrate],

  ["register user md", Directory.registerUser("md")],
  ["register user md again", Directory.registerUser("md")],
  ["register an empty user", Directory.registerUser("")],
  [
    "users",
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const rows = yield* sql<{ readonly name: string }>`SELECT name FROM users`;
      return rows.map((row) => row.name);
    }),
  ],

  ["register things", Directory.registerProject("things")],
  ["register things again", Directory.registerProject("things")],
  ["register scratch/demo", Directory.registerProject("scratch/demo")],
  ["register Things, a project in another case", Directory.registerProject("Things")],
  ["register an unusable name", Directory.registerProject("a b")],

  ["alias things as t", Directory.addAlias("things", "t")],
  ["alias t as TT", Directory.addAlias("t", "TT")],
  ["alias things as t again", Directory.addAlias("things", "t")],
  ["alias scratch/demo as T", Directory.addAlias("scratch/demo", "T")],
  ["alias scratch/demo as things", Directory.addAlias("scratch/demo", "things")],
  ["alias things as things", Directory.addAlias("things", "things")],
  ["alias scratch/demo as demo", Directory.addAlias("scratch/demo", "demo")],
  ["alias an unknown project", Directory.addAlias("nope", "x")],
  ["alias Things, a project in another case", Directory.addAlias("Things", "x")],
  ["alias DEMO, an alias in another case", Directory.addAlias("DEMO", "d")],
  ["alias things as an unusable name", Directory.addAlias("things", "-")],
  ["register t, an alias", Directory.registerProject("t")],
  ["register DEMO, an alias in another case", Directory.registerProject("DEMO")],

  ["resolve things", Directory.resolveProject("things")],
  ["resolve t", Directory.resolveProject("t")],
  ["resolve tt, an alias in another case", Directory.resolveProject("tt")],
  ["resolve demo", Directory.resolveProject("demo")],
  ["resolve T, an alias in another case", Directory.resolveProject("T")],
  ["resolve THINGS, a project in another case", Directory.resolveProject("THINGS")],
  ["resolve Scratch/Demo, a project in another case", Directory.resolveProject("Scratch/Demo")],
  ["resolve nope", Directory.resolveProject("nope")],
  ["list", Directory.listProjects],

  ["unalias T, an alias in another case", Directory.removeAlias("T")],
  ["unalias t again", Directory.removeAlias("t")],
  ["unalias things, a project", Directory.removeAlias("things")],
  ["resolve t after unalias", Directory.resolveProject("t")],
  ["register t after unalias", Directory.registerProject("t")],
  ["list after unalias", Directory.listProjects],

  ["unregister tt, an alias", Directory.unregisterProject("tt")],
  [
    "unregister Scratch/Demo, a project in another case, with aliases",
    Directory.unregisterProject("Scratch/Demo"),
  ],
  ["unregister scratch/demo again", Directory.unregisterProject("scratch/demo")],
  ["resolve demo after unregister", Directory.resolveProject("demo")],
  ["alias T as demo after unregister", Directory.addAlias("T", "demo")],
  ["list after unregister", Directory.listProjects],

  ["rename things to Things", Directory.renameProject("things", "Things")],
  ["resolve tt after rename", Directory.resolveProject("tt")],
  ["rename THINGS to other, more than case", Directory.renameProject("THINGS", "other")],
  ["rename tt, an alias", Directory.renameProject("tt", "TT")],
  [
    "databases, several differing only in case",
    Directory.projectDatabases(["things", "new", "THINGS", "Things", "NEW", "t"]),
  ],
  [
    "register databases",
    Effect.map(Directory.registerDatabases(["things", "Demo", "u", "U"]), (result) => ({
      ...result,
      refused: result.refused.map(({ database, error }) => ({ database, refused: error._tag })),
    })),
  ],
  ["resolve tt after registering databases", Directory.resolveProject("tt")],
  ["list after registering databases", Directory.listProjects],
];

/** Runs every directory step in order on a fresh database, and returns each one's outcome. */
export const exerciseDirectory = Effect.gen(function* () {
  const outcomes: Array<readonly [string, unknown]> = [];
  for (const [step, run] of directorySteps) {
    outcomes.push([step, yield* outcome(run)]);
  }
  return outcomes;
});

const taken = (name: string, taken: string, kind: "project" | "alias", project: string) => ({
  refused: "NameTakenError",
  name,
  taken,
  kind,
  project,
});

/** Each directory step's expected outcome, in the shape `exerciseDirectory` returns. */
export const expectedDirectory: ReadonlyArray<readonly [string, unknown]> = [
  ["migrate", { ok: { applied: [[1, "directory"]], viewsRecreated: false } }],
  ["migrate again", { ok: { applied: [], viewsRecreated: false } }],

  ["register user md", { ok: { user: "md", registered: true } }],
  ["register user md again", { ok: { user: "md", registered: false } }],
  ["register an empty user", { refused: "InvalidNameError", kind: "user", name: "" }],
  ["users", { ok: ["md"] }],

  ["register things", { ok: { project: "things", registered: true } }],
  ["register things again", { ok: { project: "things", registered: false } }],
  ["register scratch/demo", { ok: { project: "scratch/demo", registered: true } }],
  ["register Things, a project in another case", { ok: { project: "things", registered: false } }],
  ["register an unusable name", { refused: "InvalidNameError", kind: "project", name: "a b" }],

  ["alias things as t", { ok: { project: "things", alias: "t" } }],
  ["alias t as TT", { ok: { project: "things", alias: "TT" } }],
  ["alias things as t again", taken("t", "t", "alias", "things")],
  ["alias scratch/demo as T", taken("T", "t", "alias", "things")],
  ["alias scratch/demo as things", taken("things", "things", "project", "things")],
  ["alias things as things", taken("things", "things", "project", "things")],
  ["alias scratch/demo as demo", { ok: { project: "scratch/demo", alias: "demo" } }],
  ["alias an unknown project", { refused: "ProjectNotFoundError", name: "nope" }],
  ["alias Things, a project in another case", { ok: { project: "things", alias: "x" } }],
  ["alias DEMO, an alias in another case", { ok: { project: "scratch/demo", alias: "d" } }],
  ["alias things as an unusable name", { refused: "InvalidNameError", kind: "alias", name: "-" }],
  ["register t, an alias", taken("t", "t", "alias", "things")],
  ["register DEMO, an alias in another case", taken("DEMO", "demo", "alias", "scratch/demo")],

  ["resolve things", { ok: "things" }],
  ["resolve t", { ok: "things" }],
  ["resolve tt, an alias in another case", { ok: "things" }],
  ["resolve demo", { ok: "scratch/demo" }],
  ["resolve T, an alias in another case", { ok: "things" }],
  ["resolve THINGS, a project in another case", { ok: "things" }],
  ["resolve Scratch/Demo, a project in another case", { ok: "scratch/demo" }],
  ["resolve nope", { ok: undefined }],
  [
    "list",
    {
      ok: [
        { name: "scratch/demo", aliases: ["d", "demo"] },
        { name: "things", aliases: ["TT", "t", "x"] },
      ],
    },
  ],

  ["unalias T, an alias in another case", { ok: { project: "things", alias: "t" } }],
  ["unalias t again", { refused: "AliasNotFoundError", alias: "t" }],
  ["unalias things, a project", { refused: "AliasNotFoundError", alias: "things" }],
  ["resolve t after unalias", { ok: undefined }],
  ["register t after unalias", { ok: { project: "t", registered: true } }],
  [
    "list after unalias",
    {
      ok: [
        { name: "scratch/demo", aliases: ["d", "demo"] },
        { name: "t", aliases: [] },
        { name: "things", aliases: ["TT", "x"] },
      ],
    },
  ],

  ["unregister tt, an alias", { refused: "ProjectNotFoundError", name: "tt" }],
  [
    "unregister Scratch/Demo, a project in another case, with aliases",
    { ok: { project: "scratch/demo" } },
  ],
  ["unregister scratch/demo again", { refused: "ProjectNotFoundError", name: "scratch/demo" }],
  ["resolve demo after unregister", { ok: undefined }],
  ["alias T as demo after unregister", { ok: { project: "t", alias: "demo" } }],
  [
    "list after unregister",
    {
      ok: [
        { name: "t", aliases: ["demo"] },
        { name: "things", aliases: ["TT", "x"] },
      ],
    },
  ],

  ["rename things to Things", { ok: { from: "things", project: "Things" } }],
  ["resolve tt after rename", { ok: "Things" }],
  [
    "rename THINGS to other, more than case",
    { refused: "InvalidNameError", kind: "project", name: "other" },
  ],
  ["rename tt, an alias", { refused: "ProjectNotFoundError", name: "tt" }],
  [
    "databases, several differing only in case",
    {
      ok: {
        // Things is a project's name exactly; of new and NEW, the first by name.
        databases: ["NEW", "Things", "t"],
        leftOut: [
          { database: "THINGS", kept: "Things" },
          { database: "new", kept: "NEW" },
          { database: "things", kept: "Things" },
        ],
      },
    },
  ],
  [
    "register databases",
    {
      ok: {
        databases: ["Demo", "U", "things"],
        leftOut: [{ database: "u", kept: "U" }],
        renamed: [{ from: "Things", project: "things" }],
        refused: [{ database: "Demo", refused: "NameTakenError" }],
      },
    },
  ],
  ["resolve tt after registering databases", { ok: "things" }],
  [
    "list after registering databases",
    {
      ok: [
        { name: "U", aliases: [] },
        { name: "t", aliases: ["demo"] },
        { name: "things", aliases: ["TT", "x"] },
      ],
    },
  ],
];

// ---------------------------------------------------------------------------
// A project's rows read into a snapshot and loaded again, and what a load
// refuses. Shared with the workerd test, so a snapshot reads and loads the
// same on Durable Object SQLite.

export { migrationKeys };

/**
 * Migrates a fresh database and fills it: the frontier fixture, an actor and
 * two comments of theirs, the newer deleted, so the comments' sequence is
 * above the highest comment id left.
 */
export const seedSnapshotFixture = Effect.gen(function* () {
  const sql = yield* SqlClient;
  yield* migrate;
  yield* seedFrontierFixture;
  yield* sql`INSERT INTO actors (id, user) VALUES (1, 'md')`;
  for (const body of ["a comment", "a comment since deleted"]) {
    yield* sql`
      INSERT INTO comments (thing_id, body, created_at, created_by, updated_at, updated_by)
      VALUES (1, ${body}, ${now}, 1, ${now}, 1)
    `;
  }
  yield* sql`DELETE FROM comments WHERE id = 2`;
});

/** Adds a comment and returns the id SQLite gave it. */
export const nextCommentId = Effect.gen(function* () {
  const sql = yield* SqlClient;
  const [comment] = yield* sql<{ readonly id: number }>`
    INSERT INTO comments (thing_id, created_at, updated_at) VALUES (1, ${now}, ${now}) RETURNING id
  `;
  return comment!.id;
});

/** The id `nextCommentId` returns in the fixture's database, and in a copy of it: 2 was handed out. */
export const expectedNextCommentId = 3;

/**
 * On the database `seedSnapshotFixture` filled: reads its snapshot, tries
 * each load a database refuses, then replaces the rows after a write. Returns
 * the first snapshot, each step's outcome, and the snapshot read once the
 * rows were replaced.
 */
export const exerciseSnapshot = Effect.gen(function* () {
  const sql = yield* SqlClient;
  const snapshot = yield* readSnapshot;
  const state = snapshotState(snapshot);
  const outcomes: Array<readonly [string, ...Array<unknown>]> = [];
  const load = (step: string, loaded: Snapshot, replace?: string) =>
    Effect.gen(function* () {
      const result = yield* Effect.match(loadSnapshot(loaded, replace), {
        onSuccess: (counts): unknown => ({ loaded: counts["things"] }),
        onFailure: (error): unknown =>
          error._tag === "SnapshotRefused"
            ? { refused: error.reason, ...(error.behind ? { behind: error.behind } : {}) }
            : { failed: error._tag },
      });
      // A refusal leaves the rows as they were.
      outcomes.push([step, result, snapshotState(yield* readSnapshot) === state]);
    });
  const withTable = (table: string, data: Snapshot["tables"][string]): Snapshot => ({
    ...snapshot,
    tables: { ...snapshot.tables, [table]: data },
  });
  const [first] = snapshot.migrations;

  yield* load("onto a project with things", snapshot);
  yield* load("a snapshot at fewer migrations", { ...snapshot, migrations: [first!] }, state);
  yield* load(
    "a snapshot at more migrations",
    { ...snapshot, migrations: [...snapshot.migrations, [999, "later"]] },
    state,
  );
  yield* load("a snapshot at other migrations", { ...snapshot, migrations: [[1, "other"]] }, state);
  yield* load(
    "a snapshot with an unknown table",
    withTable("extra", { columns: ["x"], rows: [[1]] }),
    state,
  );
  yield* load(
    "a snapshot whose migrations aren't pairs",
    { ...snapshot, migrations: [1] as never },
    state,
  );
  yield* load(
    "a snapshot whose table has no rows field",
    withTable("things", { columns: ["id"] } as never),
    state,
  );
  // Edges load after things, so the things are already replaced when this fails.
  yield* load(
    "a snapshot whose rows don't load",
    withTable("edges", { columns: ["no_such_column"], rows: [[1]] }),
    state,
  );
  yield* load(
    "a snapshot with no id counter",
    withTable("counters", { columns: ["name", "value"], rows: [] }),
    state,
  );
  yield* load(
    "a snapshot whose id counter is below its things",
    withTable("counters", { columns: ["name", "value"], rows: [["things", 1]] }),
    state,
  );
  yield* load("replacing the state it read", snapshot, state);

  yield* sql`UPDATE things SET title = 'changed since' WHERE id = 1`;
  const changed = snapshotState(yield* readSnapshot);
  outcomes.push(["a write moves the state", changed !== state]);
  yield* load("replacing a state a write has moved on from", snapshot, state);
  outcomes.push([
    "replacing the state the write left",
    yield* Effect.map(loadSnapshot(snapshot, changed), (counts) => counts["things"]),
  ]);
  const restored = yield* readSnapshot;
  outcomes.push(["the next comment id", yield* nextCommentId]);
  return { snapshot, outcomes, restored };
});

/** Each step's expected outcome, in the shape `exerciseSnapshot` returns. */
export const expectedSnapshot: ReadonlyArray<readonly [string, ...Array<unknown>]> = [
  ["onto a project with things", { refused: "has_things" }, true],
  ["a snapshot at fewer migrations", { refused: "migrations_differ", behind: "snapshot" }, true],
  ["a snapshot at more migrations", { refused: "migrations_differ", behind: "destination" }, true],
  ["a snapshot at other migrations", { refused: "migrations_differ", behind: "neither" }, true],
  ["a snapshot with an unknown table", { refused: "unknown_tables" }, true],
  ["a snapshot whose migrations aren't pairs", { refused: "invalid" }, true],
  ["a snapshot whose table has no rows field", { refused: "invalid" }, true],
  ["a snapshot whose rows don't load", { refused: "invalid" }, true],
  ["a snapshot with no id counter", { refused: "invalid" }, true],
  ["a snapshot whose id counter is below its things", { refused: "invalid" }, true],
  ["replacing the state it read", { loaded: things.length }, true],
  ["a write moves the state", true],
  ["replacing a state a write has moved on from", { refused: "changed" }, false],
  ["replacing the state the write left", things.length],
  ["the next comment id", expectedNextCommentId],
];
