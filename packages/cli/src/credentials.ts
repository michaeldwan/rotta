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
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { configFile } from "./config.ts";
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

/** `credentials.json` beside the config file. */
export const credentialsFile = (env: NodeJS.ProcessEnv = process.env): string =>
  join(dirname(configFile(env)), "credentials.json");

/** A server URL's origin, the key its sign-in is stored under. */
export const originOf = (url: string): string => new URL(url).origin;

/** The fix for a server with no usable sign-in. */
export const loginFix = (url: string): string => `run \`rotta login ${originOf(url)}\``;

/** The file's sign-ins, none when it's missing, and why it's unusable when it is. */
const read = (file: string): { readonly content: CredentialsFile; readonly error?: string } => {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { content: { servers: {} } };
    return {
      content: { servers: {} },
      error: `${file} can't be read: ${(error as Error).message}`,
    };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (isObject(parsed) && isObject(parsed["servers"])) {
      return { content: { servers: parsed["servers"] as CredentialsFile["servers"] } };
    }
  } catch {}
  return { content: { servers: {} }, error: `${file} isn't a credentials file` };
};

const write = (file: string, content: CredentialsFile): void => {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const partial = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(partial, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
    // `mode` applies only to a file writeFileSync creates; a leftover keeps its own.
    chmodSync(partial, 0o600);
    renameSync(partial, file);
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  }
};

/** How long a lock may be held before another process takes it over. */
const lockStaleMs = 60_000;
/** How long a refresh may take, kept well inside `lockStaleMs`. */
const refreshTimeoutMs = 20_000;

