// Stored sign-ins: what `rotta login` saves for each server, and what the
// relay signs its requests with. One file serves every harness on the
// machine, since each runs the same relay.
//
// The file is `credentials.json` beside the config file (config.ts), with
// mode 0600 in a directory with mode 0700, replaced whole by a rename so a
// reader never sees half a file. It's keyed by the server's origin, the
// resource a sign-in is granted for (signIn.ts).
//
// Several relays run at once, one per session, and can find the same access
// token expired together. Cloudflare Access rotates the refresh token on each
// refresh, so of two refreshes with the same token only the first works, and
// the second relay would be signed out. So a refresh holds a lock file, and
// after taking it reads the file again: a token another relay refreshed
// meanwhile is used as it is.
import { refreshAuthorization } from "@modelcontextprotocol/sdk/client/auth.js";
import {
  InvalidClientError,
  InvalidGrantError,
  UnauthorizedClientError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type {
  AuthorizationServerMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { isObject } from "@rotta/core";
import { isLoopbackHost } from "@rotta/server";
import { Clock, Data, Effect, FileSystem, Option, Path, Semaphore } from "effect";
import type { PlatformError } from "effect/PlatformError";
import type { ChildProcessSpawner } from "effect/process";
import { randomBytes } from "node:crypto";
import { configFile, isNotFound, writeFileAtomic } from "./config.ts";
import { describeCause } from "./describeCause.ts";
import { runProgram } from "./runProgram.ts";
import type { SignedIn } from "./signIn.ts";

/** One server's stored sign-in. */
export interface StoredSignIn {
  readonly access_token: string;
  /** When the access token expires, in ms since the epoch; unknown when absent. */
  readonly expires_at?: number;
  readonly refresh_token?: string;
  readonly scope?: string;
  readonly client_id: string;
  readonly issuer: string;
  readonly metadata: AuthorizationServerMetadata;
  readonly resource: string;
  /** When this sign-in was made or last refreshed, in ms since the epoch. */
  readonly saved_at: number;
}

export interface CredentialsFile {
  /** Sign-ins by server origin. */
  readonly servers: Readonly<Record<string, StoredSignIn>>;
}

/** A credentials file that couldn't be read or written, or a lock that couldn't be taken. */
export class CredentialsError extends Data.TaggedError("CredentialsError")<{
  readonly message: string;
}> {}

/** What reading and writing the credentials file needs. */
type Files = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner;

/** `credentials.json` beside the config file. */
export const credentialsFile = (
  env: NodeJS.ProcessEnv = process.env,
): Effect.Effect<string, never, Path.Path> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    return path.join(path.dirname(yield* configFile(env)), "credentials.json");
  });

/** A server URL's origin, the key its sign-in is stored under. */
export const originOf = (url: string): string => new URL(url).origin;

/** The fix for a server with no usable sign-in. */
export const loginFix = (url: string): string => `run \`rotta login ${originOf(url)}\``;

/** The file's sign-ins, none when it's missing, and why it's unusable when it is. */
interface Found {
  readonly content: CredentialsFile;
  readonly error?: string;
}

const read = (file: string): Effect.Effect<Found, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.readFileString(file).pipe(
      Effect.map((text): Found => {
        try {
          const parsed: unknown = JSON.parse(text);
          if (isObject(parsed) && isObject(parsed["servers"])) {
            return { content: { servers: parsed["servers"] as CredentialsFile["servers"] } };
          }
        } catch {}
        return { content: { servers: {} }, error: `${file} isn't a credentials file` };
      }),
      Effect.catch((error) =>
        Effect.succeed<Found>(
          isNotFound(error)
            ? { content: { servers: {} } }
            : {
                content: { servers: {} },
                error: `${file} can't be read: ${describeCause(error)}`,
              },
        ),
      ),
    );
  });

const write = (file: string, content: CredentialsFile) =>
  writeFileAtomic(file, `${JSON.stringify(content, null, 2)}\n`, 0o600);

/** A write to the credentials file that failed. */
const writeFailed = (file: string) => (error: PlatformError) =>
  new CredentialsError({ message: `write ${file}: ${describeCause(error)}` });

/** How long a lock may be held before another process takes it over. */
const lockStaleMs = 60_000;
/** How long a refresh may take, kept well inside `lockStaleMs`. */
const refreshTimeoutMs = 20_000;

