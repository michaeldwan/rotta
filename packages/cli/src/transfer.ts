// `rotta push` and `rotta pull`: copy a whole project between this store and
// a hosted rotta server (the Worker in packages/worker), in either direction. Every
// project row moves as it is, ids kept (a `Snapshot` in @rotta/core), and the
// destination's rows become the source's: nothing is merged. Aliases live in
// the directory, not the project, so they stay behind.
//
//   push   a fresh backup of the local project, or a snapshot file, is sent
//          to the server's POST /_/import
//   pull   the rows the server's GET /_/export answers are loaded into the
//          local project's database, which another process can have open
//
// The copy takes the source project's own name, whichever alias or case
// named the source, unless `--as` names it.
//
// A destination that has things is refused unless the run is to replace them.
// A replace first saves the destination's rows, then replaces them only if
// they are still the rows it saved (a snapshot's state, `snapshotState`), so a
// write that lands in between refuses the replace instead of being lost:
//
//   push   the hosted rows are downloaded into a project database under
//          backups/@hosted/<hosted project>/, which `push --snapshot <file>
//          --replace` sends back
//   pull   the local project is backed up into backups/<project>/ with reason
//          `prepull`
//
// Neither save is ever pruned, and one made for a replace that was then
// refused is removed, so each holds rows that were replaced.
//
// Both ends must have run the same migrations, so every row lands in the
// columns it was read from.
import {
  Directory,
  isObject,
  loadSnapshot,
  type MigrationKey,
  projectNameError,
  readSnapshot,
  type Snapshot,
  type SnapshotRefused,
  snapshotState,
} from "@rotta/core";
import { isLoopbackHost } from "@rotta/server";
import { Data, Effect, FileSystem, Option, Path } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import * as Backup from "./backup.ts";
import { describeCause } from "./describeCause.ts";
import { exists } from "./exists.ts";
import {
  layerEmptyDatabase,
  layerProjectDatabase,
  layerReadOnlyDatabase,
} from "./ProjectDatabase.ts";
import type { SignInOptions } from "./signIn.ts";
import { openDirectory, paths, resolveProjectName, writeProject } from "./StoreDirectory.ts";
import { createBackup } from "./storeBackups.ts";

