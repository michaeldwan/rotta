import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { ValidationError } from "../errors.ts";
import type { ThingId } from "../ThingId.ts";
import type { Status } from "../tools/inputs.ts";
import type { CommentRecord } from "./records.ts";
import { formatMs } from "./records.ts";

// Row writes shared by the mutations: properties, comments, claims and
// tombstones. Each takes the time and actor of the write it belongs to, so one
// write stamps every row it touches the same. Deletes are soft: they stamp
// deleted_at and nothing undeletes.

/** Merges properties onto a thing: null deletes the key, any other value sets it. */
export const setProperties = (
  id: ThingId,
  properties: Readonly<Record<string, unknown>>,
  at: number,
  actor: string,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    for (const [key, value] of Object.entries(properties)) {
      if (value === null) {
        yield* sql`
          UPDATE properties SET deleted_at = ${at}, deleted_by = ${actor}, updated_at = ${at}, updated_by = ${actor}
          WHERE thing_id = ${id} AND key = ${key} AND deleted_at IS NULL
        `;
        continue;
      }
      yield* sql`
        INSERT INTO properties (thing_id, key, value, updated_at, updated_by, deleted_at, deleted_by)
        VALUES (${id}, ${key}, ${JSON.stringify(value)}, ${at}, ${actor}, NULL, NULL)
        ON CONFLICT (thing_id, key) DO UPDATE SET
          value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by,
          deleted_at = NULL, deleted_by = NULL
      `;
    }
  });

interface CommentRow {
  readonly id: number;
  readonly thing_id: ThingId;
  readonly title: string;
  readonly body: string;
  readonly from_status: string | null;
  readonly to_status: string | null;
  readonly created_at: number;
  readonly created_by: string;
  readonly updated_at: number;
  readonly updated_by: string;
}

export const commentColumns = (alias?: string) => {
  const p = alias === undefined ? "" : `${alias}.`;
  return `${p}id, ${p}thing_id, ${p}title, ${p}body, ${p}from_status, ${p}to_status, ${p}created_at, ${p}created_by, ${p}updated_at, ${p}updated_by`;
};

export const toCommentRecord = (row: CommentRow): CommentRecord => ({
  id: row.id,
  thing_id: row.thing_id,
  ...(row.title === "" ? {} : { title: row.title }),
  body: row.body,
  created_at: formatMs(row.created_at),
  ...(row.created_by === "" ? {} : { created_by: row.created_by }),
  ...(row.updated_at === 0 ? {} : { updated_at: formatMs(row.updated_at) }),
  ...(row.updated_by === "" ? {} : { updated_by: row.updated_by }),
  ...(row.from_status === null ? {} : { from_status: row.from_status }),
  ...(row.to_status === null ? {} : { to_status: row.to_status }),
});

/** What a new comment says, and the status change it narrates, if any. */
export interface CommentContent {
  readonly title?: string;
  readonly body: string;
  readonly fromStatus?: Status;
  readonly toStatus?: Status;
}

/** Homes a comment on a live thing. A comment needs a body or a title. */
export const createComment = (thing: ThingId, content: CommentContent, at: number, actor: string) =>
  Effect.gen(function* () {
    const title = content.title ?? "";
    if (content.body.trim() === "" && title.trim() === "") {
      return yield* new ValidationError({
        field: "body",
        reason: "a comment requires a body (or title)",
      });
    }
    const sql = yield* SqlClient;
    const [row] = yield* sql<CommentRow>`
      INSERT INTO comments (thing_id, title, body, from_status, to_status, created_at, created_by, updated_at, updated_by)
      VALUES (${thing}, ${title}, ${content.body}, ${content.fromStatus ?? null}, ${content.toStatus ?? null},
              ${at}, ${actor}, ${at}, ${actor})
      RETURNING ${sql.literal(commentColumns())}
    `;
    return toCommentRecord(row!);
  });

/**
 * Applies an update's remove-only comments merge: each entry names one live
 * comment homed on the thing, once. An empty list changes nothing.
 */
export const removeComments = (
  thing: ThingId,
  entries: ReadonlyArray<{ readonly id: string | number; readonly remove: true }>,
  at: number,
  actor: string,
) =>
  Effect.gen(function* () {
    if (entries.length === 0) return;
    const sql = yield* SqlClient;
    const live = new Set(
      (yield* sql<{ readonly id: number }>`
        SELECT id FROM comments WHERE thing_id = ${thing} AND deleted_at IS NULL
      `).map((row) => row.id),
    );
    const seen = new Set<number>();
    for (const [index, entry] of entries.entries()) {
      const field = `comments.${index}.id`;
      const id = typeof entry.id === "number" ? entry.id : Number(entry.id.trim());
      if (!Number.isInteger(id) || !live.has(id)) {
        return yield* new ValidationError({
          field,
          reason: `unknown comment id ${JSON.stringify(entry.id)} on this thing`,
        });
      }
      if (seen.has(id)) {
        return yield* new ValidationError({
          field,
          reason: `comment id ${id} named more than once in one payload`,
        });
      }
      seen.add(id);
      yield* sql`
        UPDATE comments SET deleted_at = ${at}, deleted_by = ${actor}, updated_at = ${at}, updated_by = ${actor}
        WHERE id = ${id} AND deleted_at IS NULL
      `;
    }
  });

/** Drops any claim on a thing. */
export const clearClaim = (id: ThingId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql`DELETE FROM claims WHERE thing_id = ${id}`;
  });

/**
 * Tombstones everything a thing owns (its properties, comments, goals and every
 * edge it is an end of) and drops its claim. The thing row itself is the
 * caller's.
 */
export const tombstoneOwnedRows = (id: ThingId, at: number, actor: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql`
      UPDATE properties SET deleted_at = ${at}, deleted_by = ${actor}, updated_at = ${at}, updated_by = ${actor}
      WHERE thing_id = ${id} AND deleted_at IS NULL
    `;
    yield* sql`
      UPDATE comments SET deleted_at = ${at}, deleted_by = ${actor}, updated_at = ${at}, updated_by = ${actor}
      WHERE thing_id = ${id} AND deleted_at IS NULL
    `;
    yield* sql`
      UPDATE goals SET deleted_at = ${at}, deleted_by = ${actor}, updated_at = ${at}, updated_by = ${actor}
      WHERE thing_id = ${id} AND deleted_at IS NULL
    `;
    yield* sql`
      UPDATE edges SET deleted_at = ${at}, deleted_by = ${actor}, updated_at = ${at}, updated_by = ${actor}
      WHERE (source_id = ${id} OR target_id = ${id}) AND deleted_at IS NULL
    `;
    yield* clearClaim(id);
  });

/** Tombstones a thing row and everything it owns. */
export const tombstoneThing = (id: ThingId, at: number, actor: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql`
      UPDATE things SET deleted_at = ${at}, deleted_by = ${actor}, updated_at = ${at}, updated_by = ${actor}
      WHERE id = ${id} AND deleted_at IS NULL
    `;
    yield* tombstoneOwnedRows(id, at, actor);
  });
