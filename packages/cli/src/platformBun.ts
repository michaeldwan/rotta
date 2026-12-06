// platform.ts for the compiled binary, which scripts/build-cli.ts builds with
// this module in its place: the same exports, from @effect/sql-sqlite-bun on
// bun:sqlite and from @effect/platform-bun. It imports bun:sqlite, so nothing
// running under Node loads it.
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import type * as NodePlatform from "./platform.ts";

export const layerSqlite: typeof NodePlatform.layerSqlite = (filename, options = {}) =>
  SqliteClient.layer({
    filename,
    readonly: options.readonly,
    busyTimeout: options.busyTimeout,
    disableWAL: true,
  });

export const layerServices: typeof NodePlatform.layerServices = BunServices.layer;

export const runMain: typeof NodePlatform.runMain = BunRuntime.runMain;
