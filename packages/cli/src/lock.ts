// The store directory's lockfile: the running server's pid and port, so a
// second `things serve` on the same directory finds the first and stops.
import { Effect, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";

export const LockInfo = Schema.Struct({
  pid: Schema.Int.check(Schema.isGreaterThan(0)),
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
});
export type LockInfo = typeof LockInfo.Type;

const decodeLock = Schema.decodeUnknownOption(Schema.fromJsonString(LockInfo));

/** The lock's contents, or `undefined` when it's missing or unreadable. */
export const readLock = (path: string): Effect.Effect<LockInfo | undefined> =>
  Effect.promise(() => readFile(path, "utf8").catch(() => "")).pipe(
    Effect.map((text) => {
      const decoded = decodeLock(text);
      return decoded._tag === "Some" ? decoded.value : undefined;
    }),
  );

/** Writes the lock through a temporary file, so a reader never sees half of it. */
export const writeLock = (path: string, info: LockInfo): Effect.Effect<void, Error> =>
  Effect.tryPromise({
    try: async () => {
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify(info));
        await rename(temporary, path);
      } finally {
        await rm(temporary, { force: true });
      }
    },
    catch: (cause) => new Error(`write ${path}: ${String(cause)}`),
  });

/**
 * Removes the lock while it still names this process. Two servers started at
 * once can both write it; the one that loses the port exits, and this keeps
 * its exit from removing the winner's lock.
 */
export const removeLockIfOwned = (path: string): Effect.Effect<void> =>
  Effect.flatMap(readLock(path), (info) =>
    info !== undefined && info.pid !== process.pid
      ? Effect.void
      : Effect.promise(() => rm(path, { force: true })),
  );

const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * The server the lock names, if it's really running: its pid is alive and a
 * things server answers on its port. A stale lock (a dead pid, or a port now
 * held by something else) reads as no server.
 */
export const liveServer = (path: string): Effect.Effect<LockInfo | undefined> =>
  Effect.flatMap(readLock(path), (info) => {
    if (info === undefined || !processAlive(info.pid)) return Effect.succeed(undefined);
    return Effect.promise(() =>
      fetch(`http://127.0.0.1:${info.port}/_/version`, { signal: AbortSignal.timeout(500) }).then(
        (response) => (response.ok ? info : undefined),
        () => undefined,
      ),
    );
  });