/**
 * Whether the process `pid` is running on this machine, asked with `kill -0`.
 * A process of another user's answers "not permitted", and is running. When
 * `kill` can't run, the owner counts as running, so the lock is taken over
 * only once it's older than `lockStaleMs`.
 */
const running = (
  pid: number,
): Effect.Effect<boolean, never, ChildProcessSpawner.ChildProcessSpawner> =>
  // This process's own lock is held by one of its fibers.
  pid === process.pid
    ? Effect.succeed(true)
    : runProgram("kill", ["-0", String(pid)], { captureStderr: true, timeout: "5 seconds" }).pipe(
        Effect.map(({ exitCode, stderr }) => exitCode === 0 || /not permitted/i.test(stderr)),
        Effect.orElseSucceed(() => true),
      );

/** The owner's pid in a lock, or undefined when it isn't written (yet). */
const lockOwner = (lock: string): Effect.Effect<number | undefined, never, Files> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const text = yield* fs.readFileString(path.join(lock, "pid")).pipe(Effect.option);
    if (Option.isNone(text)) return undefined;
    const pid = Number(text.value);
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  });

/**
 * Whether a lock was left behind: its owner has exited, or it's older than
 * `lockStaleMs`, as one whose owner died before writing its pid is. Its
 * owner is read twice, so a lock another process has just taken over isn't
 * taken for the stale one it replaced.
 */
const stale = (lock: string): Effect.Effect<boolean, never, Files> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const info = yield* fs.stat(lock).pipe(Effect.option);
    if (Option.isNone(info)) return false;
    const now = yield* Clock.currentTimeMillis;
    const age = now - Option.match(info.value.mtime, { onNone: () => now, onSome: Number });
    const owner = yield* lockOwner(lock);
    const left = age > lockStaleMs || (owner !== undefined && !(yield* running(owner)));
    return left && (yield* lockOwner(lock)) === owner;
  });

/**
 * Takes `lock` once: makes it and writes this process's pid into it. False
 * when another process holds it.
 */
const takeLock = (lock: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const made = yield* fs.makeDirectory(lock, { mode: 0o700 }).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        error.reason._tag === "AlreadyExists" ? Effect.succeed(false) : Effect.fail(error),
      ),
    );
    if (made) yield* fs.writeFileString(path.join(lock, "pid"), `${process.pid}\n`);
    return made;
  });

/**
 * Takes over a lock left behind by renaming it aside, which only one process
 * can do. Between the check and the rename, another process may have taken
 * over the stale lock and made a live one: that one is put back.
 */
const takeOver = (lock: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const suffix = yield* Effect.sync(() => randomBytes(4).toString("hex"));
    const aside = `${lock}.stale.${process.pid}.${suffix}`;
    // The loser of the rename tries again.
    const renamed = yield* fs.rename(lock, aside).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (!renamed) return;
    const removeAside = Effect.ignore(fs.remove(aside, { recursive: true, force: true }));
    if (yield* stale(aside)) yield* removeAside;
    else yield* fs.rename(aside, lock).pipe(Effect.catch(() => removeAside));
  });

/**
 * One permit per lock file for this process. The lock's pid can't tell two
 * of this process's own calls apart, and the steps that check and take over
 * a lock left behind run one after another with waits between them, so this
 * process's calls take the lock one at a time.
 */
const holders = new Map<string, Semaphore.Semaphore>();

const holderOf = (lock: string): Semaphore.Semaphore => {
  let holder = holders.get(lock);
  if (holder === undefined) {
    holder = Semaphore.makeUnsafe(1);
    holders.set(lock, holder);
  }
  return holder;
};

/**
 * Runs `run` holding `credentials.json.lock`, waiting up to `waitMs` for it.
 * The lock is a directory, made atomically, holding its owner's pid. One
 * whose owner has exited, or older than `lockStaleMs`, is taken over
 * (`takeOver`). When `run` ends, the lock is removed only if it still holds
 * this process's pid, so a holder that was suspended past `lockStaleMs`
 * doesn't remove the lock of whoever took over. This process's calls take
 * it one at a time (`holderOf`): each waits for its permit, then for the
 * lock, both within `waitMs`. Waiting can be interrupted; taking the permit
 * and the lock can't, so an interrupted wait leaves neither held.
 */