/** A push or pull that didn't happen, with why. */
export class TransferError extends Data.TaggedError("TransferError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

const refuse = (message: string, cause?: unknown) => new TransferError({ message, cause });

const usableName = (name: string) => {
  const invalid = projectNameError(name);
  return invalid === undefined ? Effect.void : Effect.fail(refuse(invalid));
};

/**
 * The rows of the project database at `file`, a backup or another file in
 * rollback-journal mode, which a read-only connection reads without writing
 * anything (`layerReadOnlyDatabase`). Refuses a file that isn't a rotta
 * project's database: `readSnapshot` reads any SQLite database without failing.
 */
const readProjectFile = (file: string) =>
  readSnapshot.pipe(
    Effect.provide(layerReadOnlyDatabase(file)),
    Effect.mapError((cause) =>
      refuse(`${file} isn't a rotta project database: ${describeCause(cause)}`, cause),
    ),
    Effect.filterOrFail(
      (snapshot) => snapshot.migrations.length > 0 && snapshot.tables["things"] !== undefined,
      () => refuse(`${file} isn't a rotta project database`),
    ),
  );

/** What stands in for the browser, the network and the clock's patience in tests. */
export interface TransferStandIns {
  readonly signIn?: SignInOptions | undefined;
  /** How long one request to the server may take, in milliseconds, in place of `requestTimeout`. */
  readonly requestTimeout?: number | undefined;
}

// ---------------------------------------------------------------------------
// The hosted server.

/**
 * How long one request may take before it is given up on. An import or an
 * export carries a whole project in one body, so this allows a slow link:
 * 30 MB in ten minutes is 50 KB a second.
 */
const requestTimeout = 10 * 60 * 1000;

interface Hosted {
  readonly origin: string;
  /** What signs each request in: a bearer token, or nothing on loopback. */
  readonly headers: Record<string, string>;
  readonly fetchFn: NonNullable<SignInOptions["fetchFn"]>;
  readonly timeout: number;
}

/** A response's status, its body when that is a JSON object, and what it said went wrong. */
interface Reply {
  readonly status: number;
  readonly body: Record<string, unknown>;
  /** The body's `error`, or else the start of its text. */
  readonly said: string;
}

/**
 * The hosted server `server` names, signed in to. Only the URL's origin is
 * used. A loopback server (`cf dev`) takes every request as its development
 * user, so nothing signs in. Any other must be https, and signs the person in
 * through the browser (`credentials`): the sign-in module, and the MCP SDK
 * under it, load only then.
 */
const connect = (server: string, standIns: TransferStandIns) =>
  Effect.gen(function* () {
    const signIn = standIns.signIn ?? {};
    const url = URL.canParse(server) ? new URL(server) : undefined;
    if (url === undefined || (url.protocol !== "https:" && url.protocol !== "http:")) {
      return yield* refuse(
        `${JSON.stringify(server)} isn't a server's URL: give it as https://<host>`,
      );
    }
    const loopback = isLoopbackHost(url.host);
    if (url.protocol !== "https:" && !loopback) {
      return yield* refuse(
        `${url.origin} isn't https: a hosted rotta server is reached only over https, or over http on loopback`,
      );
    }
    const origin = url.origin;
    const headers = loopback
      ? {}
      : yield* Effect.promise(() => import("./signIn.ts")).pipe(
          Effect.flatMap(({ credentials }) => credentials(origin, signIn)),
          Effect.mapError((cause) =>
            refuse(`sign in to ${origin}: ${describeCause(cause)}`, cause),
          ),
        );
    return {
      origin,
      headers,
      fetchFn: signIn.fetchFn ?? fetch,
      timeout: standIns.requestTimeout ?? requestTimeout,
    } satisfies Hosted;
  });

/**
 * One request to the hosted server, given up on after `hosted.timeout`. A
 * redirect isn't followed, so the token goes nowhere else.
 */
const request = (hosted: Hosted, method: "GET" | "POST", path: string, body?: unknown) => {
  const named = `${method} ${hosted.origin}${path.split("?")[0]}`;
  let limit: AbortSignal | undefined;
  return Effect.tryPromise({
    try: async (interrupted): Promise<Reply> => {
      limit = AbortSignal.timeout(hosted.timeout);
      const response = await hosted.fetchFn(new URL(path, hosted.origin), {
        method,
        redirect: "manual",
        headers: {
          ...hosted.headers,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.any([interrupted, limit]),
      });
      const text = await response.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
      const json = isObject(parsed) ? parsed : {};
      return {
        status: response.status,
        body: json,
        said:
          typeof json["error"] === "string"
            ? json["error"]
            : text.trim().slice(0, 200) || "no message",
      };
    },
    catch: (cause) =>
      limit?.aborted
        ? refuse(`${named}: no answer within ${hosted.timeout / 1000} seconds`, cause)
        : refuse(`${named}: ${describeCause(cause)}`, cause),
  });
};

/** A refusal's `code`, or `undefined` for a response that isn't one of the server's refusals. */
const codeOf = (reply: Reply) =>
  reply.status >= 400 && reply.status < 500 && typeof reply.body["code"] === "string"
    ? reply.body["code"]
    : undefined;

/** A response the transfer has no better words for, as the server put it. */
const unexpected = (hosted: Hosted, doing: string, reply: Reply) =>
  refuse(`${hosted.origin} didn't ${doing}: ${reply.said} (HTTP ${reply.status})`);

interface Exported {
  /** The hosted project's own name. */
  readonly project: string;
  /** The state of `snapshot`, which a replace of these rows names. */
  readonly state: string;
  readonly snapshot: Snapshot;
}

/** The hosted project `name` names, exported, or `undefined` when the server has none. */
const exportProject = (hosted: Hosted, name: string) =>
  Effect.gen(function* () {
    const reply = yield* request(hosted, "GET", `/_/export?project=${encodeURIComponent(name)}`);
    if (reply.status === 404 && codeOf(reply) === "not_found") return undefined;
    const { project, state, snapshot } = reply.body;
    if (
      reply.status !== 200 ||
      typeof project !== "string" ||
      // It names a project and a directory here.
      projectNameError(project) !== undefined ||
      typeof state !== "string" ||
      !isObject(snapshot)
    ) {
      return yield* unexpected(hosted, `export project ${name}`, reply);
    }
    return { project, state, snapshot: snapshot as unknown as Snapshot } satisfies Exported;
  });

// ---------------------------------------------------------------------------
// Different migrations.

/** One end of a transfer: what the message calls it, and what brings it up to date. */
interface End {
  readonly name: string;
  readonly migrations: ReadonlyArray<MigrationKey>;
  readonly update: string;
}

const newest = (keys: ReadonlyArray<MigrationKey>) => {
  const last = keys.at(-1);
  return last === undefined ? "none" : `${last[0]}_${last[1]}`;
};

const hostedEnd = (hosted: Hosted, migrations: ReadonlyArray<MigrationKey>): End => ({
  name: `the hosted server at ${hosted.origin}`,
  migrations,
  update: "Deploy the hosted server at this rotta's version",
});

const thisThings = (migrations: ReadonlyArray<MigrationKey>): End => ({
  name: "this rotta",
  migrations,
  update: "Update this rotta",
});

/**
 * Why two ends that have run different migrations can't exchange rows, and
 * what to do about it before running `again`. `behind` is what the load that
 * refused called behind, the end whose migrations are the first of the
 * other's: its `snapshot`, which came from the `from` end, or its
 * `destination`, the other end.
 */
const migrationsDiffer = (
  ends: { readonly local: End; readonly hosted: End },
  from: "local" | "hosted",
  behind: unknown,
  again: string,
) => {
  const to = from === "local" ? "hosted" : "local";
  const late = behind === "snapshot" ? from : behind === "destination" ? to : undefined;
  if (late === undefined) {
    return refuse(
      `${ends.local.name} and ${ends.hosted.name} have run different migrations, up to ${newest(ends.local.migrations)} and ${newest(ends.hosted.migrations)}, and neither is behind the other. Bring both to the same rotta version, then ${again}.`,
    );
  }
  const ahead = late === "local" ? "hosted" : "local";
  return refuse(
    `${ends[late].name} is behind ${ends[ahead].name}: it has run migrations up to ${newest(ends[late].migrations)}, the other end up to ${newest(ends[ahead].migrations)}. ${ends[late].update}, then ${again}.`,
  );
};

// ---------------------------------------------------------------------------
// Push.

export interface PushOptions extends TransferStandIns {
  readonly dir: string;
  /** The local project to send, by name or alias; with `snapshot`, the hosted project's name. */
  readonly project: string;
  readonly server: string;
  /** The hosted project to write, when it isn't to take the local project's own name. */
  readonly as?: string | undefined;
  readonly replace: boolean;
  /** A backup file to send in place of a fresh backup of `project`. */
  readonly snapshot?: string | undefined;
}

/** The line `push` prints. */
export interface PushResult {
  /** The hosted project, by its own name. */
  readonly project: string;
  readonly server: string;
  /** The local project sent, by its own name; absent when a snapshot file was. */
  readonly from?: string;
  /** The file whose rows were sent: the fresh backup, or the snapshot file. */
  readonly snapshot: string;
  /** How many rows each table took. */
  readonly rows: Readonly<Record<string, number>>;
  /** The project database holding the hosted rows the push replaced, when it replaced any. */
  readonly saved?: string;
}

/** What `push` sends: a project database file and its rows. */
interface Sent {
  readonly file: string;
  readonly snapshot: Snapshot;
}

/**
 * Whether the SQLite database at `file` is in WAL mode: its header's two
 * file format versions, bytes 18 and 19, are 2 then, and 1 in rollback-journal
 * mode.
 */
const inWalMode = (file: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const opened = yield* fs.open(file, { flag: "r" });
      const read = yield* opened.readAlloc(20, { position: 0n });
      if (Option.isNone(read) || read.value.length < 20) return false;
      const header = read.value;
      return (
        String.fromCharCode(...header.subarray(0, 16)) === "SQLite format 3\0" &&
        (header[18] === 2 || header[19] === 2)
      );
    }),
  );

