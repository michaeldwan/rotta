import { DatabaseSync } from "node:sqlite";
import { migrations } from "@things/core";

/** A backup-shaped test fixture, never copied from or opened in a live store. */
export const importFixture = (path: string) => {
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE effect_sql_migrations (migration_id INTEGER, name TEXT);
      CREATE TABLE counters (name TEXT, value INTEGER);
      INSERT INTO counters VALUES ('things', 7);
      CREATE TABLE actors (id INTEGER, user TEXT);
      INSERT INTO actors VALUES (1, 'fixture');
      CREATE TABLE things (
        id INTEGER, type TEXT, title TEXT, body TEXT,
        created_at INTEGER, created_by INTEGER, updated_at INTEGER, updated_by INTEGER,
        content_digest BLOB
      );
      INSERT INTO things VALUES (7, 'plan', 'Import fixture', 'from a scratch snapshot',
        1, 1, 1, 1, X'000102030405060708090a0b0c0d0e0f');
      CREATE TABLE summaries (
        thing_id INTEGER, text TEXT, source_digest BLOB, generated_by TEXT, generated_at INTEGER
      );
      INSERT INTO summaries VALUES (7, 'Fixture summary',
        X'000102030405060708090a0b0c0d0e0f', 'fixture', 1);
    `);
    const insert = db.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)");
    for (const key of Object.keys(migrations)) {
      const [id, ...name] = key.split("_");
      insert.run(Number(id), name.join("_"));
    }
  } finally {
    db.close();
  }
};
