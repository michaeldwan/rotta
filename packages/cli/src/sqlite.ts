// The SQLite client the CLI opens its databases with. Run from a checkout
// under Node, and in tests, it's @effect/sql-sqlite-node on node:sqlite. The
// compiled binary's build (scripts/build-cli.ts) replaces this module with
// sqliteBun.ts, the same client on bun:sqlite.
import { SqliteClient } from "@effect/sql-sqlite-node";
import type { Layer } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

/**
 * A client on `filename`, with one connection. Its own WAL switch is off:
 * callers that want WAL set it and check it took. `busyTimeout` is in
 * milliseconds, 5000 when left out. A read-only client creates no file.
 */
export const layerSqlite = (
  filename: string,
  options: { readonly readonly?: boolean; readonly busyTimeout?: number } = {},
): Layer.Layer<SqlClient, SqlError> =>
  SqliteClient.layer({
    filename,
    readonly: options.readonly,
    busyTimeout: options.busyTimeout,
    disableWAL: true,
  });
