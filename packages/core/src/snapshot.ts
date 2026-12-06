// A project's rows as JSON: what copies a whole project between a local store
// and a hosted one. `readSnapshot` reads a project's database into a
// `Snapshot`, and `loadSnapshot` makes a database's rows the snapshot's. Both
// run on any SQLite `SqlClient` (node:sqlite, Durable Object).
//
// A snapshot holds the project tables' rows, and SQLite's sequences: the
// highest comment and stamp ids the project has handed out, so a copy never
// reuses the id of a row since deleted. Derived views aren't data and aren't
// in a snapshot. A BLOB travels as `{"$base64": "…"}`, since JSON has no bytes.
//
// A snapshot's state (`snapshotState`) identifies its rows: a load that
// replaces a project's rows names the state of the rows it expects to replace,
// and is refused when the database's differ. Whoever saved a copy of those
// rows before replacing them then knows the copy holds what was replaced.
import { Data, Effect, Result } from "effect";
import { Base64, Hex } from "effect/encoding";
import { SqlClient } from "effect/sql/SqlClient";
import { sha256 } from "./contentDigest.ts";
import { isObject } from "./isObject.ts";
import { migrationsTable, recordedMigrations, type MigrationKey } from "./schema/migrate.ts";

/** The project tables, in an order that inserts every row after the rows it references. */
const snapshotTables = [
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

type TableName = (typeof snapshotTables)[number];

const isProjectTable = (name: string): name is TableName =>
  (snapshotTables as ReadonlyArray<string>).includes(name);

export type SnapshotValue = string | number | null | { readonly $base64: string };

export interface SnapshotTable {
  readonly columns: ReadonlyArray<string>;
  readonly rows: ReadonlyArray<ReadonlyArray<SnapshotValue>>;
}

/** A table whose ids SQLite counts up (AUTOINCREMENT) and the highest it has handed out. */
type SnapshotSequence = readonly [table: string, highest: number];

export interface Snapshot {
  /** The migrations the source database had run, as `[id, name]`: the destination's must match. */
  readonly migrations: ReadonlyArray<MigrationKey>;
  /**
   * The source's `sqlite_sequence` rows, by table name. A snapshot without
   * them leaves each sequence at the highest id loaded.
   */
  readonly sequences?: ReadonlyArray<SnapshotSequence>;
  /** Each included table's rows, by table name, in primary key order. */
  readonly tables: Readonly<Record<string, SnapshotTable>>;
}

/** Which end's migrations are the first of the other's, or `neither` when each has one the other lacks. */
type Behind = "snapshot" | "destination" | "neither";

/**
 * Why a snapshot wasn't loaded. Nothing was written.
 *
 * - `migrations_differ`: the snapshot was taken at other migrations than the
 *   destination database has run. `behind` is the end to bring up to date.
 * - `unknown_tables`: the snapshot has a table that isn't a project's.
 * - `has_things`: the destination already has things and the load named no
 *   state to replace.
 * - `changed`: the destination's state isn't the one the load named.
 * - `invalid`: the snapshot isn't shaped as one, its rows don't load into the
 *   schema, or they leave no usable id counter.
 */
export class SnapshotRefused extends Data.TaggedError("SnapshotRefused")<{
  readonly reason: "migrations_differ" | "unknown_tables" | "has_things" | "changed" | "invalid";
  readonly message: string;
  /** For `migrations_differ`. */
  readonly behind?: Behind;
  /** For `migrations_differ`, the migrations the destination has run. */
  readonly destination?: ReadonlyArray<MigrationKey>;
}> {}

const migrationNames = (keys: ReadonlyArray<MigrationKey>) =>
  keys.map(([id, name]) => `${id}_${name}`);

/** `same` when a snapshot's migrations are the destination's, else which end is behind. */
const compareMigrations = (
  snapshot: ReadonlyArray<MigrationKey>,
  destination: ReadonlyArray<MigrationKey>,
): "same" | Behind => {
  const theirs = migrationNames(snapshot);
  const ours = migrationNames(destination);
  const shared = Math.min(theirs.length, ours.length);
  if (theirs.slice(0, shared).join() !== ours.slice(0, shared).join()) return "neither";
  if (theirs.length === ours.length) return "same";
  return theirs.length < ours.length ? "snapshot" : "destination";
};

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** The names of the database's tables. */
const tableNames = Effect.gen(function* () {
  const sql = yield* SqlClient;
  const rows = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_schema WHERE type = 'table'
  `;
  return rows.map((row) => row.name);
});

/**
 * One table's columns and rows, in primary key order so the same rows always
 * read the same. Every host's `SqlClient` returns a BLOB as a `Uint8Array`.
 */
const readTable = (table: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const info = yield* sql<{ readonly name: string; readonly pk: number }>`
      SELECT name, pk FROM pragma_table_info(${table}) ORDER BY cid
    `;
    const key = info
      .filter((column) => column.pk > 0)
      .toSorted((a, b) => a.pk - b.pk)
      .map((column) => quote(column.name));
    const columns = info.map((column) => column.name);
    const rows = yield* sql.unsafe(
      `SELECT ${columns.map(quote).join(", ")} FROM ${quote(table)} ORDER BY ${key.length > 0 ? key.join(", ") : "rowid"}`,
    ).values;
    return {
      columns,
      rows: rows.map((row) =>
        row.map((cell): SnapshotValue =>
          cell instanceof Uint8Array
            ? { $base64: Base64.encode(cell) }
            : (cell as string | number | null),
        ),
      ),
    } satisfies SnapshotTable;
  });

/** The included tables' sequences, by table name. */
const readSequences = (tables: ReadonlyArray<string>, included: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (!tables.includes("sqlite_sequence")) return [];
    const sql = yield* SqlClient;
    const rows = yield* sql<{ readonly name: string; readonly seq: number }>`
      SELECT name, seq FROM sqlite_sequence ORDER BY name
    `;
    return rows
      .filter((row) => included.includes(row.name))
      .map((row): SnapshotSequence => [row.name, row.seq]);
  });

const encoder = new TextEncoder();

const digest = (value: unknown) => sha256(encoder.encode(JSON.stringify(value)));

const tableDigest = (table: string, data: SnapshotTable | undefined) =>
  digest([table, data?.columns ?? null, data?.rows ?? null]);

/** A state from the migrations, the sequences and each project table's digest, in `snapshotTables` order. */
const stateOf = (
  keys: ReadonlyArray<MigrationKey>,
  sequences: ReadonlyArray<SnapshotSequence> | undefined,
  tables: ReadonlyArray<Uint8Array>,
) => {
  const parts = [digest(keys), digest(sequences ?? null), ...tables];
  const joined = new Uint8Array(parts.length * 32);
  for (const [index, part] of parts.entries()) joined.set(part, index * 32);
  return Hex.encode(sha256(joined));
};

/**
 * Reads migrations, sequences and the selected tables, handing each table
 * to `each` as it is read.
 */
const readDatabase = <A>(
  included: ReadonlyArray<string> | undefined,
  each: (table: string, data: SnapshotTable | undefined) => A,
) =>
  Effect.gen(function* () {
    const names = yield* tableNames;
    const selected =
      included ??
      names.filter(
        (name) =>
          name !== migrationsTable &&
          name !== "__miniflare_do_name" &&
          !name.startsWith("sqlite_") &&
          !name.startsWith("_cf_"),
      );
    const tables: Array<A> = [];
    for (const table of selected) {
      tables.push(each(table, names.includes(table) ? yield* readTable(table) : undefined));
    }
    return {
      migrations: yield* recordedMigrations,
      sequences: yield* readSequences(names, selected),
      tables,
    };
  });

const readTables = (included?: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const { migrations, sequences, tables } = yield* sql.withTransaction(
      readDatabase(included, (table, data) => [table, data] as const),
    );
    return {
      migrations,
      sequences,
      tables: Object.fromEntries(
        tables.flatMap(([table, data]) => (data === undefined ? [] : [[table, data] as const])),
      ),
    } satisfies Snapshot;
  });

/**
 * Reads the project tables in one transaction, without migrating. A
 * database without project tables yields an empty table map.
 */
export const readSnapshot = readTables(snapshotTables);

/** Backs up every application table as it exists at the recorded migrations. */
export const readBackupSnapshot = readTables();

/**
 * The state of a snapshot `readSnapshot` returned: a SHA-256, in hex, over
 * its migrations, sequences and every table's columns and rows. Two snapshots
 * have one state exactly when they hold the same rows and sequences at the
 * same migrations. It is hashed a table at a time, so the whole snapshot is
 * never one string.
 */
export const snapshotState = (snapshot: Snapshot): string =>
  stateOf(
    snapshot.migrations,
    snapshot.sequences,
    snapshotTables.map((table) => tableDigest(table, snapshot.tables[table])),
  );

/** `snapshotState` of the database's rows as they are, hashing each table as it is read. */
const databaseState = Effect.map(
  readDatabase(snapshotTables, tableDigest),
  ({ migrations, sequences, tables }) => stateOf(migrations, sequences, tables),
);

/** A snapshot value as a bound parameter: every host's client binds a `Uint8Array` as a BLOB. */
const fromSnapshotValue = (value: SnapshotValue) =>
  typeof value === "object" && value !== null
    ? Result.getOrThrow(Base64.decode(value.$base64))
    : value;

const invalid = (problem: string) =>
  new SnapshotRefused({ reason: "invalid", message: `the snapshot doesn't load: ${problem}` });

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const isPair = (value: unknown, first: string, second: string) =>
  Array.isArray(value) &&
  value.length === 2 &&
  typeof value[0] === first &&
  typeof value[1] === second;

/**
 * What about a snapshot isn't shaped as one, if anything: it arrives as JSON
 * from another program, and the load reads these fields without checking
 * again. A row's values are left to the schema.
 */
const shapeProblem = (snapshot: unknown): string | undefined => {
  if (!isObject(snapshot)) return "it isn't an object";
  const { migrations, sequences, tables } = snapshot;
  if (!Array.isArray(migrations) || !migrations.every((key) => isPair(key, "number", "string"))) {
    return "its migrations aren't [id, name] pairs";
  }
  if (
    sequences !== undefined &&
    !(
      Array.isArray(sequences) &&
      sequences.every(
        (sequence) => isPair(sequence, "string", "number") && isProjectTable(sequence[0]),
      )
    )
  ) {
    return "its sequences aren't [project table, highest id] pairs";
  }
  if (!isObject(tables)) return "its tables aren't an object";
  for (const [name, table] of Object.entries(tables)) {
    if (
      !isObject(table) ||
      !Array.isArray(table["columns"]) ||
      !table["columns"].every((column) => typeof column === "string") ||
      !Array.isArray(table["rows"]) ||
      !table["rows"].every((row) => Array.isArray(row))
    ) {
      return `its table ${name} isn't {columns: [name, …], rows: [[value, …], …]}`;
    }
  }
  return undefined;
};

const snapshotCompatibility = (snapshot: Snapshot, recorded: Snapshot["migrations"]) => {
  const behind = compareMigrations(snapshot.migrations, recorded);
  if (behind !== "same") {
    return new SnapshotRefused({
      reason: "migrations_differ",
      message: `the snapshot's migrations (${migrationNames(snapshot.migrations).join(", ")}) aren't the destination's (${migrationNames(recorded).join(", ")})${behind === "neither" ? "" : `: the ${behind} is behind`}`,
      behind,
      destination: recorded,
    });
  }
  const unknown = Object.keys(snapshot.tables).filter((table) => !isProjectTable(table));
  if (unknown.length > 0) {
    return new SnapshotRefused({
      reason: "unknown_tables",
      message: `the snapshot has unknown tables: ${unknown.join(", ")}`,
    });
  }
  return undefined;
};

/** Refuses a backup that can't replace all of the current project's tables. */
export const validateRestoreSnapshot = (snapshot: Snapshot, current: Snapshot) => {
  const problem = shapeProblem(snapshot);
  if (problem !== undefined) return invalid(problem);
  const incompatible = snapshotCompatibility(snapshot, current.migrations);
  if (incompatible !== undefined) return incompatible;
  if (snapshot.sequences === undefined) return invalid("its sequences are missing");
  for (const [table, data] of Object.entries(current.tables)) {
    if (JSON.stringify(snapshot.tables[table]?.columns) !== JSON.stringify(data.columns)) {
      return invalid(`its columns for ${table} don't match the destination`);
    }
  }
  return undefined;
};

/**
 * Makes a migrated project database's rows the snapshot's, in one
 * transaction: every project row is deleted and the snapshot's inserted as
 * they were, ids included, and the sequences set to the snapshot's. Returns
 * how many rows each table took. A refusal (`SnapshotRefused`) leaves the
 * database as it was.
 *
 * Without `replace`, the database must have no things (`has_things`). With
 * it, `replace` is the state (`snapshotState`) of the rows to replace, and the
 * load is refused when the database's rows aren't in that state (`changed`):
 * a write since that state was read isn't lost. No write lands between the
 * check and the replace. On the CLI's clients (node:sqlite, bun:sqlite) the
 * transaction takes the write lock when it begins. A Durable Object's client
 * (`@effect/sql-sqlite-do`) has one connection, which the transaction holds
 * until it has committed: a statement from another request on that client
 * waits for it.
 *
 * Refused too unless the snapshot was taken at the migrations the database
 * has run (`migrations_differ`), so every row lands in the columns it was
 * read from; when it has a table that isn't a project's (`unknown_tables`);
 * and when it isn't shaped as a snapshot, the schema refuses a row, or the
 * rows leave an id counter that is missing or below the highest thing id
 * (`invalid`).
 *
 * The id counter keeps its row unless the snapshot has a `counters` table: a
 * snapshot without one, as of a project to create empty, leaves a counter to
 * hand out ids from.
 */
export const loadSnapshot = (snapshot: Snapshot, replace?: string | undefined) =>
  Effect.gen(function* () {
    const problem = shapeProblem(snapshot);
    if (problem !== undefined) return yield* invalid(problem);
    const sql = yield* SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const recorded = yield* recordedMigrations;
        const incompatible = snapshotCompatibility(snapshot, recorded);
        if (incompatible !== undefined) return yield* incompatible;
        if (replace === undefined) {
          if ((yield* sql`SELECT 1 FROM things LIMIT 1`).length > 0) {
            return yield* new SnapshotRefused({
              reason: "has_things",
              message: "the destination already has things",
            });
          }
        } else if ((yield* databaseState) !== replace) {
          return yield* new SnapshotRefused({
            reason: "changed",
            message: "the destination has changed since the state to replace was read",
          });
        }

        // A project with no things can still hold the actors of deleted ones.
        for (const table of snapshotTables.toReversed()) {
          if (table === "counters" && snapshot.tables[table] === undefined) continue;
          yield* sql.unsafe(`DELETE FROM ${table}`);
        }
        yield* sql`DELETE FROM sqlite_sequence`;
        const counts: Record<string, number> = {};
        for (const table of snapshotTables) {
          const data = snapshot.tables[table];
          if (data === undefined) continue;
          const insert = `INSERT INTO ${table} (${data.columns.map(quote).join(", ")}) VALUES (${data.columns.map(() => "?").join(", ")})`;
          // A value that isn't one, or a row the schema refuses: the
          // snapshot is what's wrong.
          const rows = yield* Effect.try({
            try: () => data.rows.map((row) => row.map(fromSnapshotValue)),
            catch: (error) => invalid(messageOf(error)),
          });
          for (const row of rows) {
            yield* Effect.mapError(sql.unsafe(insert, row), (error) => invalid(messageOf(error)));
          }
          counts[table] = rows.length;
        }
        // Inserting a row with its id moved its table's sequence to the
        // highest id loaded; the source's may be higher.
        if (snapshot.sequences !== undefined) {
          yield* sql`DELETE FROM sqlite_sequence`;
          for (const [table, highest] of snapshot.sequences) {
            yield* sql`INSERT INTO sqlite_sequence (name, seq) VALUES (${table}, ${highest})`;
          }
        }
        // The counter hands out the next thing id: without one, or with one
        // behind the things loaded, every later create would fail.
        const [counter] = yield* sql<{
          readonly value: number | null;
          readonly highest: number | null;
        }>`
          SELECT (SELECT value FROM counters WHERE name = 'things') AS value,
                 (SELECT MAX(id) FROM things) AS highest
        `;
        if (counter === undefined || counter.value === null) {
          return yield* invalid("it has no things id counter");
        }
        if (counter.highest !== null && counter.value < counter.highest) {
          return yield* invalid(
            `its things id counter (${counter.value}) is below its highest thing id (${counter.highest})`,
          );
        }
        return counts;
      }),
    );
  });
