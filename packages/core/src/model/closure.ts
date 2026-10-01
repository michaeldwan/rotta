import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import type { ThingId } from "../ThingId.ts";
import type { Status, ThingType } from "../tools/inputs.ts";
import { liveChildOfParents } from "./edges.ts";
import type { ThingRef } from "./records.ts";
import { isTerminal } from "./validate.ts";

// The child_of closure below a thing, classified before a close or a delete so
// it can act on the work under the thing without stranding work held
// elsewhere. Ported from Go's internal/db/child_closure.go.
//
// The closing subtree is the root plus every descendant whose live parents are
// all inside it. A descendant with a live parent outside is a preserved
// boundary: it survives under that parent, and the cascade doesn't walk past it.

export interface ChildClosure {
  /** Descendants inside the closing subtree, terminal ones included. A cancel or delete cascade acts on these. */
  readonly eligible: ReadonlyArray<ThingRef>;
  /** The non-terminal members of eligible. */
  readonly open: ReadonlyArray<ThingRef>;
  /** Descendants attached to the closing subtree but held out of it by a parent outside. */
  readonly preservedBoundary: ReadonlyArray<ThingRef>;
  /** Every non-terminal descendant reachable by child_of, eligible or not. */
  readonly allOpen: ReadonlyArray<ThingRef>;
}

/** Every live child_of descendant of root, terminal ones included, oldest first. */
export const childOfDescendants = (root: ThingId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    return yield* sql<{
      readonly id: ThingId;
      readonly title: string;
      readonly status: Status;
      readonly type: ThingType;
    }>`
      WITH RECURSIVE descendants(id) AS (
        SELECT source_id FROM edges_live WHERE target_id = ${root} AND type = 'child_of'
        UNION
        SELECT e.source_id FROM edges_live e JOIN descendants d ON e.target_id = d.id WHERE e.type = 'child_of'
      )
      SELECT t.id, t.title, t.status, t.type
      FROM descendants d JOIN things_live t ON t.id = d.id
      ORDER BY t.created_at, t.id
    `;
  });

const ref = (row: ThingRef): ThingRef => ({
  id: row.id,
  title: row.title,
  status: row.status,
  type: row.type,
});

/** Classifies root's live descendants into the closing subtree and its preserved boundary. */
export const analyzeChildClosure = (root: ThingId) =>
  Effect.gen(function* () {
    const descendants = (yield* childOfDescendants(root)).map(ref);
    if (descendants.length === 0) {
      return { eligible: [], open: [], preservedBoundary: [], allOpen: [] } satisfies ChildClosure;
    }
    const parents = yield* liveChildOfParents(descendants.map((d) => d.id));
    // Grow the subtree to a fixpoint: a descendant joins once every live parent
    // is inside. child_of is acyclic, so this ends.
    const inside = new Set<ThingId>([root]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const d of descendants) {
        if (inside.has(d.id)) continue;
        if ((parents.get(d.id) ?? []).every((p) => inside.has(p))) {
          inside.add(d.id);
          changed = true;
        }
      }
    }
    const eligible: Array<ThingRef> = [];
    const open: Array<ThingRef> = [];
    const preservedBoundary: Array<ThingRef> = [];
    const allOpen: Array<ThingRef> = [];
    for (const d of descendants) {
      const live = !isTerminal(d.status);
      if (live) allOpen.push(d);
      if (inside.has(d.id)) {
        eligible.push(d);
        if (live) open.push(d);
      } else if ((parents.get(d.id) ?? []).some((p) => inside.has(p))) {
        preservedBoundary.push(d);
      }
    }
    return { eligible, open, preservedBoundary, allOpen } satisfies ChildClosure;
  });

/** Drops notes: a cancel never closes a note with its parent, and a task's done gate doesn't count one. */
export const excludeNotes = (things: ReadonlyArray<ThingRef>) =>
  things.filter((thing) => thing.type !== "note");

/** Loads the refs of the given live things, ordered by id. */
export const thingRefs = (ids: ReadonlyArray<ThingId>) =>
  Effect.gen(function* () {
    if (ids.length === 0) return [] as Array<ThingRef>;
    const sql = yield* SqlClient;
    const rows = yield* sql<ThingRef>`
      SELECT id, title, status, type FROM things_live
      WHERE id IN (SELECT value FROM json_each(${JSON.stringify(ids)})) ORDER BY id
    `;
    return rows.map(ref);
  });