export const withCredentialsLock = <A, E, R>(
  file: string,
  run: Effect.Effect<A, E, R>,
  waitMs = 30_000,
): Effect.Effect<A, E | CredentialsError, R | Files> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const lock = `${file}.lock`;
    const lockFailed = (error: PlatformError) =>
      new CredentialsError({ message: `${lock} couldn't be taken: ${describeCause(error)}` });
    yield* fs
      .makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 })
      .pipe(Effect.mapError(lockFailed));
    const deadline = (yield* Clock.currentTimeMillis) + waitMs;
    const release = Effect.gen(function* () {
      if ((yield* lockOwner(lock)) === process.pid) {
        yield* Effect.ignore(fs.remove(lock, { recursive: true, force: true }));
      }
    });
    const holder = holderOf(lock);
    let permitted = false;
    const giveBack = Effect.suspend(() => {
      if (!permitted) return Effect.void;
      permitted = false;
      return Effect.asVoid(holder.release(1));
    });
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        for (;;) {
          if (!permitted) permitted = yield* holder.takeIfAvailable(1);
          if (permitted) {
            if (yield* takeLock(lock).pipe(Effect.mapError(lockFailed))) break;
            if (yield* stale(lock)) {
              yield* takeOver(lock);
              continue;
            }
          }
          if ((yield* Clock.currentTimeMillis) > deadline) {
            const holds = permitted ? "another process" : "another call in this process";
            return yield* new CredentialsError({ message: `${lock} is held by ${holds}` });
          }
          yield* restore(Effect.sleep(50));
        }
        return yield* restore(run).pipe(Effect.ensuring(release));
      }).pipe(Effect.ensuring(giveBack)),
    );
  });

const stored = (
  client: Pick<StoredSignIn, "client_id" | "issuer" | "metadata" | "resource">,
  tokens: OAuthTokens,
  previousRefresh: string | undefined,
  now: number,
): StoredSignIn => {
  // A refresh that returns no new refresh token keeps the old one.
  const refresh = tokens.refresh_token ?? previousRefresh;
  return {
    access_token: tokens.access_token,
    ...(tokens.expires_in !== undefined ? { expires_at: now + tokens.expires_in * 1000 } : {}),
    ...(refresh !== undefined ? { refresh_token: refresh } : {}),
    ...(tokens.scope !== undefined ? { scope: tokens.scope } : {}),
    client_id: client.client_id,
    issuer: client.issuer,
    metadata: client.metadata,
    resource: client.resource,
    saved_at: now,
  };
};

/**
 * Stores a sign-in for the server at `url`'s origin, replacing any before it,
 * and returns the file. A credentials file that can't be read is replaced.
 */
export const saveSignIn = (
  url: string,
  signedIn: SignedIn,
  env: NodeJS.ProcessEnv = process.env,
): Effect.Effect<string, CredentialsError, Files> =>
  Effect.gen(function* () {
    const file = yield* credentialsFile(env);
    const entry = stored(
      {
        client_id: signedIn.clientId,
        issuer: signedIn.issuer,
        metadata: signedIn.metadata,
        resource: signedIn.resource,
      },
      signedIn.tokens,
      undefined,
      yield* Clock.currentTimeMillis,
    );
    yield* withCredentialsLock(
      file,
      Effect.gen(function* () {
        const { servers } = (yield* read(file)).content;
        yield* write(file, { servers: { ...servers, [originOf(url)]: entry } }).pipe(
          Effect.mapError(writeFailed(file)),
        );
      }),
    );
    return file;
  });

/** Forgets the sign-in for the server at `url`'s origin. Whether there was one. */
export const removeSignIn = (
  url: string,
  env: NodeJS.ProcessEnv = process.env,
): Effect.Effect<boolean, CredentialsError, Files> =>
  Effect.gen(function* () {
    const file = yield* credentialsFile(env);
    return yield* withCredentialsLock(
      file,
      Effect.gen(function* () {
        const { content, error } = yield* read(file);
        if (error) return yield* new CredentialsError({ message: `${error}; fix or remove it` });
        const { [originOf(url)]: removed, ...rest } = content.servers;
        if (removed === undefined) return false;
        yield* write(file, { servers: rest }).pipe(Effect.mapError(writeFailed(file)));
        return true;
      }),
    );
  });