/**
 * The snapshot file `push` is to send, read. Refuses a database in WAL mode
 * as a live one: a project database is in WAL from the first time a server
 * or a command opens it (`layerClient`), and then a server may be writing it
 * and part of it may be in the `-wal` file beside it. `VACUUM INTO` writes a
 * backup in rollback-journal mode. So is a project database that pull
 * has just created and nothing has opened (`writeProject`): it is
 * accepted like a backup, which it is as good as, since nothing is writing it.
 */
const snapshotFile = (path: string) =>
  Effect.gen(function* () {
    const file = (yield* Path.Path).resolve(path);
    if (!(yield* exists(file))) return yield* refuse(`no snapshot at ${file}`);
    const live = yield* inWalMode(file).pipe(
      Effect.mapError((cause) => refuse(`read ${file}: ${describeCause(cause)}`, cause)),
    );
    if (live) {
      return yield* refuse(
        `${file} is a live database, not a backup: push the project by its name, or a backup of it`,
      );
    }
    return { file, snapshot: yield* readProjectFile(file) } satisfies Sent;
  });

/** The local project `name` names, by its own name. Refuses one the store doesn't have. */
const localProject = (dir: string, name: string) =>
  Effect.gen(function* () {
    const project = yield* resolveProjectName(dir, name);
    if (!(yield* exists((yield* paths(dir)).database(project)))) {
      return yield* refuse(`no project ${project} in ${dir}`);
    }
    return project;
  });

