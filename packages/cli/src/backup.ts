// Backups of one project's database: a directory of self-contained snapshots
// named `things-<UTC time>-<reason>.db`.
import { Data, Effect, Result } from "effect";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describeCause } from "./describeCause.ts";

/**
 * Why a backup was taken: `manual` by `things backup create` and by `things
 * push` for the rows it sends, `periodic` by `things serve`, `premigrate`
 * before migrating a database that existed, `prepull` by `things pull
 * --replace` before it replaces the project's rows. A `prepull` backup is the
 * only copy of the rows a pull replaced, so retention leaves it alone
 * (`prune`): it lasts until someone deletes it.
 */
export type Reason = "manual" | "periodic" | "premigrate" | "prepull";
const reasons: ReadonlyArray<string> = ["manual", "periodic", "premigrate", "prepull"];

/** A periodic backup is due when the newest one is older than this. */
export const interval = 2 * 60 * 60 * 1000;

const hour = 60 * 60 * 1000;

/** A backup that exists (or existed, for one `prune` deleted). */
export interface BackupFile {
  readonly path: string;
  readonly reason: Reason;
  /** When it was taken, to the second, as `2026-07-08T12:00:00Z`. */
  readonly created_at: string;
  readonly size: number;
}

/** A backup couldn't be created, listed or pruned. */
export class BackupError extends Data.TaggedError("BackupError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

const failure = (message: string) => (cause: unknown) =>
  new BackupError({
    message: `${message}: ${cause instanceof Error ? cause.message : String(cause)}`,
    cause,
  });

const truncateToSecond = (time: number) => Math.floor(time / 1000) * 1000;

/** `2026-07-08T12:00:00Z`: RFC 3339 in UTC, to the second. */
export const formatTime = (time: number) => new Date(time).toISOString().replace(/\.\d{3}Z$/, "Z");

const stamp = (time: number) => formatTime(time).replaceAll("-", "").replaceAll(":", "");

const stampedName = (time: number, label: string) => `things-${stamp(time)}-${label}.db`;

/** The file name of a backup taken at `time` for `reason`. */
export const backupName = (time: number, reason: Reason) => stampedName(time, reason);

const namePattern = /^things-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-([a-z]+)\.db$/;

/** The time and reason a backup's file name records, or `undefined` for any other file. */
export const parseName = (
  name: string,
): { readonly time: number; readonly reason: Reason } | undefined => {
  const match = namePattern.exec(name);
  if (match === null) return undefined;
  const [, year, month, day, hours, minutes, seconds, reason] = match;
  if (reason === undefined || !reasons.includes(reason)) return undefined;
  const time = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hours),
    Number(minutes),
    Number(seconds),
  );
  // Date.UTC rolls an out-of-range field over (month 13, second 60); a name
  // with one isn't a backup's.
  return backupName(time, reason as Reason) === name
    ? { time, reason: reason as Reason }
    : undefined;
};

/** The directory's backups, newest first. A missing directory has none. */
export const list = (backups: string): Effect.Effect<ReadonlyArray<BackupFile>, BackupError> =>
  Effect.try({
    try: () => {
      if (!existsSync(backups)) return [];
      const files: Array<{ readonly time: number; readonly file: BackupFile }> = [];
      for (const entry of readdirSync(backups, { withFileTypes: true })) {
        const parsed = parseName(entry.name);
        if (parsed === undefined || !entry.isFile()) continue;
        const path = join(backups, entry.name);
        files.push({
          time: parsed.time,
          file: {
            path,
            reason: parsed.reason,
            created_at: formatTime(parsed.time),
            size: statSync(path).size,
          },
        });
      }
      return files.toSorted((a, b) => b.time - a.time).map(({ file }) => file);
    },
    catch: failure(`backup: read directory ${backups}`),
  });

/** Whether `error`, or what caused it, is SQLite refusing to `VACUUM INTO` a path that exists. */
const outputExists = (error: unknown) =>
  describeCause(error).includes("output file already exists");

/**
 * Writes one database file named `things-<UTC time>-<label>.db` into `folder`,
 * created if missing, and returns its path and the time in its name.
 * `vacuumInto` writes the file with `VACUUM INTO`, which makes one
 * self-contained file in rollback-journal mode whatever its source, and
 * refuses a path where a database is. A name already taken, by a file there
 * before or by one another process has written since, moves the time a second
 * later, up to a minute. A failed write's file is left for whoever reads the
 * error: this never removes a file, which may be another writer's.
 */