/** A server's stored sign-in as `readSignIn` finds it. */
export interface FoundSignIn {
  /** The credentials file. */
  readonly file: string;
  /** The sign-in, when the file holds one for the server. */
  readonly entry?: StoredSignIn;
  /** Why the file can't be used, when it can't. */
  readonly error?: string;
}

/** Whether a stored entry has the fields status and doctor read, of the right types. */
const wellFormed = (entry: unknown): entry is StoredSignIn =>
  isObject(entry) &&
  typeof entry["access_token"] === "string" &&
  // An expiry is a time a Date can hold, which every finite number isn't.
  (entry["expires_at"] === undefined ||
    (typeof entry["expires_at"] === "number" &&
      !Number.isNaN(new Date(entry["expires_at"]).getTime()))) &&
  (entry["refresh_token"] === undefined || typeof entry["refresh_token"] === "string");

/**
 * The stored sign-in for the server at `url`'s origin, as it is: read only,
 * never refreshed, with why the file can't be used when it can't.
 */
export const readSignIn = (
  url: string,
  env: NodeJS.ProcessEnv = process.env,
): Effect.Effect<FoundSignIn, never, Files> =>
  Effect.gen(function* () {
    const file = yield* credentialsFile(env);
    const { content, error } = yield* read(file);
    const origin = originOf(url);
    const entry: unknown = content.servers[origin];
    if (entry === undefined || error) return { file, ...(error ? { error } : {}) };
    if (!wellFormed(entry)) {
      return { file, error: `${file} holds a sign-in for ${origin} that rotta can't read` };
    }
    return { file, entry };
  });

/** The stored sign-in for the server at `url`'s origin, as it is, without refreshing it. */
export const storedSignIn = (
  url: string,
  env: NodeJS.ProcessEnv = process.env,
): Effect.Effect<StoredSignIn | undefined, never, Files> =>
  Effect.map(readSignIn(url, env), (found) => found.entry);

/**
 * How a request to the server at a URL is signed in:
 *
 * - `none`: a loopback server (`cf dev`), which needs no sign-in;
 * - `bearer`: the stored access token, refreshed first when it has expired or
 *   is the `stale` one the server just refused;
 * - `signed-out`: no usable sign-in; `fix` names `rotta login`;
 * - `unavailable`: the sign-in needed refreshing and the authorization server
 *   couldn't be reached or failed. The stored sign-in is kept, so a later
 *   call can try again.
 */
export type Authorization =
  | { readonly kind: "none" }
  | {
      readonly kind: "bearer";
      /** The access token, sent as `authorization: Bearer <token>`. */
      readonly token: string;
      /** Set when the token was renewed but couldn't be saved. */
      readonly warning?: string;
    }
  | { readonly kind: "signed-out"; readonly reason: string; readonly fix: string }
  | { readonly kind: "unavailable"; readonly reason: string };

export interface AuthorizeOptions {
  readonly env?: NodeJS.ProcessEnv | undefined;
  /** For requests to the authorization server. Default: `fetch`. */
  readonly fetchFn?: FetchLike | undefined;
  /** An access token the server refused: refresh rather than use it again. */
  readonly stale?: string | undefined;
  /** How long to wait for the lock. Default: 30 seconds. */
  readonly lockWaitMs?: number | undefined;
}

/** How long before its expiry a token is refreshed, so it doesn't lapse in flight. */
const expiryMarginMs = 60_000;

/** Whether a refresh failed because the grant is gone, not for a reason that may pass. */
const grantRefused = (error: unknown): boolean =>
  error instanceof InvalidGrantError ||
  error instanceof InvalidClientError ||
  error instanceof UnauthorizedClientError;

/**
 * The authorization for a request to the server at `url`, from the stored
 * sign-in, refreshed under the lock when it has expired. Never opens a
 * browser: when there's no usable sign-in, the result says to run
 * `rotta login`.
 */