/** A backup of `project` taken now into its backups directory, read. */
const freshBackup = (dir: string, project: string) =>
  Effect.gen(function* () {
    const file = (yield* createBackup(dir, project, Date.now())).path;
    return { file, snapshot: yield* readProjectFile(file) } satisfies Sent;
  });

/** Removes `file` if it's there. A file that can't be removed is left. */
const removeFile = (file: string) =>
  FileSystem.FileSystem.use((fs) => Effect.ignore(fs.remove(file, { force: true })));

/**
 * Runs a save, which calls `wrote` with the file it has written, and removes
 * that file again when the save then fails or is interrupted: no replace
 * follows, so the file holds nothing that was replaced.
 */
const removingUnlessSaved = <A, E, R>(
  save: (wrote: (path: string) => void) => Effect.Effect<A, E, R>,
) => {
  let written: string | undefined;
  return save((path) => {
    written = path;
  }).pipe(Effect.onError(() => (written === undefined ? Effect.void : removeFile(written))));
};

/**
 * Writes the rows a hosted project had, `exported`, as a project database
 * under `backups/@hosted/<project>/`, by the hosted project's own name: one
 * self-contained file, migrated by this rotta, that `push --snapshot` can
 * send back. `@hosted` is no project's name, so no backup command, retention
 * or seed takes the file for a local project's backup, and nothing prunes it.
 * Refuses, writing nothing, when the server has run other migrations than
 * this rotta, and when the file doesn't hold exactly the rows the server
 * sent.
 */
const saveHosted = (dir: string, hosted: Hosted, exported: Exported, now: number) =>
  removingUnlessSaved((wrote) =>
    Effect.gen(function* () {
      const folder = (yield* paths(dir)).hostedBackups(exported.project);
      // The rows are loaded into a database in memory, which leaves no scratch
      // file to remove, and written from there as a backup is.
      const { path } = yield* Effect.gen(function* () {
        const sql = yield* SqlClient;
        yield* loadSnapshot(exported.snapshot);
        return yield* Backup.writeStamped(folder, "replaced", now, (path) =>
          Effect.tap(sql`VACUUM INTO ${path}`, () => Effect.sync(() => wrote(path))),
        );
      }).pipe(
        Effect.provide(layerEmptyDatabase),
        Effect.catchTag("SnapshotRefused", (refused) =>
          Effect.fail(
            refused.reason === "migrations_differ"
              ? migrationsDiffer(
                  {
                    local: thisThings(refused.destination ?? []),
                    hosted: hostedEnd(hosted, exported.snapshot.migrations),
                  },
                  "hosted",
                  refused.behind,
                  "push again",
                )
              : refuse(
                  `project ${exported.project}'s rows from ${hosted.origin} don't load, so they can't be saved before replacing them: ${refused.message}`,
                ),
          ),
        ),
        Effect.mapError((cause) =>
          cause._tag === "TransferError"
            ? cause
            : refuse(`save the hosted rows in ${folder}: ${describeCause(cause)}`, cause),
        ),
      );
      const saved = yield* readProjectFile(path);
      if (snapshotState(saved) !== exported.state) {
        return yield* refuse(
          `the rows saved from ${hosted.origin} aren't in the state the server says it sent, so nothing was replaced`,
        );
      }
      return path;
    }),
  );

