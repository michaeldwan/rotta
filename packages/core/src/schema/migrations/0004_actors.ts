import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";

// Who made a write, as parts. An actors row is one distinct combination of
// user, host, agent, model and session, '' for a part that isn't set; a row
// needs at least one part. Every column that recorded a writer as text now
// refers to a row, NULL when no part is known.
//
// Each existing text value becomes the row actorOfText maps it to, with no
// copy of the text kept. The rules are written out here rather than taken from
// the importer's legacyActor, so this migration keeps doing what it did if that
// definition changes.
//
// A column can't change type in place, so each gets a new INTEGER column
// filled from the text one, which is then dropped and the new one renamed to
// its name. DROP COLUMN, unlike rebuilding the table, leaves the things table
// in place, so no foreign key cascade runs.

/** Every column that recorded a writer as text, by table. */
const writerColumns: ReadonlyArray<readonly [table: string, columns: ReadonlyArray<string>]> = [
  ["things", ["created_by", "updated_by", "deleted_by"]],
  ["properties", ["updated_by", "deleted_by"]],
  ["edges", ["created_by", "updated_by", "deleted_by"]],
  ["comments", ["created_by", "updated_by", "deleted_by"]],
  ["goals", ["created_by", "updated_by", "deleted_by"]],
  ["stamps", ["created_by"]],
  ["claims", ["claimed_by"]],
];

/** Agents the stores recorded by bare name, with no version. */
const bareAgents = new Set(["claude-code", "codex", "opencode", "pi"]);

/**
 * The parts a text writer value stood for, in actors column order, '' when
 * unset, or undefined for no actor: '' and `unknown` are none; the Go store's
 * `claude-code_2-1-207_agent` and `name/version` are agent `name`; a bare
 * known agent or `migration_NNN` is that agent; a ULID is a session; anything
 * else, like the store owner, is a user.
 */
const actorOfText = (value: string): readonly string[] | undefined => {
  const text = value.trim();
  if (text === "" || text === "unknown") return undefined;
  const agent = (name: string) => ["", "", name.trim(), "", ""];
  const go = /^(.+?)_\d+(?:-\d+)*_agent$/.exec(text);
  if (go !== null) return agent(go[1]!);
  const slash = text.lastIndexOf("/");
  if (slash > 0) return agent(text.slice(0, slash));
  if (bareAgents.has(text) || /^migration(?:_\d+)?$/.test(text)) return agent(text);
  if (/^[0-9a-hjkmnp-tv-z]{26}$/i.test(text)) return ["", "", "", "", text];
  return [text, "", "", "", ""];
};

export default Effect.gen(function* () {
  const sql = yield* SqlClient;
  yield* sql.unsafe(`CREATE TABLE actors (
    id INTEGER PRIMARY KEY NOT NULL,
    user TEXT NOT NULL DEFAULT '',
    host TEXT NOT NULL DEFAULT '',
    agent TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    session TEXT NOT NULL DEFAULT '',
    UNIQUE (user, host, agent, model, session),
    CHECK (user != '' OR host != '' OR agent != '' OR model != '' OR session != '')
  ) STRICT`);

  // Each distinct text value and the actor it maps to, NULL for none. Durable
  // Object SQLite has no temporary tables, so this one is dropped at the end.
  yield* sql.unsafe(`CREATE TABLE actor_values (
    value TEXT PRIMARY KEY NOT NULL,
    actor_id INTEGER
  ) STRICT, WITHOUT ROWID`);
  const values = new Set<string>();
  for (const [table, columns] of writerColumns) {
    for (const column of columns) {
      const rows = yield* sql.unsafe<{ readonly value: string }>(
        `SELECT DISTINCT ${column} AS value FROM ${table} WHERE ${column} IS NOT NULL`,
      );
      for (const row of rows) values.add(row.value);
    }
  }
  for (const value of values) {
    const parts = actorOfText(value);
    if (parts === undefined) {
      yield* sql`INSERT INTO actor_values (value, actor_id) VALUES (${value}, NULL)`;
      continue;
    }
    yield* sql`
      INSERT INTO actors (user, host, agent, model, session)
      VALUES (${parts[0]!}, ${parts[1]!}, ${parts[2]!}, ${parts[3]!}, ${parts[4]!})
      ON CONFLICT DO NOTHING
    `;
    yield* sql`
      INSERT INTO actor_values (value, actor_id)
      SELECT ${value}, id FROM actors
      WHERE user = ${parts[0]!} AND host = ${parts[1]!} AND agent = ${parts[2]!}
        AND model = ${parts[3]!} AND session = ${parts[4]!}
    `;
  }

  for (const [table, columns] of writerColumns) {
    for (const column of columns) {
      const next = `${column}_actor`;
      yield* sql.unsafe(`ALTER TABLE ${table} ADD COLUMN ${next} INTEGER REFERENCES actors (id)`);
      yield* sql.unsafe(
        `UPDATE ${table} SET ${next} = (SELECT actor_id FROM actor_values WHERE value = ${table}.${column})`,
      );
      yield* sql.unsafe(`ALTER TABLE ${table} DROP COLUMN ${column}`);
      yield* sql.unsafe(`ALTER TABLE ${table} RENAME COLUMN ${next} TO ${column}`);
    }
  }
  yield* sql.unsafe(`DROP TABLE actor_values`);
});