/** Whether the process `pid` is running on this machine. */
const running = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** The owner's pid in a lock, or undefined when it isn't written (yet). */
const lockOwner = (lock: string): number | undefined => {
  try {
    const pid = Number(readFileSync(join(lock, "pid"), "utf8"));
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Whether a lock was left behind: its owner has exited, or it's older than
 * `lockStaleMs`, as one whose owner died before writing its pid is. Its
 * owner is read twice, so a lock another process has just taken over isn't
 * taken for the stale one it replaced.
 */
const stale = (lock: string): boolean => {
  let age: number;
  try {
    age = Date.now() - statSync(lock).mtimeMs;
  } catch {
    return false;
  }
  const owner = lockOwner(lock);
  const left = age > lockStaleMs || (owner !== undefined && !running(owner));
  return left && lockOwner(lock) === owner;
};

/**
 * Runs `run` holding `credentials.json.lock`, waiting up to `waitMs` for it.
 * The lock is a directory, made atomically by `mkdir`, holding its owner's
 * pid. One whose owner has exited, or older than `lockStaleMs`, is taken over
 * by renaming it aside, which only one process can do; the loser of that
 * rename tries again, and a live lock renamed by mistake is put back. When `run` ends, the lock is removed only if it still
 * holds this process's pid, so a holder that was suspended past `lockStaleMs`
 * doesn't remove the lock of whoever took over.
 */
export const withCredentialsLock = async <A>(
  file: string,
  run: () => Promise<A>,
  waitMs = 30_000,
): Promise<A> => {
  const lock = `${file}.lock`;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      writeFileSync(join(lock, "pid"), `${process.pid}\n`);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (stale(lock)) {
      const aside = `${lock}.stale.${process.pid}.${randomBytes(4).toString("hex")}`;
      try {
        renameSync(lock, aside);
      } catch {
        // Another process took it over first.
        continue;
      }
      // Between the check and the rename, another process may have taken
      // over the stale lock and made a live one: put that back.
      if (stale(aside)) rmSync(aside, { recursive: true, force: true });
      else {
        try {
          renameSync(aside, lock);
        } catch {
          rmSync(aside, { recursive: true, force: true });
        }
      }
      continue;
    }
    if (Date.now() > deadline) throw new Error(`${lock} is held by another process`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  try {
    return await run();
  } finally {
    if (lockOwner(lock) === process.pid) rmSync(lock, { recursive: true, force: true });
  }
};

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
export const saveSignIn = async (
  url: string,
  signedIn: SignedIn,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> => {
  const file = credentialsFile(env);
  const entry = stored(
    {
      client_id: signedIn.clientId,
      issuer: signedIn.issuer,
      metadata: signedIn.metadata,
      resource: signedIn.resource,
    },
    signedIn.tokens,
    undefined,
    Date.now(),
  );
  await withCredentialsLock(file, async () => {
    const { servers } = read(file).content;
    write(file, { servers: { ...servers, [originOf(url)]: entry } });
  });
  return file;
};

/** Forgets the sign-in for the server at `url`'s origin. Whether there was one. */
export const removeSignIn = async (
  url: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> => {
  const file = credentialsFile(env);
  return withCredentialsLock(file, async () => {
    const { content, error } = read(file);
    if (error) throw new Error(`${error}; fix or remove it`);
    const { [originOf(url)]: removed, ...rest } = content.servers;
    if (removed === undefined) return false;
    write(file, { servers: rest });
    return true;
  });
};

/** The stored sign-in for the server at `url`'s origin, as it is, without refreshing it. */
export const storedSignIn = (
  url: string,
  env: NodeJS.ProcessEnv = process.env,
): StoredSignIn | undefined => read(credentialsFile(env)).content.servers[originOf(url)];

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
      /** The `authorization` header's value. */
      readonly header: string;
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
  readonly now?: (() => number) | undefined;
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
export const authorize = async (
  url: string,
  options: AuthorizeOptions = {},
): Promise<Authorization> => {
  if (isLoopbackHost(new URL(url).host)) return { kind: "none" };
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const origin = originOf(url);
  const file = credentialsFile(env);
  const fix = loginFix(url);
  const usable = (entry: StoredSignIn): boolean =>
    entry.access_token !== options.stale &&
    (entry.expires_at === undefined || entry.expires_at - expiryMarginMs > now());
  const bearer = (entry: StoredSignIn): Authorization => ({
    kind: "bearer",
    header: `Bearer ${entry.access_token}`,
    token: entry.access_token,
  });
  // What a sign-in that isn't usable as it is comes to, before refreshing.
  const unusable = (found: {
    readonly content: CredentialsFile;
    readonly error?: string;
  }): Authorization | StoredSignIn => {
    if (found.error) return { kind: "signed-out", reason: found.error, fix };
    const entry = found.content.servers[origin];
    if (entry === undefined)
      return { kind: "signed-out", reason: `not signed in to ${origin}`, fix };
    if (usable(entry)) return bearer(entry);
    if (entry.refresh_token === undefined) {
      return {
        kind: "signed-out",
        reason: `the sign-in to ${origin} has expired, and the server gave no refresh token to renew it`,
        fix,
      };
    }
    return entry;
  };
  const first = unusable(read(file));
  if ("kind" in first) return first;
  try {
    return await withCredentialsLock(
      file,
      async () => {
        // Another relay may have refreshed it while this one waited for the lock.
        const entry = unusable(read(file));
        if ("kind" in entry) return entry;
        let tokens: OAuthTokens;
        try {
          const fetchFn = options.fetchFn ?? fetch;
          tokens = await refreshAuthorization(entry.issuer, {
            metadata: entry.metadata,
            clientInformation: { client_id: entry.client_id },
            refreshToken: entry.refresh_token!,
            // The audience string as advertised, not re-serialized.
            resource: entry.resource,
            fetchFn: (input, init) =>
              fetchFn(input, { ...init, signal: AbortSignal.timeout(refreshTimeoutMs) }),
          });
        } catch (error) {
          const message = (error as Error).message || (error as Error).name;
          // Another process may have renewed it with the same refresh token
          // first, as when two relays each took over a lock left behind: use
          // what that one saved.
          const saved = read(file).content.servers[origin];
          if (
            grantRefused(error) &&
            saved !== undefined &&
            saved.refresh_token !== entry.refresh_token &&
            usable(saved)
          ) {
            return bearer(saved);
          }
          return grantRefused(error)
            ? {
                kind: "signed-out",
                reason: `the sign-in to ${origin} has expired and the server refused to renew it: ${message}`,
                fix,
              }
            : {
                kind: "unavailable",
                reason: `the sign-in to ${origin} needs renewing, and renewing it failed: ${message}`,
              };
        }
        const refreshed = stored(entry, tokens, entry.refresh_token, now());
        try {
          write(file, { servers: { ...read(file).content.servers, [origin]: refreshed } });
        } catch (error) {
          // The new token is good for this request even though it couldn't be kept.
          return {
            ...bearer(refreshed),
            warning: `the renewed sign-in to ${origin} couldn't be saved to ${file}: ${(error as Error).message}`,
          };
        }
        return bearer(refreshed);
      },
      options.lockWaitMs,
    );
  } catch (error) {
    // The lock couldn't be taken in time, or its directory couldn't be made.
    return {
      kind: "unavailable",
      reason: `the sign-in to ${origin} needs renewing, and the lock ${file}.lock couldn't be taken: ${(error as Error).message}`,
    };
  }
};