/** Where a destination's rows are when a replace's outcome isn't known. */
const keptIn = (whose: "hosted" | "local", saved: string) =>
  `Whether or not the replace happened, the ${whose} project's rows from before it are in ${saved}`;

/** How a replace that didn't succeed left the destination's rows. */
type Left = "unchanged" | "unknown";

/** A replace that didn't succeed: why, and how it left the destination's rows. */
export interface Unreplaced<E> {
  readonly left: Left;
  readonly error: E;
}

const unreplaced =
  (left: Left) =>
  <E>(error: E): Unreplaced<E> => ({ left, error });

/**
 * Runs the replace that the file `saved` was taken for, and settles what
 * becomes of the file, for both commands. A replace that succeeds keeps it:
 * it holds the rows replaced. One that fails says how it left the
 * destination's rows, and one that is interrupted is asked through
 * `interrupted`:
 *
 * - `unchanged`, refused or never begun: the file is removed, since it holds
 *   nothing that was replaced.
 * - `unknown`: the file is kept, and the failure, or a line on stderr for an
 *   interrupt, says where it is.
 *
 * Without a file, it only runs `replace` and passes its failure on.
 */
export const settlingSave = <A, E, R>(
  saved: string | undefined,
  whose: "hosted" | "local",
  replace: Effect.Effect<A, Unreplaced<E>, R>,
  interrupted: () => Left,
): Effect.Effect<A, E | TransferError, R | FileSystem.FileSystem> => {
  const discard = saved === undefined ? Effect.void : removeFile(saved);
  return replace.pipe(
    Effect.catch(
      ({ left, error }): Effect.Effect<never, E | TransferError, FileSystem.FileSystem> => {
        if (left === "unchanged") return Effect.andThen(discard, Effect.fail(error));
        if (saved === undefined) return Effect.fail(error);
        const said = error instanceof TransferError ? error.message : describeCause(error);
        return Effect.fail(refuse(`${said}. ${keptIn(whose, saved)}`, error));
      },
    ),
    Effect.onInterrupt(() =>
      Effect.suspend(() => {
        if (saved === undefined) return Effect.void;
        if (interrupted() === "unchanged") return discard;
        return Effect.sync(() =>
          process.stderr.write(`rotta: interrupted. ${keptIn(whose, saved)}\n`),
        );
      }),
    ),
  );
};

/**
 * Copies a local project, or a snapshot file, to a hosted server
 * (`PushOptions`). The rows sent are a backup's: one `backup create` would
 * take, taken now, unless `snapshot` names a file. The hosted project is
 * `as`, or else named as the local project is by its own name; with
 * `snapshot`, as `project` is given.
 *
 * The hosted project is created when it's new, and refused when it has
 * things, unless `replace`: then its rows are exported and saved
 * (`saveHosted`) and the import names the state saved, so the server replaces
 * exactly the rows the file holds or refuses. What becomes of the file when
 * the import doesn't succeed is `settlingSave`'s: removed when the server
 * refused, kept and named when the outcome isn't known.
 */
