// SQLite holds the store reservation. The JSON lock advertises startup and readiness.
import { Effect, Layer, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { SqlClient } from "effect/sql/SqlClient";
import { layerSqlite } from "./ProjectDatabase.ts";
import { readFile } from "node:fs/promises";

export const LockInfo = Schema.Struct({
  pid: Schema.Int.check(Schema.isGreaterThan(0)),
  port: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
  host: Schema.optionalKey(Schema.String),
  guarded: Schema.optionalKey(Schema.Literal(true)),
});
export type LockInfo = typeof LockInfo.Type;

const decodeLock = Schema.decodeUnknownOption(Schema.fromJsonString(LockInfo));

const parseLock = (text: string): LockInfo | undefined => {
  const decoded = decodeLock(text);
  return decoded._tag === "Some" ? decoded.value : undefined;
};

/** The lock's contents, or `undefined` when it's missing or unreadable. */
export const readLock = (path: string): Effect.Effect<LockInfo | undefined> =>
  Effect.promise(() => readFile(path, "utf8").then(parseLock, () => undefined));

const lockError = (path: string, cause: unknown) => new Error(`lockfile ${path}: ${String(cause)}`);

const withLockFile = <A>(path: string, info: LockInfo, use: (temporary: string) => A): A => {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(info), { flag: "wx" });
    return use(temporary);
  } finally {
    rmSync(temporary, { force: true });
  }
};

const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

// Leave the guard file in place so every process locks the same inode.
// Closing the scoped connection releases the reservation even after a crash.
const beginReservation = (path: string) =>
  Effect.gen(function* () {
    const db = yield* Layer.build(layerSqlite(`${path}.guard`, false, 0));
    const sql = yield* Effect.provide(SqlClient, db);
    return yield* sql`BEGIN IMMEDIATE`.pipe(
      Effect.as(true),
      Effect.catchIf(
        (error) => error.reason._tag === "LockTimeoutError",
        () => Effect.succeed(false),
      ),
      Effect.mapError((cause) => lockError(path, cause)),
    );
  });

const legacyServer = (info: LockInfo) => {
  if (!processAlive(info.pid) || info.port === undefined) return Effect.succeed(false);
  return Effect.promise(() =>
    fetch(`${serverOrigin(info.host ?? "127.0.0.1", info.port!)}/_/version`, {
      signal: AbortSignal.timeout(500),
    }).then(
      (response) => response.ok,
      () => false,
    ),
  );
};

/** Reserves the store until scope exit, or reports the current owner if known. */
export const reserveLock = (path: string) =>
  Effect.gen(function* () {
    if (!(yield* beginReservation(path))) {
      return { acquired: false, running: yield* readLock(path) } as const;
    }
    const previous = yield* readLock(path);
    if (previous === undefined && existsSync(path)) {
      return yield* Effect.fail(lockError(path, "unreadable lock; inspect it before serving"));
    }
    if (previous !== undefined && !previous.guarded && (yield* legacyServer(previous))) {
      return { acquired: false, running: previous } as const;
    }
    yield* Effect.acquireRelease(writeLock(path, {}), () =>
      Effect.sync(() => rmSync(path, { force: true })),
    );
    return { acquired: true } as const;
  });

const writeLock = (path: string, address: Omit<LockInfo, "pid" | "guarded">) =>
  Effect.try({
    try: () =>
      withLockFile(path, { pid: process.pid, guarded: true, ...address }, (temporary) =>
        renameSync(temporary, path),
      ),
    catch: (cause) => lockError(path, cause),
  });

/** Publishes the listening address atomically once startup completes. */
export const publishLock = (
  path: string,
  address: { readonly port: number; readonly host?: string },
) => writeLock(path, address);

/** The server the lock names after it starts listening. */
export const liveServer = (path: string) =>
  Effect.gen(function* () {
    const info = yield* readLock(path);
    if (info?.port === undefined) return undefined;
    const live = info.guarded
      ? existsSync(`${path}.guard`) &&
        (yield* beginReservation(path).pipe(
          Effect.scoped,
          Effect.map((acquired) => !acquired),
          Effect.orElseSucceed(() => false),
        ))
      : yield* legacyServer(info);
    return live ? { ...info, port: info.port } : undefined;
  });

export const serverOrigin = (host: string, port: number) =>
  `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
