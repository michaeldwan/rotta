// A project's rows, moved from a local database into a hosted one: what
// `scripts/import.ts` reads from a backup snapshot and the Project object
// loads. Derived views aren't data and aren't sent. A BLOB travels as
// `{"$base64": "…"}`, since JSON has no bytes.

import type { SqlStorageValue } from "@cloudflare/workers-types";

/** The project tables, in an order that inserts every row after the rows it references. */
export const snapshotTables = [
  "counters",
  "actors",
  "things",
  "properties",
  "edges",
  "comments",
  "goals",
  "stamps",
  "claims",
  "summaries",
  "summary_attempts",
] as const;

/** Tables a local database has that aren't project data: SQLite's and the migrator's own. */
export const bookkeepingTables = ["sqlite_sequence", "effect_sql_migrations"];

export type SnapshotValue = string | number | null | { readonly $base64: string };

export interface Snapshot {
  /** The migrations the source database had run, as `[id, name]`: the destination's must match. */
  readonly migrations: ReadonlyArray<readonly [number, string]>;
  readonly tables: Readonly<
    Record<
      string,
      {
        readonly columns: ReadonlyArray<string>;
        readonly rows: ReadonlyArray<ReadonlyArray<SnapshotValue>>;
      }
    >
  >;
}

export const fromSnapshotValue = (value: SnapshotValue): SqlStorageValue =>
  typeof value === "object" && value !== null
    ? Uint8Array.from(atob(value.$base64), (char) => char.charCodeAt(0)).buffer
    : value;