export const pushProject = (options: PushOptions) =>
  Effect.gen(function* () {
    const { dir } = options;
    yield* usableName(options.project);
    if (options.as !== undefined) yield* usableName(options.as);

    // What can be refused here is refused before the browser opens.
    const given =
      options.snapshot === undefined ? undefined : yield* snapshotFile(options.snapshot);
    const from = given === undefined ? yield* localProject(dir, options.project) : undefined;
    const destination = options.as ?? from ?? options.project;
    const hosted = yield* connect(options.server, options);
    const { file, snapshot } = given ?? (yield* freshBackup(dir, from!));
    const source: End =
      from === undefined
        ? {
            name: file,
            migrations: snapshot.migrations,
            update: "Take the backup again with a rotta as new as the hosted server",
          }
        : {
            name: `project ${from} in ${dir}`,
            migrations: snapshot.migrations,
            update: "Update this rotta and open the project with it",
          };

    // With nothing there to replace, a replace is a plain import.
    const exported = options.replace ? yield* exportProject(hosted, destination) : undefined;
    const saved =
      exported === undefined ? undefined : yield* saveHosted(dir, hosted, exported, Date.now());

    const named = `project ${destination} on ${hosted.origin}`;
    const importing = request(hosted, "POST", "/_/import", {
      project: destination,
      snapshot,
      ...(exported === undefined ? {} : { replace: exported.state }),
    }).pipe(
      // Sent, with no answer read: the server may have loaded it.
      Effect.mapError(unreplaced("unknown")),
      Effect.flatMap((reply) => {
        const { project, imported } = reply.body;
        if (reply.status === 200 && typeof project === "string" && isObject(imported)) {
          return Effect.succeed({ project, rows: imported as Record<string, number> });
        }
        // The server says it did it, in words this can't read: it may have.
        if (reply.status >= 200 && reply.status < 300) {
          return Effect.fail(
            unreplaced("unknown")(
              refuse(
                `${hosted.origin} answered the import of ${named} with HTTP ${reply.status} and a body that isn't an import's result (${reply.said}), so whether the rows were loaded isn't known`,
              ),
            ),
          );
        }
        const failed = unexpected(hosted, `import project ${destination}`, reply);
        const code = codeOf(reply);
        if (code === undefined) return Effect.fail(unreplaced("unknown")(failed));
        // One of the server's refusals, which write nothing.
        const detail = reply.body["detail"];
        return Effect.fail(
          unreplaced("unchanged")(
            code === "has_things"
              ? refuse(
                  // With --replace, the export found no project to save and replace.
                  options.replace
                    ? `${named} appeared after this push began, and has things, so nothing was changed: push again`
                    : `${named} already has things: pass --replace to replace them, which saves them first`,
                )
              : code === "changed"
                ? refuse(
                    `${named} changed after its rows were saved, so nothing was replaced: push again`,
                  )
                : code === "migrations_differ" &&
                    isObject(detail) &&
                    Array.isArray(detail["migrations"])
                  ? migrationsDiffer(
                      {
                        local: source,
                        hosted: hostedEnd(
                          hosted,
                          detail["migrations"] as ReadonlyArray<MigrationKey>,
                        ),
                      },
                      "local",
                      detail["behind"],
                      "push again",
                    )
                  : failed,
          ),
        );
      }),
    );
    // Once the request is on its way, an interrupt leaves the outcome unknown.
    const pushed = yield* settlingSave(saved, "hosted", importing, () => "unknown");
    return {
      project: pushed.project,
      server: hosted.origin,
      ...(from === undefined ? {} : { from }),
      snapshot: file,
      rows: pushed.rows,
      ...(saved === undefined ? {} : { saved }),
    } satisfies PushResult;
  });

// ---------------------------------------------------------------------------
// Pull.

export interface PullOptions extends TransferStandIns {
  readonly dir: string;
  /** The hosted project to copy, by name or alias. */
  readonly project: string;
  readonly server: string;
  /**
   * The local project to write, by name or alias, when it isn't to take the
   * hosted project's own name.
   */
  readonly as?: string | undefined;
  readonly replace: boolean;
}

/** The line `pull` prints. */
export interface PullResult {
  /** The local project, by its own name. */
  readonly project: string;
  readonly server: string;
  /** The hosted project copied, by its own name. */
  readonly from: string;
  readonly database: string;
  /** Whether the pull created the local project. */
  readonly created: boolean;
  /** How many rows each table took. */
  readonly rows: Readonly<Record<string, number>>;
  /** The backup holding the local rows the pull replaced, when it replaced any. */
  readonly saved?: string;
}

/**
 * Backs up `project`'s database in `dir` with reason `prepull`, and returns
 * the backup with the state of its rows: what a replace of the project names
 * (`loadProject`), so the rows replaced are the rows backed up. The project is
 * opened first, which migrates it: the state takes in the migrations.
 */
export const saveProject = (dir: string, project: string, now: number) =>
  removingUnlessSaved((wrote) =>
    Effect.gen(function* () {
      const store = yield* paths(dir);
      const database = store.database(project);
      const backups = store.backups(project);
      yield* Effect.provide(Effect.void, layerProjectDatabase(database, backups));
      const backup = yield* Backup.create(database, backups, "prepull", now);
      wrote(backup.path);
      return { backup, state: snapshotState(yield* readProjectFile(backup.path)) };
    }),
  );

