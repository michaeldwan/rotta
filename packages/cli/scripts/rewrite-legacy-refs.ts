#!/usr/bin/env node
// Rewrites thing references written before the rename, `T12`, to `R12` in one
// pulled project database, for a project copied with `rotta pull` and pushed
// back with `rotta push --replace`.
//
//   node packages/cli/scripts/rewrite-legacy-refs.ts <store>/projects/<project>.db [--apply]
//
// Without --apply it changes nothing and prints every rewrite with its
// context, to review first. A reference is `T` and a number that is an id in
// the project, after a space, a bracket or the start of the text, as the
// dashboard linked them; `T3 Code`, the editor's name, is left alone. It
// rewrites thing titles and bodies, comments, goal outcomes and verifications,
// stamp descriptions and summaries, without changing anyone's updated_at.
//
// Goal and summary state hangs on digests of the text, so the rewrite carries
// them along: a goal's content_digest is recomputed and every stamp bound to
// the old digest is bound to the new one, so an approved or achieved goal stays
// so; a thing's content_digest is recomputed and a summary or failed attempt
// recorded for the old digest moves to the new one, so a current summary stays
// current.
import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import { contentDigest, digestFields } from "../../core/src/contentDigest.ts";

const [path, ...flags] = process.argv.slice(2);
if (path === undefined || flags.some((flag) => flag !== "--apply")) {
  process.stderr.write(
    "usage: node packages/cli/scripts/rewrite-legacy-refs.ts <project.db> [--apply]\n",
  );
  process.exit(2);
}
const apply = flags.includes("--apply");
const db = new DatabaseSync(path);

const ids = new Set(
  (db.prepare("SELECT id FROM things").all() as Array<{ id: number }>).map((row) => row.id),
);
const pattern = /(^|[\s([])T(\d+)\b(?! Code\b)/g;

let count = 0;
const rewrite = (where: string, text: string): string =>
  text.replace(pattern, (match, lead: string, digits: string, at: number) => {
    if (!ids.has(Number(digits))) return match;
    count += 1;
    const context = text.slice(Math.max(0, at - 30), at + match.length + 30).replace(/\s+/g, " ");
    process.stdout.write(`${where}: T${digits} -> R${digits}  …${context}…\n`);
    return `${lead}R${digits}`;
  });

const same = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, index) => byte === b[index]);

db.exec("BEGIN");
try {
  const changedThings = new Set<number>();
  const columns: Array<[table: string, key: string, fields: Array<string>]> = [
    ["things", "id", ["title", "body"]],
    ["comments", "id", ["title", "body"]],
    ["stamps", "id", ["description"]],
    ["summaries", "thing_id", ["text"]],
  ];
  for (const [table, key, fields] of columns) {
    const rows = db
      .prepare(`SELECT ${key} AS key, ${fields.join(", ")} FROM ${table}`)
      .all() as Array<Record<string, string | number>>;
    for (const row of rows) {
      const next = fields.map((field) =>
        rewrite(`${table} ${row["key"]} ${field}`, String(row[field])),
      );
      if (next.every((value, index) => value === row[fields[index]!])) continue;
      if (table === "things") changedThings.add(Number(row["key"]));
      db.prepare(
        `UPDATE ${table} SET ${fields.map((field) => `${field} = ?`).join(", ")} WHERE ${key} = ?`,
      ).run(...next, row["key"]!);
    }
  }

  const goals = db
    .prepare("SELECT thing_id, id, outcome, verification, content_digest FROM goals")
    .all() as Array<{
    thing_id: number;
    id: number;
    outcome: string;
    verification: string;
    content_digest: Uint8Array;
  }>;
  for (const goal of goals) {
    const where = `goal ${goal.thing_id}/${goal.id}`;
    const outcome = rewrite(`${where} outcome`, goal.outcome);
    const verification = rewrite(`${where} verification`, goal.verification);
    if (outcome === goal.outcome && verification === goal.verification) continue;
    const digest = Effect.runSync(contentDigest(outcome, verification));
    db.prepare(
      "UPDATE goals SET outcome = ?, verification = ?, content_digest = ? WHERE thing_id = ? AND id = ?",
    ).run(outcome, verification, digest, goal.thing_id, goal.id);
    db.prepare(
      "UPDATE stamps SET bound_digest = ? WHERE thing_id = ? AND goal_id = ? AND bound_digest = ?",
    ).run(digest, goal.thing_id, goal.id, goal.content_digest);
    if (outcome !== goal.outcome) changedThings.add(goal.thing_id);
  }

  // A thing's content_digest covers its title, body and live goal outcomes,
  // as refreshDigests in packages/core/src/model/summaries.ts computes it.
  for (const id of changedThings) {
    const thing = db
      .prepare("SELECT title, body, content_digest, deleted_at FROM things WHERE id = ?")
      .get(id) as { title: string; body: string; content_digest: Uint8Array; deleted_at: unknown };
    if (thing.deleted_at !== null) continue;
    const outcomes = (
      db
        .prepare(
          "SELECT outcome FROM goals WHERE thing_id = ? AND deleted_at IS NULL ORDER BY position, id",
        )
        .all(id) as Array<{ outcome: string }>
    ).map((goal) => goal.outcome);
    const digest = Effect.runSync(digestFields([thing.title, thing.body, ...outcomes]));
    if (same(digest, thing.content_digest)) continue;
    db.prepare("UPDATE things SET content_digest = ? WHERE id = ?").run(digest, id);
    for (const table of ["summaries", "summary_attempts"]) {
      db.prepare(
        `UPDATE ${table} SET source_digest = ? WHERE thing_id = ? AND source_digest = ?`,
      ).run(digest, id, thing.content_digest);
    }
  }

  db.exec(apply ? "COMMIT" : "ROLLBACK");
} catch (error) {
  db.exec("ROLLBACK");
  throw error;
}
process.stdout.write(
  `${count} reference${count === 1 ? "" : "s"} ${apply ? "rewritten" : "to rewrite; run again with --apply"}\n`,
);
