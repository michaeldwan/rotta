// Small Go-schema store backups for the import tests.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// The Go store's tables, as its migrations left them (the columns the import
// reads, plus the ones it drops: scopes and sessions).
const goSchema = `
CREATE TABLE things (
  id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open', type TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL DEFAULT '',
  subtype TEXT, deleted_at INTEGER, deleted_by TEXT, created_by TEXT NOT NULL DEFAULT '',
  created_session TEXT NOT NULL DEFAULT '', updated_session TEXT NOT NULL DEFAULT '',
  scopes TEXT NOT NULL DEFAULT '[]', tags TEXT NOT NULL DEFAULT '[]') STRICT;
CREATE TABLE properties (
  thing_id TEXT NOT NULL REFERENCES things(id), key TEXT NOT NULL, value TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL DEFAULT 0, updated_by TEXT NOT NULL DEFAULT '', deleted_at INTEGER,
  deleted_by TEXT, PRIMARY KEY (thing_id, key)) STRICT, WITHOUT ROWID;
CREATE TABLE edges (
  source_id TEXT NOT NULL REFERENCES things(id), target_id TEXT NOT NULL REFERENCES things(id),
  type TEXT NOT NULL, created_at INTEGER NOT NULL, created_by TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0, updated_by TEXT NOT NULL DEFAULT '', deleted_at INTEGER,
  deleted_by TEXT, PRIMARY KEY (source_id, target_id, type)) STRICT, WITHOUT ROWID;
CREATE TABLE comments (
  id TEXT PRIMARY KEY NOT NULL, thing_id TEXT NOT NULL REFERENCES things(id),
  title TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL DEFAULT '', session TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL DEFAULT '', deleted_at INTEGER, from_status TEXT, to_status TEXT) STRICT;
CREATE TABLE goals (
  id TEXT PRIMARY KEY NOT NULL, thing_id TEXT NOT NULL REFERENCES things(id),
  outcome TEXT NOT NULL DEFAULT '', verification TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, created_by TEXT NOT NULL DEFAULT '',
  created_session TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL DEFAULT '', deleted_at INTEGER, content_digest BLOB NOT NULL DEFAULT x'') STRICT;
CREATE TABLE stamps (
  id TEXT PRIMARY KEY NOT NULL, goal_id TEXT NOT NULL REFERENCES goals(id), verdict TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '', actor TEXT NOT NULL DEFAULT '', session TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL, deleted_at INTEGER, write_order INTEGER NOT NULL DEFAULT 0,
  bound_digest BLOB NOT NULL DEFAULT x'') STRICT;
CREATE TABLE claims (
  thing_id TEXT PRIMARY KEY NOT NULL REFERENCES things(id), session TEXT NOT NULL DEFAULT '',
  claimed_at INTEGER NOT NULL, holder TEXT NOT NULL DEFAULT '', claimed_by TEXT NOT NULL DEFAULT '')
  STRICT, WITHOUT ROWID;
`;

/** A 16-character Go id: the letter repeated, so fixtures read by name. */
export const goId = (letter: string) => letter.repeat(16);

/** A goal's content digest, as Go computes it. */
export const digest = (outcome: string, verification: string) =>
  createHash("sha256").update(`${outcome}\0${verification}`).digest().subarray(0, 16);

export interface Row {
  readonly id: string;
  readonly title?: string;
  readonly body?: string;
  readonly type?: string;
  readonly status?: string;
  readonly scopes?: ReadonlyArray<string>;
  readonly created_at: number;
  readonly deleted?: boolean;
}

/**
 * Writes a Go-schema backup with these things into `dir`, then lets `extra`
 * add rows. Returns its path.
 */
export const writeSnapshot = (
  dir: string,
  things: ReadonlyArray<Row>,
  extra: (db: DatabaseSync) => void = () => {},
  name = "things-20260930T000000Z-manual.db",
) => {
  const path = join(dir, name);
  const db = new DatabaseSync(path);
  db.exec(goSchema);
  const insert = db.prepare(
    `INSERT INTO things (id, title, body, status, type, created_at, updated_at, updated_by, created_by, scopes, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'go-agent', 'go-agent', ?, ?)`,
  );
  for (const thing of things) {
    insert.run(
      thing.id,
      thing.title ?? thing.id,
      thing.body ?? "body with #ref aaaaaaaaaaaaaaaa",
      thing.status ?? "open",
      thing.type ?? "task",
      thing.created_at,
      thing.created_at + 1,
      JSON.stringify(thing.scopes ?? []),
      thing.deleted ? thing.created_at + 2 : null,
    );
  }
  extra(db);
  db.close();
  return path;
};

/** Adds an edge to a backup being written. */
export const edge = (
  db: DatabaseSync,
  source: string,
  target: string,
  type: string,
  deleted = false,
) =>
  db
    .prepare(
      `INSERT INTO edges (source_id, target_id, type, created_at, updated_at, deleted_at) VALUES (?, ?, ?, 10, 10, ?)`,
    )
    .run(source, target, type, deleted ? 11 : null);

export const A = "git:example.com/alpha";
export const B = "git:example.com/beta";