/**
 * Makes `project`'s rows in `dir` the snapshot's, in one transaction on a
 * connection of its own, so it works while another process has the database
 * open: that process reads the new rows from then on. A project with no
 * database gets one, in place only once the rows are in it (`writeProject`).
 * Without `replace` the project must have no things; with it, `replace` is
 * the state `saveProject` returned, and a project that has changed since is
 * refused (`SnapshotRefused`). `began` is called once the database is open
 * and the load starts: a failure before that changed nothing.
 */
export const loadProject = (
  dir: string,
  project: string,
  snapshot: Snapshot,
  replace?: string | undefined,
  began: () => void = () => {},
) =>
  writeProject(dir, project, Effect.andThen(Effect.sync(began), loadSnapshot(snapshot, replace)));

/** A snapshot `loadProject` didn't load, said for `pull`. */
const pullRefused = (
  refused: SnapshotRefused,
  named: string,
  hosted: Hosted,
  exported: Exported,
  replacing: boolean,
) => {
  switch (refused.reason) {
    case "has_things":
      // With --replace, the project had no database to back up and replace.
      return refuse(
        replacing
          ? `${named} appeared after this pull began, and has things, so nothing was changed: pull again`
          : `${named} already has things: pass --replace to replace them, which backs them up first`,
      );
    case "changed":
      return refuse(`${named} changed after it was backed up, so nothing was replaced: pull again`);
    case "migrations_differ":
      return migrationsDiffer(
        {
          local: thisThings(refused.destination ?? []),
          hosted: hostedEnd(hosted, exported.snapshot.migrations),
        },
        "hosted",
        refused.behind,
        "pull again",
      );
    default:
      return refuse(
        `project ${exported.project}'s rows from ${hosted.origin} don't load into ${named}: ${refused.message}`,
      );
  }
};

/**
 * Copies a hosted project into this store (`PullOptions`). The local project
 * is `as`, or else named as the hosted project is by its own name, and
 * either way the project the store has by that name or alias, in any case.
 * It is created when it's new, and refused when it has things, unless
 * `replace`: then it is backed up (`saveProject`) and its rows replaced only
 * if they are still the rows backed up. A replace that is refused removes
 * the backup taken for it.
 */
export const pullProject = (options: PullOptions) =>
  Effect.gen(function* () {
    const { dir } = options;
    yield* usableName(options.project);
    if (options.as !== undefined) yield* usableName(options.as);
    const hosted = yield* connect(options.server, options);
    const exported = yield* exportProject(hosted, options.project);
    if (exported === undefined) {
      return yield* refuse(`no project ${options.project} on ${hosted.origin}`);
    }
    // Through the directory, opened even when the store has none yet, since
    // opening registers the databases there: one in another case is this project's.
    const name = options.as ?? exported.project;
    const fs = yield* FileSystem.FileSystem;
    yield* fs
      .makeDirectory(dir, { recursive: true })
      .pipe(Effect.mapError((cause) => refuse(`create ${dir}: ${describeCause(cause)}`, cause)));
    const project = yield* Effect.scoped(
      Effect.flatMap(openDirectory(dir), (directory) =>
        directory(Effect.map(Directory.resolveProject(name), (found) => found ?? name)),
      ),
    );
    const named = `project ${project} in ${dir}`;
    const saved =
      options.replace && (yield* exists((yield* paths(dir)).database(project)))
        ? yield* saveProject(dir, project, Date.now())
        : undefined;
    // Until the database is open and the load starts, nothing has changed;
    // after that only a refusal, which rolled back, says nothing did.
    let began = false;
    const left = (): Left => (began ? "unknown" : "unchanged");
    const loading = loadProject(dir, project, exported.snapshot, saved?.state, () => {
      began = true;
    }).pipe(
      Effect.mapError((error) =>
        unreplaced(error._tag === "SnapshotRefused" ? "unchanged" : left())(error),
      ),
    );
    const loaded = yield* settlingSave(saved?.backup.path, "local", loading, left).pipe(
      Effect.catchTag("SnapshotRefused", (refused) =>
        Effect.fail(pullRefused(refused, named, hosted, exported, options.replace)),
      ),
    );
    return {
      project: loaded.project,
      server: hosted.origin,
      from: exported.project,
      database: loaded.database,
      created: loaded.created,
      rows: loaded.result,
      ...(saved === undefined ? {} : { saved: saved.backup.path }),
    } satisfies PullResult;
  });
