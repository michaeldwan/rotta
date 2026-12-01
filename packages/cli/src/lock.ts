// The store directory's lockfile. The pid reserves the store during startup;
// the bound port is published once the server is ready.
import { Effect, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { linkSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";

export const LockInfo = Schema.Struct({
  pid: Schema.Int.check(Schema.isGreaterThan(0)),
  port: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
  host: Schema.optionalKey(Schema.String),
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

const isMissing = (cause: unknown) => (cause as NodeJS.ErrnoException).code === "ENOENT";

const readLockText = (path: string) => {
  try {
    return readFileSync(path, "utf8");
  } catch (cause) {
    if (!isMissing(cause)) throw cause;
    return undefined;
  }
};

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

/**
 * Reserves the store until the scope ends, or returns its current owner.
 * An exclusive hard link keeps concurrent starts from overwriting a lock.
 * An HTTP readiness or auth failure doesn't make a running process stale.
 */
export const reserveLock = (path: string) =>
  Effect.acquireRelease(
    Effect.try({
      try: () =>
        withLockFile(path, { pid: process.pid }, (temporary): LockInfo | undefined => {
          while (true) {
            try {
              linkSync(temporary, path);
              return undefined;
            } catch (cause) {
              if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
            }
            const text = readLockText(path);
            if (text === undefined) continue;
            const info = parseLock(text);
            if (info === undefined) throw new Error("unreadable lock; inspect it before serving");
            if (processAlive(info.pid)) return info;
            // A competing process may already have reclaimed this stale lock.
            if (readLockText(path) === text) rmSync(path, { force: true });
          }
        }),
      catch: (cause) => lockError(path, cause),
    }),
    (running) =>
      running === undefined
        ? Effect.sync(() => {
            const text = readLockText(path);
            if (text !== undefined && parseLock(text)?.pid === process.pid) {
              rmSync(path, { force: true });
            }
          })
        : Effect.void,
  );

/** Publishes the listening address atomically once startup completes. */
export const publishLock = (
  path: string,
  address: { readonly port: number; readonly host?: string },
) =>
  Effect.try({
    try: () =>
      withLockFile(path, { pid: process.pid, ...address }, (temporary) =>
        renameSync(temporary, path),
      ),
    catch: (cause) => lockError(path, cause),
  });

/** The server the lock names after it starts listening. */
export const liveServer = (path: string) =>
  Effect.map(readLock(path), (info) =>
    info?.port !== undefined && processAlive(info.pid) ? { ...info, port: info.port } : undefined,
  );

export const serverOrigin = (host: string, port: number) =>
  `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
