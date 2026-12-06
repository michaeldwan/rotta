// sqlite.ts for the compiled binary, which scripts/build-cli.ts builds with
// this module in its place: the same client, from @effect/sql-sqlite-bun on
// bun:sqlite. It imports bun:sqlite, so nothing running under Node loads it.
import { SqliteClient } from "@effect/sql-sqlite-bun";
import type * as NodeSqlite from "./sqlite.ts";

export const layerSqlite: typeof NodeSqlite.layerSqlite = (filename, options = {}) =>
  SqliteClient.layer({
    filename,
    readonly: options.readonly,
    busyTimeout: options.busyTimeout,
    disableWAL: true,
  });
