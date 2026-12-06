// platform.ts for the compiled binary, which scripts/build-cli.ts builds with
// this module in its place: the same exports, from @effect/sql-sqlite-bun on
// bun:sqlite and from @effect/platform-bun. It imports bun:sqlite, so nothing
// running under Node loads it.
//
// It imports only the modules it uses. The package index re-exports
// BunHttpServer, whose types import "bun"; where a Bun type package
// resolves, that would load Bun's globals into the CLI's Node typecheck.
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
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
