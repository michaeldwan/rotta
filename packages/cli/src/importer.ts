// `things import <project> --scope <scope>… <backup>`: adds one project's
// things from a Go store backup to the project's database. `<project>` may be
// one of the project's aliases.
//
// The Go store is one database whose rows carry scopes. The import reads a
// backup of it (never the live things.db), takes the live things carrying any
// of the given scopes, plus the unscoped things under them through child_of,
// and adds them to `projects/<project>.db`, creating the project if missing.
// It runs in one transaction on the project's database, so a failure leaves
// the project as it was, and it can run while `things serve` has the project
// open. Imported things get ids from the project's counter, after the things
// already there, and each keeps its old 16-character id as its `thing_oid`
// property. A thing whose old id the project already holds is skipped, so
// rerunning an import only adds what's new. Old ids in prose become `#N`
// (proseIds.ts).
import {
  type ActorId,
  CLAIM_LEASE_MS,
  Directory,
  IdCounter,
  legacyActor,
  mintClaimToken,
  oldIdProperty,
  projectNameError,
  recordActor,
  refreshDigests,
  type ThingId,
} from "@things/core";
import { Clock, Data, Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { basename } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { layerProjectDatabase } from "./ProjectDatabase.ts";
import { rewriteProseIds, type IdLeftAlone, type RewrittenIds } from "./proseIds.ts";
import { listProjects, openDirectory, paths, resolveProjectName } from "./StoreDirectory.ts";

/** An import was refused or failed. The project is left as it was. */
export class ImportError extends Data.TaggedError("ImportError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

// ---------------------------------------------------------------------------
// The snapshot

export interface GoThing {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly status: string;
  readonly type: string;
  readonly subtype: string | null;
  readonly tags: string;
  readonly scopes: ReadonlyArray<string>;
  readonly created_at: number;
  readonly created_by: string;
  readonly updated_at: number;
  readonly updated_by: string;
  readonly deleted_at: number | null;
  readonly deleted_by: string | null;
}

export interface GoProperty {
  readonly thing_id: string;
  readonly key: string;
  readonly value: string;
  readonly updated_at: number;
  readonly updated_by: string;
  readonly deleted_at: number | null;
  readonly deleted_by: string | null;
}

export interface GoEdge {
  readonly source_id: string;
  readonly target_id: string;
  readonly type: string;
  readonly created_at: number;
  readonly created_by: string;
  readonly updated_at: number;
  readonly updated_by: string;
  readonly deleted_at: number | null;
  readonly deleted_by: string | null;
}

export interface GoComment {
  readonly id: string;
  readonly thing_id: string;
  readonly title: string;
  readonly body: string;
  readonly from_status: string | null;
  readonly to_status: string | null;
  readonly created_at: number;
  readonly created_by: string;
  readonly updated_at: number;
  readonly updated_by: string;
  readonly deleted_at: number | null;
}

export interface GoGoal {
  readonly id: string;
  readonly thing_id: string;
  readonly outcome: string;
  readonly verification: string;
  readonly position: number;
  readonly content_digest: Uint8Array;
  readonly created_at: number;
  readonly created_by: string;
  readonly updated_at: number;
  readonly updated_by: string;
  readonly deleted_at: number | null;
}

export interface GoStamp {
  readonly id: string;
  readonly goal_id: string;
  readonly verdict: string;
  readonly description: string;
  readonly actor: string;
  readonly created_at: number;
  readonly write_order: number;
  readonly bound_digest: Uint8Array;
  readonly deleted_at: number | null;
}

export interface GoClaim {
  readonly thing_id: string;
  readonly session: string;
  readonly holder: string;
  readonly claimed_at: number;
  readonly claimed_by: string;
}

/** Every row of a Go store backup the import carries over. */
export interface Snapshot {
  readonly things: ReadonlyArray<GoThing>;
  readonly properties: ReadonlyArray<GoProperty>;
  readonly edges: ReadonlyArray<GoEdge>;
  readonly comments: ReadonlyArray<GoComment>;
  readonly goals: ReadonlyArray<GoGoal>;
  readonly stamps: ReadonlyArray<GoStamp>;
  readonly claims: ReadonlyArray<GoClaim>;
}

/** The columns the import reads from each Go table. */
const goColumns = {
  things: [
    "id",
    "title",
    "body",
    "status",
    "type",
    "subtype",
    "tags",
    "scopes",
    "created_at",
    "created_by",
    "updated_at",
    "updated_by",
    "deleted_at",
    "deleted_by",
  ],
  properties: ["thing_id", "key", "value", "updated_at", "updated_by", "deleted_at", "deleted_by"],
  edges: [
    "source_id",
    "target_id",
    "type",
    "created_at",
    "created_by",
    "updated_at",
    "updated_by",
    "deleted_at",
    "deleted_by",
  ],
  comments: [
    "id",
    "thing_id",
    "title",
    "body",
    "from_status",
    "to_status",
    "created_at",
    "created_by",
    "updated_at",
    "updated_by",
    "deleted_at",
  ],
  goals: [
    "id",
    "thing_id",
    "outcome",
    "verification",
    "position",
    "content_digest",
    "created_at",
    "created_by",
    "updated_at",
    "updated_by",
    "deleted_at",
  ],
  stamps: [
    "id",
    "goal_id",
    "verdict",
    "description",
    "actor",
    "created_at",
    "write_order",
    "bound_digest",
    "deleted_at",
  ],
  claims: ["thing_id", "session", "holder", "claimed_at", "claimed_by"],
} as const;

/**
 * Reads a Go store backup, opened read-only. Refuses a file named `things.db`,
 * the live store's name: the import reads a `things backup` snapshot, so a
 * running Go server never shares the file.
 */
export const readSnapshot = (path: string): Effect.Effect<Snapshot, ImportError> =>
  Effect.try({
    try: () => {
      if (basename(path) === "things.db") {
        throw new ImportError({
          message: `${path} is named like the live Go store; import reads a backup (things backup, or one in ~/.config/things/backups/), never the live things.db`,
        });
      }
      if (!existsSync(path)) throw new ImportError({ message: `no snapshot at ${path}` });
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        const read = <T>(table: keyof typeof goColumns): ReadonlyArray<T> => {
          const present = new Set(
            (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map(
              (row) => row.name,
            ),
          );
          const missing = goColumns[table].filter((column) => !present.has(column));
          if (missing.length > 0) {
            throw new ImportError({
              message: `${path} isn't a Go things store backup: table ${table} lacks ${missing.join(", ")}`,
            });
          }
          const columns = goColumns[table].map((column) => `"${column}"`).join(", ");
          return db
            .prepare(`SELECT ${columns} FROM "${table}"`)
            .all() as unknown as ReadonlyArray<T>;
        };
        const things = read<Omit<GoThing, "scopes"> & { readonly scopes: string }>("things").map(
          (row): GoThing => ({ ...row, scopes: JSON.parse(row.scopes) as Array<string> }),
        );
        return {
          things,
          properties: read<GoProperty>("properties"),
          edges: read<GoEdge>("edges"),
          comments: read<GoComment>("comments"),
          goals: read<GoGoal>("goals"),
          stamps: read<GoStamp>("stamps"),
          claims: read<GoClaim>("claims"),
        };
      } finally {
        db.close();
      }
    },
    catch: (cause) =>
      cause instanceof ImportError
        ? cause
        : new ImportError({ message: `read snapshot ${path}: ${String(cause)}`, cause }),
  });

// ---------------------------------------------------------------------------
// Selecting things

/** Each old thing id's children over child_of edges that aren't soft-deleted. */
const childOfChildren = (snapshot: Snapshot) => {
  const children = new Map<string, Array<string>>();
  for (const edge of snapshot.edges) {
    if (edge.type !== "child_of" || edge.deleted_at !== null) continue;
    const list = children.get(edge.target_id) ?? [];
    list.push(edge.source_id);
    children.set(edge.target_id, list);
  }
  return children;
};

/**
 * The old ids of the things an import of `scopes` takes: every live thing
 * carrying any of them, and every live thing with no scope under one of those
 * through child_of edges that aren't soft-deleted (through unscoped things
 * only). A thing whose scopes also name another project is taken all the same.
 */
export const selectThings = (
  snapshot: Snapshot,
  scopes: ReadonlyArray<string>,
): ReadonlySet<string> => {
  const wanted = new Set(scopes);
  const live = new Map(
    snapshot.things.filter((thing) => thing.deleted_at === null).map((thing) => [thing.id, thing]),
  );
  const selected = new Set<string>();
  const queue: Array<string> = [];
  for (const thing of live.values()) {
    if (thing.scopes.some((scope) => wanted.has(scope))) {
      selected.add(thing.id);
      queue.push(thing.id);
    }
  }
  const children = childOfChildren(snapshot);
  while (queue.length > 0) {
    for (const child of children.get(queue.pop()!) ?? []) {
      const thing = live.get(child);
      if (thing === undefined || thing.scopes.length > 0 || selected.has(child)) continue;
      selected.add(child);
      queue.push(child);
    }
  }
  return selected;
};

// ---------------------------------------------------------------------------
// Planning the rows

/** A thing the project already holds under an old id, from an earlier import. */
export interface ImportedThing {
  readonly id: number;
  readonly deleted: boolean;
}

/**
 * The project's things by old id (lowercase), from their `thing_oid`
 * properties, deleted things and removed properties included: a thing deleted
 * since it was imported isn't imported again. When two things hold the same
 * old id, a live one wins, then the lower id.
 */
export const readImported = Effect.gen(function* () {
  const sql = yield* SqlClient;
  const rows = yield* sql<{
    readonly id: number;
    readonly old_id: string;
    readonly deleted: number;
  }>`
    SELECT p.thing_id AS id, json_extract(p.value, '$') AS old_id,
      t.deleted_at IS NOT NULL AS deleted
    FROM properties p JOIN things t ON t.id = p.thing_id
    WHERE p.key = ${oldIdProperty} AND json_type(p.value) = 'text'
    ORDER BY deleted, p.thing_id
  `;
  const imported = new Map<string, ImportedThing>();
  for (const row of rows) {
    const old = row.old_id.toLowerCase();
    if (!imported.has(old)) imported.set(old, { id: row.id, deleted: row.deleted !== 0 });
  }
  return imported as ReadonlyMap<string, ImportedThing>;
});

const byTime =
  <T extends { readonly created_at: number; readonly id: string }>() =>
  (a: T, b: T) =>
    a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** The selected things the project doesn't hold yet, oldest first: the order they get ids in. */
export const freshThings = (
  snapshot: Snapshot,
  selected: ReadonlySet<string>,
  imported: ReadonlyMap<string, ImportedThing>,
): ReadonlyArray<GoThing> =>
  snapshot.things
    .filter((thing) => selected.has(thing.id) && !imported.has(thing.id))
    .toSorted(byTime<GoThing>());

/** The rows an import adds to the project, with integer ids. */
export interface ProjectRows {
  readonly things: ReadonlyArray<{ readonly id: number; readonly row: GoThing }>;
  readonly properties: ReadonlyArray<GoProperty & { readonly id: number }>;
  readonly edges: ReadonlyArray<GoEdge & { readonly source: number; readonly target: number }>;
  readonly comments: ReadonlyArray<GoComment & { readonly thing: number }>;
  readonly goals: ReadonlyArray<GoGoal & { readonly thing: number; readonly number: number }>;
  readonly stamps: ReadonlyArray<GoStamp & { readonly thing: number; readonly number: number }>;
  readonly claims: ReadonlyArray<GoClaim & { readonly thing: number }>;
}

/** A selected thing the import skips because the project already holds its old id. */
export interface SkippedThing {
  readonly old_id: string;
  readonly id: number;
  readonly title: string;
}

/**
 * An edge of an imported thing that the import drops because its other end,
 * `outside`, isn't in the project after the import: not selected, deleted in
 * the Go store, or deleted in the project since an earlier import.
 */
export interface DroppedEdge {
  readonly type: string;
  readonly source: string;
  readonly target: string;
  readonly outside: string;
  /** The edge was already soft-deleted in the Go store. */
  readonly deleted: boolean;
}

/**
 * A Go property the import leaves out because its key is `thing_oid`, the
 * property the import keeps the thing's old id in.
 */
export interface SkippedProperty {
  readonly old_id: string;
  readonly id: number;
  readonly key: string;
  readonly value: string;
  readonly deleted: boolean;
}

export interface ImportPlan {
  readonly rows: ProjectRows;
  readonly skipped: ReadonlyArray<SkippedThing>;
  readonly dropped: ReadonlyArray<DroppedEdge>;
  readonly skippedProperties: ReadonlyArray<SkippedProperty>;
  /**
   * Every old id the project holds after the import, to its thing's id:
   * deleted things included, since a deleted thing keeps its number.
   */
  readonly named: ReadonlyMap<string, number>;
}

/**
 * Plans adding the selected things to a project that already holds
 * `imported`. `ids` are the ids the fresh things (`freshThings`) get, in
 * order. Of the selected things:
 *
 * - one the project holds is skipped, and edges and prose naming it resolve to
 *   the thing already there;
 * - a fresh thing's goals are numbered from 1: its live goals by position, then
 *   its deleted goals by creation;
 * - stamps are inserted oldest first in Go's order (created_at, write_order,
 *   id), since the TS schema takes a goal's latest stamp as the highest id;
 * - comments are inserted oldest first, so their ids count up in time;
 * - property values are re-encoded as JSON.stringify writes them, the text the
 *   properties filter compares.
 *
 * An edge with a fresh end is kept when its other end is fresh or a live
 * thing the project holds; otherwise it is dropped. Edges between things the
 * project already held aren't touched.
 */
export const planImport = (
  snapshot: Snapshot,
  selected: ReadonlySet<string>,
  imported: ReadonlyMap<string, ImportedThing>,
  ids: ReadonlyArray<number>,
): ImportPlan => {
  const fresh = freshThings(snapshot, selected, imported);
  if (fresh.length !== ids.length) {
    throw new Error(`planImport: ${fresh.length} fresh things but ${ids.length} ids`);
  }
  const things = fresh.map((row, i) => ({ id: ids[i]!, row }));
  const newId = new Map(things.map(({ id, row }) => [row.id, id]));
  const isFresh = (old: string) => newId.has(old);

  const named = new Map<string, number>();
  const live = new Map<string, number>();
  for (const [old, thing] of imported) {
    named.set(old, thing.id);
    if (!thing.deleted) live.set(old, thing.id);
  }
  for (const [old, id] of newId) {
    named.set(old, id);
    live.set(old, id);
  }

  const skipped = snapshot.things
    .filter((thing) => selected.has(thing.id) && imported.has(thing.id))
    .toSorted(byTime<GoThing>())
    .map((thing) => ({ old_id: thing.id, id: imported.get(thing.id)!.id, title: thing.title }));

  // Goal numbers: live goals by position, then deleted ones by creation.
  const goalNumber = new Map<string, { thing: string; number: number }>();
  const goalsByThing = new Map<string, Array<GoGoal>>();
  for (const goal of snapshot.goals) {
    if (!isFresh(goal.thing_id)) continue;
    const list = goalsByThing.get(goal.thing_id) ?? [];
    list.push(goal);
    goalsByThing.set(goal.thing_id, list);
  }
  for (const [thing, goals] of goalsByThing) {
    const liveGoals = goals
      .filter((goal) => goal.deleted_at === null)
      .toSorted((a, b) => a.position - b.position || byTime<GoGoal>()(a, b));
    const deleted = goals.filter((goal) => goal.deleted_at !== null).toSorted(byTime<GoGoal>());
    [...liveGoals, ...deleted].forEach((goal, index) =>
      goalNumber.set(goal.id, { thing, number: index + 1 }),
    );
  }

  const properties: Array<GoProperty & { id: number }> = [];
  const skippedProperties: Array<SkippedProperty> = [];
  for (const property of snapshot.properties) {
    if (!isFresh(property.thing_id)) continue;
    const id = newId.get(property.thing_id)!;
    if (property.key === oldIdProperty) {
      skippedProperties.push({
        old_id: property.thing_id,
        id,
        key: property.key,
        value: property.value,
        deleted: property.deleted_at !== null,
      });
      continue;
    }
    properties.push({ ...property, value: JSON.stringify(JSON.parse(property.value)), id });
  }

  const edges: Array<GoEdge & { source: number; target: number }> = [];
  const dropped: Array<DroppedEdge> = [];
  const edgeKey = (edge: GoEdge) => `${edge.source_id} ${edge.target_id} ${edge.type}`;
  for (const edge of snapshot.edges.toSorted((a, b) => (edgeKey(a) < edgeKey(b) ? -1 : 1))) {
    if (!isFresh(edge.source_id) && !isFresh(edge.target_id)) continue;
    const source = live.get(edge.source_id);
    const target = live.get(edge.target_id);
    if (source === undefined || target === undefined) {
      dropped.push({
        type: edge.type,
        source: edge.source_id,
        target: edge.target_id,
        outside: source === undefined ? edge.source_id : edge.target_id,
        deleted: edge.deleted_at !== null,
      });
      continue;
    }
    edges.push({ ...edge, source, target });
  }

  const comments = snapshot.comments
    .filter((comment) => isFresh(comment.thing_id))
    .toSorted(byTime<GoComment>())
    .map((comment) => ({ ...comment, thing: newId.get(comment.thing_id)! }));
  const goals = snapshot.goals
    .filter((goal) => isFresh(goal.thing_id))
    .map((goal) => ({
      ...goal,
      thing: newId.get(goal.thing_id)!,
      number: goalNumber.get(goal.id)!.number,
    }))
    .toSorted((a, b) => a.thing - b.thing || a.number - b.number);
  const stampOrder = (a: GoStamp, b: GoStamp) =>
    a.created_at - b.created_at ||
    a.write_order - b.write_order ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const stamps = snapshot.stamps
    .filter((stamp) => goalNumber.has(stamp.goal_id))
    .toSorted(stampOrder)
    .map((stamp) => {
      const goal = goalNumber.get(stamp.goal_id)!;
      return { ...stamp, thing: newId.get(goal.thing)!, number: goal.number };
    });
  const claims = snapshot.claims
    .filter((claim) => isFresh(claim.thing_id))
    .map((claim) => ({ ...claim, thing: newId.get(claim.thing_id)! }));

  return {
    rows: { things, properties, edges, comments, goals, stamps, claims },
    skipped,
    dropped,
    skippedProperties,
    named,
  };
};

/**
 * The snapshot's child_of cycles over edges that aren't soft-deleted, each
 * as its members' old ids, sorted: each group of things that reach one
 * another through child_of, and each thing with a child_of edge to itself.
 * `link` refuses a cycle, but older data can carry one; the import copies the
 * edges as they are.
 */
export const childOfCycles = (snapshot: Snapshot): ReadonlyArray<ReadonlyArray<string>> => {
  const parents = new Map<string, Array<string>>();
  for (const edge of snapshot.edges) {
    if (edge.type !== "child_of" || edge.deleted_at !== null) continue;
    const list = parents.get(edge.source_id) ?? [];
    list.push(edge.target_id);
    parents.set(edge.source_id, list);
  }
  // Tarjan's strongly connected components, iterative so a long child_of
  // chain can't overflow the stack.
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: Array<string> = [];
  const components: Array<Array<string>> = [];
  let next = 0;
  for (const start of [...parents.keys()].toSorted()) {
    if (index.has(start)) continue;
    const frames: Array<{ id: string; edge: number }> = [{ id: start, edge: 0 }];
    index.set(start, next);
    low.set(start, next++);
    stack.push(start);
    onStack.add(start);
    while (frames.length > 0) {
      const frame = frames.at(-1)!;
      const targets = parents.get(frame.id) ?? [];
      if (frame.edge < targets.length) {
        const target = targets[frame.edge++]!;
        if (!index.has(target)) {
          index.set(target, next);
          low.set(target, next++);
          stack.push(target);
          onStack.add(target);
          frames.push({ id: target, edge: 0 });
        } else if (onStack.has(target)) {
          low.set(frame.id, Math.min(low.get(frame.id)!, index.get(target)!));
        }
        continue;
      }
      frames.pop();
      const caller = frames.at(-1);
      if (caller !== undefined) {
        low.set(caller.id, Math.min(low.get(caller.id)!, low.get(frame.id)!));
      }
      if (low.get(frame.id) !== index.get(frame.id)) continue;
      const component: Array<string> = [];
      for (;;) {
        const member = stack.pop()!;
        onStack.delete(member);
        component.push(member);
        if (member === frame.id) break;
      }
      if (component.length > 1 || targets.includes(frame.id)) components.push(component);
    }
  }
  return components
    .map((component) => component.toSorted())
    .toSorted((a, b) => (a[0]! < b[0]! ? -1 : 1));
};

// ---------------------------------------------------------------------------
// Writing

const claimToken = /^claim_[0-9a-hjkmnp-tv-z]{26}$/;

/**
 * Inserts the planned rows. The things' ids are already taken from the
 * counter. Each Go writer value becomes the actors row legacyActor maps it
 * to, as the actors migration did for the values already in a project.
 */
const insertRows = (rows: ProjectRows) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const actors = new Map<string, ActorId>();
    const actor = (value: string | null) =>
      Effect.gen(function* () {
        if (value === null) return null;
        const known = actors.get(value);
        if (known !== undefined) return known;
        const id = yield* recordActor(legacyActor(value) ?? {});
        actors.set(value, id);
        return id;
      });
    const insert =
      (table: string, columns: ReadonlyArray<string>) => (values: ReadonlyArray<unknown>) =>
        sql.unsafe(
          `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
          values,
        );
    const thing = insert("things", [
      "id",
      "type",
      "status",
      "title",
      "body",
      "subtype",
      "tags",
      "created_at",
      "created_by",
      "updated_at",
      "updated_by",
    ]);
    for (const { id, row } of rows.things) {
      yield* thing([
        id,
        row.type,
        row.status,
        row.title,
        row.body,
        row.subtype,
        row.tags,
        row.created_at,
        yield* actor(row.created_by),
        row.updated_at,
        yield* actor(row.updated_by),
      ]);
    }
    const property = insert("properties", [
      "thing_id",
      "key",
      "value",
      "updated_at",
      "updated_by",
      "deleted_at",
      "deleted_by",
    ]);
    for (const p of rows.properties) {
      yield* property([
        p.id,
        p.key,
        p.value,
        p.updated_at,
        yield* actor(p.updated_by),
        p.deleted_at,
        yield* actor(p.deleted_by),
      ]);
    }
    // Each thing's old id, as a property set when the thing was created.
    for (const { id, row } of rows.things) {
      yield* property([
        id,
        oldIdProperty,
        JSON.stringify(row.id),
        row.created_at,
        yield* actor(row.created_by),
        null,
        null,
      ]);
    }
    const edge = insert("edges", [
      "source_id",
      "target_id",
      "type",
      "created_at",
      "created_by",
      "updated_at",
      "updated_by",
      "deleted_at",
      "deleted_by",
    ]);
    for (const e of rows.edges) {
      yield* edge([
        e.source,
        e.target,
        e.type,
        e.created_at,
        yield* actor(e.created_by),
        e.updated_at,
        yield* actor(e.updated_by),
        e.deleted_at,
        yield* actor(e.deleted_by),
      ]);
    }
    const comment = insert("comments", [
      "thing_id",
      "title",
      "body",
      "from_status",
      "to_status",
      "created_at",
      "created_by",
      "updated_at",
      "updated_by",
      "deleted_at",
    ]);
    for (const c of rows.comments) {
      yield* comment([
        c.thing,
        c.title,
        c.body,
        c.from_status,
        c.to_status,
        c.created_at,
        yield* actor(c.created_by),
        c.updated_at,
        yield* actor(c.updated_by),
        c.deleted_at,
      ]);
    }
    const goal = insert("goals", [
      "thing_id",
      "id",
      "outcome",
      "verification",
      "position",
      "content_digest",
      "created_at",
      "created_by",
      "updated_at",
      "updated_by",
      "deleted_at",
    ]);
    for (const g of rows.goals) {
      yield* goal([
        g.thing,
        g.number,
        g.outcome,
        g.verification,
        g.position,
        g.content_digest,
        g.created_at,
        yield* actor(g.created_by),
        g.updated_at,
        yield* actor(g.updated_by),
        g.deleted_at,
      ]);
    }
    const stamp = insert("stamps", [
      "thing_id",
      "goal_id",
      "verdict",
      "description",
      "bound_digest",
      "created_at",
      "created_by",
      "deleted_at",
    ]);
    for (const s of rows.stamps) {
      yield* stamp([
        s.thing,
        s.number,
        s.verdict,
        s.description,
        s.bound_digest,
        s.created_at,
        yield* actor(s.actor),
        s.deleted_at,
      ]);
    }
    const claim = insert("claims", ["thing_id", "token", "claimed_at", "claimed_by", "expires_at"]);
    // Go's claims never expired: each gets a full lease from the import, as
    // the migration that added expiry gave the claims it found.
    const expiresAt = (yield* Clock.currentTimeMillis) + CLAIM_LEASE_MS;
    for (const c of rows.claims) {
      // A Go MCP claim's holder is a token of the same form, so its holder can
      // still release it; a CLI session's holder isn't, and gets a fresh one.
      yield* claim([
        c.thing,
        claimToken.test(c.holder) ? c.holder : mintClaimToken(),
        c.claimed_at,
        yield* actor(c.claimed_by),
        expiresAt,
      ]);
    }
  });

/**
 * A failure's message with the messages of what caused it, such as an SQL
 * error's reason and the SQLite error under it.
 */
const describeCause = (cause: unknown): string => {
  const messages: Array<string> = [];
  let next: unknown = cause;
  for (let depth = 0; typeof next === "object" && next !== null && depth < 5; depth++) {
    const { message } = next as { readonly message?: unknown };
    if (typeof message === "string" && message !== "" && !messages.includes(message)) {
      messages.push(message);
    }
    const { reason, cause: inner } = next as {
      readonly reason?: unknown;
      readonly cause?: unknown;
    };
    next = reason ?? inner;
  }
  return messages.length > 0 ? messages.join(": ") : String(cause);
};

/** The line `import` prints for the project. */
export interface ProjectSummary {
  readonly project: string;
  readonly database: string;
  /** Whether the import created the project's database. */
  readonly created: boolean;
  /** Each scope given, with how many live things in the backup carry it. */
  readonly scopes: Readonly<Record<string, number>>;
  /** Things added, and selected things skipped because the project already held them. */
  readonly things: number;
  readonly skipped: number;
  readonly properties: number;
  readonly edges: number;
  readonly comments: number;
  readonly goals: number;
  readonly stamps: number;
  readonly claims: number;
}

/** A member of a child_of cycle: its old id, and its id in the project when it's there. */
export interface CycleMember {
  readonly old_id: string;
  readonly id: number | null;
  readonly title: string;
}

export interface ImportResult {
  readonly project: ProjectSummary;
  readonly skipped: ReadonlyArray<SkippedThing>;
  readonly skippedProperties: ReadonlyArray<SkippedProperty>;
  readonly dropped: ReadonlyArray<DroppedEdge>;
  readonly rewrittenIds: RewrittenIds;
  readonly idsLeftAlone: ReadonlyArray<IdLeftAlone>;
  /** The backup's child_of cycles that take in a thing this import added. */
  readonly cycles: ReadonlyArray<{ readonly things: ReadonlyArray<CycleMember> }>;
}

/**
 * Adds the things `scopes` select from the backup at `snapshot` to `project`,
 * or the project it's an alias of, in the store `dir`, creating, registering
 * and migrating the project's database if missing. Reads the project's old
 * ids, takes ids from its counter, and writes every row in one transaction, so
 * a failure leaves the project as it was (a database the import created is
 * removed again, and unregistered).
 */
export const importProject = (options: {
  readonly dir: string;
  readonly project: string;
  readonly scopes: ReadonlyArray<string>;
  readonly snapshot: string;
}) =>
  Effect.gen(function* () {
    const { dir, scopes } = options;
    const invalid = projectNameError(options.project);
    if (invalid !== undefined) return yield* new ImportError({ message: invalid });
    if (scopes.length === 0) {
      return yield* new ImportError({ message: "import needs at least one --scope" });
    }
    const snapshot = yield* readSnapshot(options.snapshot);
    const selected = selectThings(snapshot, scopes);

    // An alias, or a name in another case, names its project, so the things
    // go there; the project line names it by its own name, its database's.
    const project = yield* resolveProjectName(dir, options.project).pipe(
      Effect.mapError(
        (cause) =>
          new ImportError({
            message: `look up ${options.project} in ${paths(dir).directory}: ${describeCause(cause)}`,
            cause,
          }),
      ),
    );
    // The project's own file, by exact name: on a case-insensitive
    // filesystem, asking whether `Alpha.db` exists finds `alpha.db`.
    const projects = yield* listProjects(dir).pipe(
      Effect.mapError((cause) => new ImportError({ message: cause.message, cause })),
    );
    const database = paths(dir).database(project);
    const created = !projects.includes(project);
    yield* Effect.try({
      try: () => mkdirSync(paths(dir).projects, { recursive: true }),
      catch: (cause) =>
        new ImportError({ message: `create ${paths(dir).projects}: ${String(cause)}`, cause }),
    });
    // A new project is registered in the directory before its database is
    // created, as the server registers one, so a name the directory refuses
    // (an alias, ignoring case) gets no database. A failed import removes the
    // registration.
    const onDirectory = <A, E>(operation: Effect.Effect<A, E, SqlClient>) =>
      Effect.scoped(Effect.flatMap(openDirectory(dir), (directory) => directory(operation)));
    const registered = created
      ? (yield* onDirectory(Directory.registerProject(project)).pipe(
          Effect.mapError(
            (cause) =>
              new ImportError({
                message: `register ${project} in ${paths(dir).directory}: ${describeCause(cause)}`,
                cause,
              }),
          ),
        )).registered
      : false;

    const write = Effect.gen(function* () {
      const sql = yield* SqlClient;
      const counter = yield* IdCounter;
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const imported = yield* readImported;
          const fresh = freshThings(snapshot, selected, imported);
          const ids: Array<ThingId> = [];
          for (const _ of fresh) ids.push(yield* counter.nextThingId);
          const plan = planImport(snapshot, selected, imported, ids);
          const prose = rewriteProseIds(snapshot, plan.rows, plan.named);
          yield* insertRows(prose.rows);
          // The rows go in as they are, not through the write tools, so their
          // content digests are computed here.
          yield* refreshDigests(prose.rows.things.map((thing) => thing.id as ThingId));
          return { plan, prose };
        }),
      );
    });

    const { plan, prose } = yield* write.pipe(
      Effect.provide(layerProjectDatabase(database, paths(dir).backups(project))),
      Effect.mapError((cause) =>
        cause instanceof ImportError
          ? cause
          : new ImportError({ message: `import into ${database}: ${describeCause(cause)}`, cause }),
      ),
      Effect.onError(() =>
        Effect.gen(function* () {
          if (!created) return;
          yield* Effect.sync(() => {
            for (const suffix of ["", "-wal", "-shm"]) {
              rmSync(`${database}${suffix}`, { force: true });
            }
          });
          // After the files go, so opening the directory doesn't register
          // the database again. If this fails, the project stays registered.
          if (registered) {
            yield* onDirectory(Directory.unregisterProject(project)).pipe(Effect.ignore);
          }
        }),
      ),
    );

    const titles = new Map(snapshot.things.map((thing) => [thing.id, thing.title]));
    const added = new Set(plan.rows.things.map(({ row }) => row.id));
    const live = snapshot.things.filter((thing) => thing.deleted_at === null);
    const rows = prose.rows;
    return {
      project: {
        project,
        database,
        created,
        scopes: Object.fromEntries(
          scopes.map((scope) => [
            scope,
            live.filter((thing) => thing.scopes.includes(scope)).length,
          ]),
        ),
        things: rows.things.length,
        skipped: plan.skipped.length,
        properties: rows.properties.length,
        edges: rows.edges.length,
        comments: rows.comments.length,
        goals: rows.goals.length,
        stamps: rows.stamps.length,
        claims: rows.claims.length,
      },
      skipped: plan.skipped,
      skippedProperties: plan.skippedProperties,
      dropped: plan.dropped,
      rewrittenIds: prose.rewritten,
      idsLeftAlone: prose.leftAlone,
      cycles: childOfCycles(snapshot)
        .filter((cycle) => cycle.some((old) => added.has(old)))
        .map((cycle) => ({
          things: cycle.map((old) => ({
            old_id: old,
            id: plan.named.get(old) ?? null,
            title: titles.get(old) ?? "",
          })),
        })),
    } satisfies ImportResult;
  });
