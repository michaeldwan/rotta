import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";

// The directory: the users and projects a store or server knows, and the
// aliases projects answer to. It is its own database, apart from every
// project's, with its own migrations.
//
// Tables are STRICT; timestamps are Unix milliseconds. Project names and
// aliases share one namespace, compared ignoring case (NOCASE): a project's
// name and its aliases are unique among all of them. The operations in
// ../operations.ts check that across the two tables; each table's own
// uniqueness is declared here.
const statements = [
  `CREATE TABLE users (
    id INTEGER PRIMARY KEY NOT NULL,
    name TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL
  ) STRICT`,

  `CREATE TABLE projects (
    id INTEGER PRIMARY KEY NOT NULL,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    created_at INTEGER NOT NULL
  ) STRICT`,

  `CREATE TABLE aliases (
    name TEXT PRIMARY KEY NOT NULL COLLATE NOCASE,
    project_id INTEGER NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID`,
  `CREATE INDEX idx_aliases_project ON aliases (project_id)`,
];

export default Effect.gen(function* () {
  const sql = yield* SqlClient;
  for (const statement of statements) {
    yield* sql.unsafe(statement);
  }
});
