import { DatabaseSync } from "node:sqlite";

/**
 * Every row of every table in the database at `path`, by table, read without
 * writing to it: what two copies of a project must agree on. The table that
 * records when each migration ran is left out, since a copy runs its own.
 */
export function tableRows(path: string): Record<string, unknown[]> {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = database
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name <> 'effect_sql_migrations' ORDER BY name",
      )
      .all()
      .map((row) => String(row["name"]));
    return Object.fromEntries(
      tables.map((table) => {
        const rows = database.prepare(`SELECT * FROM "${table}"`).all();
        // No one order suits every table's key, so the rows are compared sorted.
        const keyed = rows.map((row) => [JSON.stringify(row), row] as const);
        return [
          table,
          keyed.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, row]) => row),
        ];
      }),
    );
  } finally {
    database.close();
  }
}
