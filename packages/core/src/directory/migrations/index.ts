import type { Effect } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";
import m0001 from "./0001_directory.ts";

/**
 * Every directory migration, keyed `<id>_<name>` for `Migrator.fromRecord`,
 * as a project's are in ../../schema/migrations/index.ts. Add one by writing
 * the next-numbered module and listing it here; never edit one that has
 * shipped. No key here is also a project migration's, so the directory's
 * `migrate` refuses a project's database, and a project's `migrate` refuses
 * the directory's.
 */
export const migrations: Record<string, Effect.Effect<void, unknown, SqlClient>> = {
  "0001_directory": m0001,
};
