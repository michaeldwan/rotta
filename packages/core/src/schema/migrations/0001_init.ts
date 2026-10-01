import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";

// One project's database, squashed from the Go store's 53 migrations into the
// shape they ended at, less scopes and sessions: a project is a whole database,
// and MCP has no session.
//
// Tables are STRICT. Mutable records carry created/updated provenance (the
// caller's actor) and soft-delete columns; a delete sets deleted_at and nothing
// undeletes. Timestamps are Unix milliseconds. The views that read these tables
// live in ../views.ts and are not migrated.
const statements = [
  // The project's id counters. The `things` row is the last thing id handed out
  // (IdCounter); it only ever increases, so no number is reused.
  `CREATE TABLE counters (
    name TEXT PRIMARY KEY NOT NULL,
    value INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID`,
  `INSERT INTO counters (name, value) VALUES ('things', 0)`,

  `CREATE TABLE things (
    id INTEGER PRIMARY KEY NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('note', 'task', 'plan')),
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'canceled')),
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    subtype TEXT,
    tags TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    updated_by TEXT NOT NULL DEFAULT '',
    deleted_at INTEGER,
    deleted_by TEXT
  ) STRICT`,
  `CREATE INDEX idx_things_live ON things (status) WHERE deleted_at IS NULL`,

  // JSON values, one row per (thing, key). An imported thing's 16-character Go
  // id is its `thing_oid` property, so references written before the import
  // still resolve (ThingId.ts).
  `CREATE TABLE properties (
    thing_id INTEGER NOT NULL REFERENCES things (id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    value TEXT NOT NULL DEFAULT '{}',
    updated_at INTEGER NOT NULL,
    updated_by TEXT NOT NULL DEFAULT '',
    deleted_at INTEGER,
    deleted_by TEXT,
    PRIMARY KEY (thing_id, key)
  ) STRICT, WITHOUT ROWID`,

  // type is not constrained here: the edge types are validated where edges are
  // written, and mentions will add one.
  `CREATE TABLE edges (
    source_id INTEGER NOT NULL REFERENCES things (id) ON DELETE CASCADE,
    target_id INTEGER NOT NULL REFERENCES things (id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    updated_by TEXT NOT NULL DEFAULT '',
    deleted_at INTEGER,
    deleted_by TEXT,
    PRIMARY KEY (source_id, target_id, type)
  ) STRICT, WITHOUT ROWID`,
  `CREATE INDEX idx_edges_target ON edges (target_id, type) WHERE deleted_at IS NULL`,

  // from_status/to_status are set when the comment narrates a status change,
  // NULL on a freestanding comment.
  `CREATE TABLE comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thing_id INTEGER NOT NULL REFERENCES things (id) ON DELETE CASCADE,
    title TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL DEFAULT '',
    from_status TEXT,
    to_status TEXT,
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    updated_by TEXT NOT NULL DEFAULT '',
    deleted_at INTEGER,
    deleted_by TEXT
  ) STRICT`,
  `CREATE INDEX idx_comments_thing ON comments (thing_id, created_at) WHERE deleted_at IS NULL`,

  // A goal is numbered within its plan: id counts up from 1 per thing_id and,
  // since goal rows are only soft-deleted, a removed goal's number isn't reused.
  // position is the display order, kept contiguous from 1 among live goals.
  // content_digest is contentDigest(outcome, verification).
  `CREATE TABLE goals (
    thing_id INTEGER NOT NULL REFERENCES things (id) ON DELETE CASCADE,
    id INTEGER NOT NULL,
    outcome TEXT NOT NULL,
    verification TEXT NOT NULL,
    position INTEGER NOT NULL,
    content_digest BLOB NOT NULL,
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    updated_by TEXT NOT NULL DEFAULT '',
    deleted_at INTEGER,
    deleted_by TEXT,
    PRIMARY KEY (thing_id, id)
  ) STRICT`,
  `CREATE INDEX idx_goals_live ON goals (thing_id, position) WHERE deleted_at IS NULL`,

  // A stamp is an append-only verdict on one goal. bound_digest is the goal's
  // content_digest when the stamp was written. The latest stamp is the one with
  // the highest id: ids only increase, so id order is write order.
  `CREATE TABLE stamps (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thing_id INTEGER NOT NULL,
    goal_id INTEGER NOT NULL,
    verdict TEXT NOT NULL CHECK (verdict IN ('approved', 'rejected', 'achieved', 'unmet')),
    description TEXT NOT NULL DEFAULT '',
    bound_digest BLOB NOT NULL,
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL DEFAULT '',
    deleted_at INTEGER,
    FOREIGN KEY (thing_id, goal_id) REFERENCES goals (thing_id, id) ON DELETE CASCADE
  ) STRICT`,
  `CREATE INDEX idx_stamps_goal ON stamps (thing_id, goal_id, id) WHERE deleted_at IS NULL`,

  // One claim per thing, held by the token the server issued when it was taken.
  // The token is compared on re-claim and release, and never shown.
  `CREATE TABLE claims (
    thing_id INTEGER PRIMARY KEY NOT NULL REFERENCES things (id) ON DELETE CASCADE,
    token TEXT NOT NULL,
    claimed_at INTEGER NOT NULL,
    claimed_by TEXT NOT NULL DEFAULT ''
  ) STRICT`,
];

export default Effect.gen(function* () {
  const sql = yield* SqlClient;
  for (const statement of statements) {
    yield* sql.unsafe(statement);
  }
});
