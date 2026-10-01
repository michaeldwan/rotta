import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { ForeignNoteParentError, ValidationError } from "../errors.ts";
import type { ThingId } from "../ThingId.ts";
import type { ThingRefInput } from "../tools/inputs.ts";
import { childOfDescendants } from "./closure.ts";
import { createEdge, deleteEdge, liveChildOfParents } from "./edges.ts";
import type { ThingRef } from "./records.ts";
import { loadThingRow, resolveThingId } from "./things.ts";
import { isTerminal } from "./validate.ts";

// The `reparent_notes_to` sweep: before a close, move the closing thing's open
// note descendants onto a plan above it, so the done gate, which counts every
// open descendant, stops counting them and the plan's review sees them.
// Ported from Go's internal/db/reparent.go.

const field = "reparent_notes_to";

/** One note the sweep moved. */
export interface ReparentedNote extends ThingRef {
  /** The note's live parents the sweep unlinked, by id. Never empty. */
  readonly removed_parents: ReadonlyArray<ThingId>;
  /** The destination, when the sweep linked the note to it; absent when a parent it kept already leads there. */
  readonly linked_to?: ThingId;
}

/** Whether ancestor is a strict child_of ancestor of thing. */
const isAncestor = (thing: ThingId, ancestor: ThingId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const rows = yield* sql`
      WITH RECURSIVE ancestors(id) AS (
        SELECT target_id FROM edges_live WHERE source_id = ${thing} AND type = 'child_of'
        UNION
        SELECT e.target_id FROM edges_live e JOIN ancestors a ON e.source_id = a.id
        WHERE e.type = 'child_of'
      )
      SELECT 1 FROM ancestors WHERE id = ${ancestor} LIMIT 1
    `;
    return rows.length > 0;
  });

/** The destination, held to what a note's new home must be: an open plan above the closing thing. */
const resolveDestination = (root: ThingId, ref: ThingRefInput) =>
  Effect.gen(function* () {
    const id = yield* resolveThingId(ref, field);
    const dest = yield* loadThingRow(id);
    if (isTerminal(dest.status)) {
      return yield* new ValidationError({
        field,
        reason: `#${id} is ${dest.status} — a note has to land somewhere still open`,
      });
    }
    if (dest.type !== "plan") {
      return yield* new ValidationError({
        field,
        reason: `#${id} is a ${dest.type} — only a plan reaches the delivery review that disposes of a note`,
      });
    }
    if (!(yield* isAncestor(root, id))) {
      return yield* new ValidationError({
        field,
        reason: `#${id} is not a child_of ancestor of #${root} — a note can only move up its own tree`,
      });
    }
    return id;
  });

/**
 * Moves root's open note descendants under the destination plan. Each note's
 * parents are classified against the graph before the sweep:
 *
 * - a parent the sweep also moves is kept: the note rides along under it;
 * - a parent root reaches (root included) is unlinked: that edge is what holds
 *   the note against root's close;
 * - a parent under the destination is kept: the destination's review already
 *   sees the note through it;
 * - any other parent refuses the whole sweep (ForeignNoteParentError): it holds
 *   the note somewhere the destination's review wouldn't look.
 *
 * A note left with no parent is linked to the destination. A note with open
 * work (anything but notes) under it is refused rather than moved, since moving
 * it would carry that work out of the close. Nothing is written until every
 * note is classified. Runs inside the caller's write transaction.
 */
export const reparentNotes = (
  root: ThingId,
  destination: ThingRefInput,
  at: number,
  actor: string,
) =>
  Effect.gen(function* () {
    const dest = yield* resolveDestination(root, destination);
    const descendants = yield* childOfDescendants(root);
    const underRoot = new Set<ThingId>([root, ...descendants.map((d) => d.id)]);
    const sweep = descendants.filter((d) => d.type === "note" && !isTerminal(d.status));
    if (sweep.length === 0) return [] as Array<ReparentedNote>;
    const sweeping = new Set(sweep.map((note) => note.id));
    const inDest = new Set<ThingId>([dest, ...(yield* childOfDescendants(dest)).map((d) => d.id)]);
    const parents = yield* liveChildOfParents(sweep.map((note) => note.id));

    const moves: Array<ReparentedNote> = [];
    for (const note of sweep) {
      const removed: Array<ThingId> = [];
      let held = false;
      for (const parent of parents.get(note.id) ?? []) {
        if (sweeping.has(parent)) {
          held = true;
        } else if (underRoot.has(parent)) {
          removed.push(parent);
        } else if (inDest.has(parent)) {
          held = true;
        } else {
          return yield* new ForeignNoteParentError({
            note_id: note.id,
            parent_id: parent,
            destination_id: dest,
          });
        }
      }
      if (removed.length === 0) continue;
      const work = (yield* childOfDescendants(note.id)).find(
        (d) => d.type !== "note" && !isTerminal(d.status),
      );
      if (work !== undefined) {
        return yield* new ValidationError({
          field,
          reason: `#${note.id} has open work under it (#${work.id}, a ${work.type}) — moving the note would carry that work out of this close instead of closing it; close or relocate it first`,
        });
      }
      moves.push({
        id: note.id,
        title: note.title,
        status: note.status,
        type: note.type,
        removed_parents: removed,
        ...(held ? {} : { linked_to: dest }),
      });
    }

    for (const move of moves) {
      for (const parent of move.removed_parents) {
        yield* deleteEdge(move.id, parent, "child_of", at, actor);
      }
      if (move.linked_to !== undefined) {
        yield* createEdge(move.id, move.linked_to, "child_of", at, actor);
      }
    }
    return moves;
  });