export const authorize = (
  url: string,
  options: AuthorizeOptions = {},
): Effect.Effect<Authorization, never, Files> =>
  Effect.gen(function* () {
    if (isLoopbackHost(new URL(url).host)) return { kind: "none" } as const;
    const env = options.env ?? process.env;
    const origin = originOf(url);
    const file = yield* credentialsFile(env);
    const fix = loginFix(url);
    const usable = (entry: StoredSignIn, now: number): boolean =>
      entry.access_token !== options.stale &&
      (entry.expires_at === undefined || entry.expires_at - expiryMarginMs > now);
    const bearer = (entry: StoredSignIn): Extract<Authorization, { kind: "bearer" }> => ({
      kind: "bearer",
      token: entry.access_token,
    });
    // What a sign-in that isn't usable as it is comes to, before refreshing.
    const unusable = (found: Found) =>
      Effect.map(Clock.currentTimeMillis, (now): Authorization | StoredSignIn => {
        if (found.error) return { kind: "signed-out", reason: found.error, fix };
        const entry: unknown = found.content.servers[origin];
        if (entry === undefined)
          return { kind: "signed-out", reason: `not signed in to ${origin}`, fix };
        if (!wellFormed(entry)) {
          return {
            kind: "signed-out",
            reason: `${file} holds a sign-in for ${origin} that rotta can't read`,
            fix,
          };
        }
        if (usable(entry, now)) return bearer(entry);
        if (entry.refresh_token === undefined) {
          return {
            kind: "signed-out",
            reason: `the sign-in to ${origin} has expired, and the server gave no refresh token to renew it`,
            fix,
          };
        }
        return entry;
      });
    const first = yield* unusable(yield* read(file));
    if ("kind" in first) return first;
    const fetchFn = options.fetchFn ?? fetch;
    const refresh = Effect.gen(function* () {
      // Another relay may have refreshed it while this one waited for the lock.
      const entry = yield* unusable(yield* read(file));
      if ("kind" in entry) return entry;
      const refreshed = yield* Effect.tryPromise({
        try: () =>
          refreshAuthorization(entry.issuer, {
            metadata: entry.metadata,
            clientInformation: { client_id: entry.client_id },
            refreshToken: entry.refresh_token!,
            // The audience string as advertised, not re-serialized.
            resource: entry.resource,
            fetchFn: (input, init) =>
              fetchFn(input, { ...init, signal: AbortSignal.timeout(refreshTimeoutMs) }),
          }),
        catch: (error) => error,
      }).pipe(Effect.result);
      if (refreshed._tag === "Failure") {
        const error = refreshed.failure;
        const message = (error as Error).message || (error as Error).name;
        // Another process may have renewed it with the same refresh token
        // first, as when two relays each took over a lock left behind: use
        // what that one saved.
        const saved = (yield* read(file)).content.servers[origin];
        if (
          grantRefused(error) &&
          saved !== undefined &&
          saved.refresh_token !== entry.refresh_token &&
          usable(saved, yield* Clock.currentTimeMillis)
        ) {
          return bearer(saved);
        }
        return grantRefused(error)
          ? ({
              kind: "signed-out",
              reason: `the sign-in to ${origin} has expired and the server refused to renew it: ${message}`,
              fix,
            } as const)
          : ({
              kind: "unavailable",
              reason: `the sign-in to ${origin} needs renewing, and renewing it failed: ${message}`,
            } as const);
      }
      const renewed = stored(
        entry,
        refreshed.success,
        entry.refresh_token,
        yield* Clock.currentTimeMillis,
      );
      const servers = (yield* read(file)).content.servers;
      return yield* write(file, { servers: { ...servers, [origin]: renewed } }).pipe(
        Effect.as(bearer(renewed)),
        // The new token is good for this request even though it couldn't be kept.
        Effect.catch((error) =>
          Effect.succeed<Authorization>({
            ...bearer(renewed),
            warning: `the renewed sign-in to ${origin} couldn't be saved to ${file}: ${describeCause(error)}`,
          }),
        ),
      );
    });
    // Access rotates the refresh token on each refresh, so a renewal runs to
    // its end and saves what it got even when its caller is interrupted, as
    // when a client cancels the call: losing the new refresh token would sign
    // every relay out.
    return yield* withCredentialsLock(
      file,
      Effect.uninterruptible(refresh),
      options.lockWaitMs,
    ).pipe(
      // The lock couldn't be taken in time, or its directory couldn't be made.
      Effect.catch((error) =>
        Effect.succeed<Authorization>({
          kind: "unavailable",
          reason: `the sign-in to ${origin} needs renewing, and the lock ${file}.lock couldn't be taken: ${error.message}`,
        }),
      ),
    );
  });
