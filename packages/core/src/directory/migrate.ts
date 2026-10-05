import type { Effect } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";
import { makeDatabaseMigrate, type MigrateOptions } from "../schema/migrate.ts";
import { migrations } from "./migrations/index.ts";

/**
 * The directory's `migrate` over a given set of migrations, for a host that
 * runs something before them (`options.beforeMigrating`) and for tests.
 */
export const makeMigrate = <E = never, R = never>(
  record: Record<string, Effect.Effect<void, unknown, SqlClient>>,
  options: MigrateOptions<E, R> = {},
) => makeDatabaseMigrate(record, [], options);

/**
 * Brings the directory's database up to date, with the checks and refusals of
 * a project's `migrate`. The directory has no views. Safe to run on every open.
 */
export const migrate = makeMigrate(migrations);
