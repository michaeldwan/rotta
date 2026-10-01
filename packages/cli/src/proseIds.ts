// Rewrites old ids in imported prose to `#N`.
//
// Go things are named by 16-character ids, and prose names them by the full id
// or a prefix of it. After the import a thing is `#N` in its project, so the
// import rewrites, in the titles and bodies of the things it adds and of their
// comments, and in their goals' outcomes and verifications:
//
// - a full old id of a thing in the project after the import: one this import
//   adds, or one an earlier import added (its `thing_oid`), deleted or not;
// - a prefix of 8 to 15 characters that matches exactly one old id, among the
//   backup's things and the project's `thing_oid` values, when that thing is in
//   the project.
//
// A token counts only as a whole word of lowercase base32, the alphabet Go ids
// use. Everything else stays as written: ids of things not in the project,
// ambiguous prefixes, and words that match no thing. Goal and comment ids,
// property values and the prose of things already in the project aren't
// touched.
import { createHash } from "node:crypto";
import type { ProjectRows, Snapshot } from "./importer.ts";

/** A run of Crockford base32 (Go's id alphabet) of prefix to full-id length, as a whole word. */
const token = /(?<![0-9A-Za-z_])[0-9a-hjkmnp-tv-z]{8,16}(?![0-9A-Za-z_])/g;
const idLength = 16;
const shortestPrefix = 8;

/** How many old ids the imported prose had rewritten. */
export interface RewrittenIds {
  /** Titles, bodies, outcomes and verifications that changed. */
  readonly fields: number;
  /** Full old ids rewritten. */
  readonly full: number;
  /** Prefixes rewritten. */
  readonly prefix: number;
}

/** An old id or prefix in the imported prose that the import left as written. */
export interface IdLeftAlone {
  /** The text as it appears: a full old id or a prefix. */
  readonly id: string;
  readonly reason: "not in the project" | "ambiguous prefix";
  /** The old id it names; absent for an ambiguous prefix. */
  readonly thing?: string;
  /** That thing's scopes in the backup. */
  readonly scopes?: ReadonlyArray<string>;
  /** That thing is deleted in the backup. */
  readonly deleted?: boolean;
  /** For an ambiguous prefix, how many things it matches. */
  readonly matches?: number;
  /** How many times it appears in the imported prose. */
  readonly occurrences: number;
}

// A goal's content digest, as Go and the TS core compute it.
const digest = (outcome: string, verification: string) =>
  new Uint8Array(
    createHash("sha256").update(`${outcome}\0${verification}`).digest().subarray(0, 16),
  );

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

/**
 * Rewrites the old ids in the prose of the rows an import adds. `named` is
 * every old id in the project after the import, to its thing's id. A goal
 * whose text changes gets the digest of its new text, and each of its stamps
 * bound to the old text is bound to the new, so the goal's state is what it
 * was in Go.
 */
export const rewriteProseIds = (
  snapshot: Snapshot,
  rows: ProjectRows,
  named: ReadonlyMap<string, number>,
): {
  readonly rows: ProjectRows;
  readonly rewritten: RewrittenIds;
  readonly leftAlone: ReadonlyArray<IdLeftAlone>;
} => {
  const backup = new Map(snapshot.things.map((thing) => [thing.id, thing]));
  const oldIds = [...new Set([...backup.keys(), ...named.keys()])];
  const known = new Set(oldIds);
  // Every prefix of every old id (the backup's, deleted ones included, and the
  // project's), to the one old id it matches, or null when it matches several.
  const prefixes = new Map<string, string | null>();
  for (const id of oldIds) {
    for (let length = shortestPrefix; length < idLength; length++) {
      const prefix = id.slice(0, length);
      prefixes.set(prefix, prefixes.has(prefix) ? null : id);
    }
  }
  const matches = (prefix: string) => oldIds.filter((id) => id.startsWith(prefix)).length;

  const counts = { fields: 0, full: 0, prefix: 0 };
  const alone = new Map<string, Omit<IdLeftAlone, "occurrences">>();
  const occurrences = new Map<string, number>();
  const leave = (entry: Omit<IdLeftAlone, "occurrences">) => {
    alone.set(entry.id, entry);
    occurrences.set(entry.id, (occurrences.get(entry.id) ?? 0) + 1);
  };

  const rewrite = (text: string) => {
    const next = text.replace(token, (word) => {
      let thing: string | null | undefined;
      if (word.length === idLength) {
        thing = known.has(word) ? word : undefined;
      } else {
        thing = prefixes.get(word);
        if (thing === null) {
          leave({ id: word, reason: "ambiguous prefix", matches: matches(word) });
          return word;
        }
      }
      if (thing === undefined) return word;
      const id = named.get(thing);
      if (id === undefined) {
        // Not named in the project, so it is one of the backup's things.
        const row = backup.get(thing)!;
        leave({
          id: word,
          reason: "not in the project",
          thing,
          scopes: row.scopes,
          ...(row.deleted_at !== null ? { deleted: true } : {}),
        });
        return word;
      }
      if (word.length === idLength) counts.full += 1;
      else counts.prefix += 1;
      return `#${id}`;
    });
    if (next !== text) counts.fields += 1;
    return next;
  };

  const things = rows.things.map(({ id, row }) => ({
    id,
    row: { ...row, title: rewrite(row.title), body: rewrite(row.body) },
  }));
  const comments = rows.comments.map((comment) => ({
    ...comment,
    title: rewrite(comment.title),
    body: rewrite(comment.body),
  }));
  // The digest each changed goal had, by thing and goal number, and its new one.
  const rebound = new Map<string, { from: Uint8Array; to: Uint8Array }>();
  const goals = rows.goals.map((goal) => {
    const outcome = rewrite(goal.outcome);
    const verification = rewrite(goal.verification);
    if (outcome === goal.outcome && verification === goal.verification) return goal;
    const content_digest = digest(outcome, verification);
    rebound.set(`${goal.thing} ${goal.number}`, {
      from: goal.content_digest,
      to: content_digest,
    });
    return { ...goal, outcome, verification, content_digest };
  });
  const stamps = rows.stamps.map((stamp) => {
    const change = rebound.get(`${stamp.thing} ${stamp.number}`);
    if (change === undefined || !sameBytes(stamp.bound_digest, change.from)) return stamp;
    return { ...stamp, bound_digest: change.to };
  });

  const leftAlone = [...alone.keys()]
    .toSorted()
    .map((id) => ({ ...alone.get(id)!, occurrences: occurrences.get(id)! }));
  return {
    rows: { ...rows, things, comments, goals, stamps },
    rewritten: counts,
    leftAlone,
  };
};
