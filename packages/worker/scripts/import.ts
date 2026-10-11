#!/usr/bin/env node
// Copies a backup snapshot into a hosted project:
//
//   mise run worker-import -- <snapshot.db> <server> <project>
//
// Live projects/ databases are refused. Hosted imports sign in through the
// Worker's OAuth server in a browser and carry a bearer token. Loopback
// development (`cf dev`) uses DEV_EMAIL instead. The destination must be empty.
import { DatabaseSync } from "node:sqlite";
import { resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { credentials, type SignInOptions } from "./importAuth.ts";
import {
  bookkeepingTables,
  snapshotTables,
  type Snapshot,
  type SnapshotValue,
} from "../src/snapshot.ts";

const readSnapshot = (path: string): Snapshot => {
  if (resolve(path).split(sep).includes("projects")) {
    throw new Error(`${path} looks like a store's live database; import a backup snapshot`);
  }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => String(row["name"]));
    const unknown = tables.filter(
      (table) =>
        !(snapshotTables as ReadonlyArray<string>).includes(table) &&
        !bookkeepingTables.includes(table),
    );
    if (unknown.length > 0) {
      throw new Error(`unknown tables ${unknown.join(", ")}; is this a things project?`);
    }
    const value = (cell: unknown): SnapshotValue =>
      cell instanceof Uint8Array
        ? { $base64: Buffer.from(cell).toString("base64") }
        : typeof cell === "bigint"
          ? Number(cell)
          : (cell as string | number | null);
    return {
      migrations: db
        .prepare("SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id")
        .all()
        .map((row) => [Number(row["migration_id"]), String(row["name"])] as const),
      tables: Object.fromEntries(
        snapshotTables
          .filter((table) => tables.includes(table))
          .map((table) => {
            const statement = db.prepare(`SELECT * FROM ${table}`);
            const columns = statement.columns().map((column) => column.name);
            const rows = statement.all().map((row) => columns.map((column) => value(row[column])));
            return [table, { columns, rows }];
          }),
      ),
    };
  } finally {
    db.close();
  }
};

export const importProject = async (
  path: string,
  server: string,
  project: string,
  options: SignInOptions = {},
): Promise<string> => {
  const snapshot = readSnapshot(path);
  const signIn = await credentials(new URL(server).origin, options);
  const response = await (options.fetchFn ?? fetch)(new URL("/_/import", server), {
    method: "POST",
    redirect: "manual",
    headers: { ...signIn, "content-type": "application/json" },
    body: JSON.stringify({ project, snapshot }),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text}`);
  return text;
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [path, server, project, ...extra] = process.argv.slice(2);
  if (path === undefined || server === undefined || project === undefined || extra.length > 0) {
    process.stderr.write("usage: mise run worker-import -- <snapshot.db> <server> <project>\n");
    process.exit(2);
  }
  try {
    process.stdout.write(`${await importProject(path, server, project)}\n`);
  } catch (error) {
    process.stderr.write(`import: ${(error as Error).message}\n`);
    process.exit(1);
  }
}
