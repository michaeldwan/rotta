// What the CLI takes from its runtime's Effect packages: the SQLite client it
// opens its databases with, and the services and runMain its commands run
// on. Run from a checkout under Node, and in tests, they come from
// @effect/sql-sqlite-node and @effect/platform-node. The compiled binary's
// build (scripts/build-cli.ts) replaces this module with platformBun.ts,
// which takes them from @effect/sql-sqlite-bun and @effect/platform-bun.
import { NodeRuntime, NodeServices } from "@effect/platform-node";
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

/** The file system, path, stdio, terminal and child process services `effect/cli` runs on. */
export const layerServices = NodeServices.layer;

/** Runs the CLI's program, exiting when it ends and interrupting it on SIGINT or SIGTERM. */
export const runMain = NodeRuntime.runMain;