export const writeStamped = <E, R>(
  folder: string,
  label: string,
  now: number,
  vacuumInto: (path: string) => Effect.Effect<unknown, E, R>,
): Effect.Effect<{ readonly path: string; readonly time: number }, E | BackupError, R> =>
  Effect.gen(function* () {
    yield* Effect.try({
      try: () => mkdirSync(folder, { recursive: true, mode: 0o700 }),
      catch: failure(`backup: create directory ${folder}`),
    });
    for (let offset = 0; offset < 60; offset++) {
      const time = truncateToSecond(now) + offset * 1000;
      const path = join(folder, stampedName(time, label));
      if (existsSync(path)) continue;
      const written = yield* Effect.result(vacuumInto(path));
      if (Result.isFailure(written)) {
        if (outputExists(written.failure)) continue;
        return yield* Effect.fail(written.failure);
      }
      yield* Effect.try({
        try: () => chmodSync(path, 0o600),
        catch: failure(`backup: set the mode of ${path}`),
      });
      return { path, time };
    }
    return yield* new BackupError({ message: `no available timestamped path in ${folder}` });
  });

/**
 * Snapshots `database` into `backups` with `VACUUM INTO`, which reads one
 * consistent snapshot through its own connection, so it runs beside a server
 * writing the database, and writes no rows. Opening and closing the
 * connection may still recover or checkpoint the source, as any connection's
 * can. It isn't read-only: bun's SQLite then can't read a WAL database whose
 * `-wal` and `-shm` files are gone, as they are after the last connection to
 * it closes, and `PRAGMA query_only` refuses `VACUUM INTO`. The file is
 * named and written by `writeStamped`.
 */
export const create = (
  database: string,
  backups: string,
  reason: Reason,
  now: number,
): Effect.Effect<BackupFile, BackupError> =>
  Effect.gen(function* () {
    const wrap = failure(`backup: create in ${backups}`);
    const source = yield* Effect.acquireRelease(
      Effect.try({
        try: () => {
          if (!existsSync(database)) throw new Error(`no database at ${database}`);
          return new DatabaseSync(database, { timeout: 5000 });
        },
        catch: wrap,
      }),
      (source) => Effect.sync(() => source.close()),
    );
    const { path, time } = yield* writeStamped(backups, reason, now, (path) =>
      Effect.try({ try: () => source.prepare("VACUUM INTO ?").run(path), catch: (cause) => cause }),
    ).pipe(Effect.mapError((cause) => (cause instanceof BackupError ? cause : wrap(cause))));
    return { path, reason, created_at: formatTime(time), size: statSync(path).size };
  }).pipe(Effect.scoped);

/** Whether a periodic backup is due: none exists, or the newest is older than `interval`. */
export const due = (backups: string, now: number): Effect.Effect<boolean, BackupError> =>
  Effect.map(list(backups), (files) => {
    const newest = files.find((file) => file.reason === "periodic");
    return newest === undefined || now - Date.parse(newest.created_at) > interval;
  });

/**
 * Applies retention and returns what it deleted, oldest first. It keeps every
 * backup from the last 24 hours, then the newest per UTC day until 72 hours
 * old, and deletes the rest. A `prepull` backup takes no part: it is never
 * deleted, and never the one kept for its day.
 */
export const prune = (
  backups: string,
  now: number,
): Effect.Effect<ReadonlyArray<BackupFile>, BackupError> =>
  Effect.flatMap(list(backups), (newestFirst) =>
    Effect.try({
      try: () => {
        const oldestFirst = newestFirst
          .filter((file) => file.reason !== "prepull")
          .toSorted(
            (a, b) =>
              Date.parse(a.created_at) - Date.parse(b.created_at) || a.path.localeCompare(b.path),
          );
        const age = (file: BackupFile) => now - Date.parse(file.created_at);
        const keep = new Set<string>();
        const newestByDay = new Map<string, BackupFile>();
        for (const file of oldestFirst) {
          if (age(file) < 24 * hour) {
            keep.add(file.path);
            continue;
          }
          // Oldest first, so the last one seen for a day is its newest.
          newestByDay.set(file.created_at.slice(0, 10), file);
        }
        for (const file of newestByDay.values()) {
          if (age(file) < 72 * hour) keep.add(file.path);
        }
        const deleted: Array<BackupFile> = [];
        for (const file of oldestFirst) {
          if (keep.has(file.path)) continue;
          try {
            rmSync(file.path);
          } catch (error) {
            throw new BackupError({
              message: `backup: remove ${file.path}: ${String(error)}`,
              cause: error,
            });
          }
          deleted.push(file);
        }
        return deleted;
      },
      catch: (error) =>
        error instanceof BackupError ? error : failure(`backup: prune ${backups}`)(error),
    }),
  );

/**
 * The periodic policy: a backup when one is due, then retention. Returns the
 * backup it took, if any.
 */
export const runPeriodic = (
  database: string,
  backups: string,
  now: number,
): Effect.Effect<BackupFile | undefined, BackupError> =>
  Effect.gen(function* () {
    const created = (yield* due(backups, now))
      ? yield* create(database, backups, "periodic", now)
      : undefined;
    yield* prune(backups, now);
    return created;
  });
