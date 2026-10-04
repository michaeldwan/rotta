import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { digestFields } from "../../contentDigest.ts";

// A thing's summary and the digest that says whether it is current.
//
// things.content_digest is digestFields over the title, the body and the live
// goal outcomes in display order. The write transaction keeps it current. It
// is computed here for every existing row, with the parts listed here rather
// than taken from the core's refreshDigests, so this migration keeps doing
// what it did if that definition changes.
//
// A summaries row is derived data: a thing's summary, the digest of the
// contents it was generated from, and the generator that wrote it. It is
// current while that digest equals the thing's.
//
// A summary_attempts row records that generating a thing's summary failed:
// for which contents and with which generator, how many times in a row, the
// last error, and when to try again.
const statements = [
  `ALTER TABLE things ADD COLUMN content_digest BLOB NOT NULL DEFAULT X''`,
  `CREATE TABLE summaries (
    thing_id INTEGER PRIMARY KEY NOT NULL REFERENCES things (id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    source_digest BLOB NOT NULL,
    generated_by TEXT NOT NULL,
    generated_at INTEGER NOT NULL
  ) STRICT`,
  `CREATE TABLE summary_attempts (
    thing_id INTEGER PRIMARY KEY NOT NULL REFERENCES things (id) ON DELETE CASCADE,
    source_digest BLOB NOT NULL,
    generator TEXT NOT NULL,
    failures INTEGER NOT NULL,
    error TEXT NOT NULL,
    attempted_at INTEGER NOT NULL,
    retry_at INTEGER NOT NULL
  ) STRICT`,
];

export default Effect.gen(function* () {
  const sql = yield* SqlClient;
  for (const statement of statements) {
    yield* sql.unsafe(statement);
  }
  const things = yield* sql<{ readonly id: number; readonly title: string; readonly body: string }>`
    SELECT id, title, body FROM things
  `;
  for (const thing of things) {
    const outcomes = yield* sql<{ readonly outcome: string }>`
      SELECT outcome FROM goals WHERE thing_id = ${thing.id} AND deleted_at IS NULL
      ORDER BY position, id
    `;
    const content = yield* digestFields([
      thing.title,
      thing.body,
      ...outcomes.map((goal) => goal.outcome),
    ]);
    yield* sql`UPDATE things SET content_digest = ${content} WHERE id = ${thing.id}`;
  }
});
