// One project: a SQLite Durable Object serving the same HTTP app the local
// server does (@rotta/server's layerApp), for this one project, over its own
// storage. Its project is the name the Worker reaches it by (`getByName`),
// always the project's own name, which the Worker resolves through the
// Directory object first. The Worker sends it only requests it has
// authenticated, naming the user in `X-Rotta-User`.
//
// The dashboard learns of a write from the object itself rather than by
// polling: `/<project>/-/api/changes` is a WebSocket the object accepts with
// the hibernation API, so an open page costs nothing while nothing changes.
// It sends the project's data version (`{"data_version": n}`) once on
// connecting, then again after every commit (an MCP write, a dashboard write
// or an import) and after a summaries pass that saved any.
//
// A Durable Object exists for any name, so a project's database is its
// storage once migrated, which only `create` (the `create_project` tool) or an
// import does, after registering the project in the Directory object. The
// Worker sends MCP only to a project the directory has. One registered
// without a database reads as empty: a read runs on the storage migrated
// inside a transaction that is rolled back, which leaves nothing behind.
//
// The Worker copies a whole project in and out through `exportSnapshot` and
// `importSnapshot`, each one RPC call carrying every row, which bounds the
// size of a project it can copy (`carrying` in worker.ts). Backup and restore
// read and write R2 from this object.
import { SqliteClient } from "@effect/sql-sqlite-do";
import {
  CommitListener,
  Directory,
  generateQueuedSummaries,
  IdCounter,
  loadSnapshot,
  makeMigrate,
  migrate,
  migrationKeys,
  migrations,
  readBackupSnapshot,
  readSnapshot,
  snapshotState,
  validateRestoreSnapshot,
  type Snapshot,
  SnapshotRefused,
} from "@rotta/core";
import { isCrossSite, parseDashboardPath, Store } from "@rotta/server";
import { projectActivity, type ProjectActivity } from "@rotta/core/dashboard";
import { DurableObject } from "cloudflare:workers";
import { Context, Data, Effect, type Exit, Layer, ManagedRuntime } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { appHandler, failure, readConfig, version } from "./app.ts";
import {
  beforeMigrating,
  projectBackupPrefix,
  recoveryBackupKey,
  saveBackup,
  saveScheduledBackup,
} from "./backupStorage.ts";
import {
  createProject,
  hostedDirectory,
  type Outcome,
  outcomeOf,
  refused,
  type Refused,
} from "./Directory.ts";
import type { WorkerEnv } from "./env.ts";
import { layerWorkersAiSummaries } from "./summaries.ts";

/**
 * Registers the project `name` in the Directory object before its database is
 * created, refusing a project's name in another case as taken. One can only
 * have registered since the Worker resolved `name`, and the Worker reaches a
 * project's object by its registered name alone, so a database here would be
 * one nothing reaches. (The local server lets the database's name win when it
 * next registers its databases; the hosted directory has none to register.)
 */
const registerProject = (name: string) =>
  Effect.flatMap(hostedDirectory.registerProject(name), (registration) =>
    registration.project === name
      ? Effect.succeed(registration)
      : Effect.fail(
          new Directory.NameTakenError({
            name,
            taken: registration.project,
            kind: "project",
            project: registration.project,
          }),
        ),
  );

/** How long after a write the summaries pass runs, so a burst of writes takes one. */
const summaryDelay = 2_000;

/** When a pass leaves summaries it couldn't generate, how long before it tries again. */
const summaryRetry = 5 * 60_000;

/**
 * A pass generates at most this many summaries, `summaryConcurrency` at a
 * time; when it generated some and more are queued, the alarm runs again.
 */
export const summaryBatchSize = 6;
const summaryConcurrency = 3;

/** Ends a transaction on an empty project's storage, rolling it back: `exit` is what ran in it. */
class RolledBack extends Data.TaggedError("RolledBack")<{
  readonly exit: Exit.Exit<unknown, unknown>;
}> {}

/**
 * Runs `effect` on storage that has no project's database yet, migrated
 * inside a transaction that is then rolled back, whatever `effect` did:
 * nothing it or the migrations wrote is kept.
 */
const onEmptyStorage = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient | IdCounter>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const exit = yield* sql
      .withTransaction(
        Effect.flatMap(Effect.exit(Effect.andThen(Effect.orDie(migrate), effect)), (exit) =>
          Effect.fail(new RolledBack({ exit })),
        ),
      )
      .pipe(
        Effect.catchTag("RolledBack", (rolledBack) => Effect.succeed(rolledBack.exit)),
        Effect.orDie,
      );
    return yield* exit as Exit.Exit<A, E>;
  });

/** The refusal the Worker answers for a snapshot a project didn't load. */
const importRefusal = (project: string, error: SnapshotRefused): Refused => {
  switch (error.reason) {
    case "invalid":
      return refused(400, "validation", error.message);
    case "has_things":
      return refused(
        409,
        error.reason,
        `project ${project} already has things; an import replaces them only when "replace" names the state an export returned`,
      );
    case "changed":
      return refused(
        409,
        error.reason,
        `project ${project} has changed since the export "replace" names; export it again`,
      );
    case "migrations_differ":
      return refused(409, error.reason, error.message, {
        behind: error.behind,
        migrations: error.destination,
      });
    case "unknown_tables":
      return refused(409, error.reason, error.message);
  }
};

type Client = SqlClient.SqlClient | IdCounter;
type Database = Client | CommitListener;

export class Project extends DurableObject<WorkerEnv> {
  #handler: ((request: Request) => Promise<Response>) | undefined;
  #client: Promise<Context.Context<Client>> | undefined;
  #database: Promise<Context.Context<Database>> | undefined;
  // The data version pushed to the dashboard. DO SQLite has one connection, whose
  // own writes never move `PRAGMA data_version`, so each commit counts here;
  // starting from the clock means a restarted object never repeats a version
  // a page already saw.
  #dataVersion = Date.now();
  /** The generator summaries come from: Workers AI, when the Worker has it bound. */
  readonly #summaries =
    this.env.AI === undefined || !this.env.SUMMARY_MODEL
      ? undefined
      : layerWorkersAiSummaries(this.env.AI, this.env.SUMMARY_MODEL);

  /** This object's project: the name the Worker reached it by. */
  get #project(): string {
    const name = this.ctx.id.name;
    if (name === undefined) throw new Error("a Project object is reached only by a project's name");
    return name;
  }

  /** Whether the project has a database: storage `create` or an import migrated. */
  #hasDatabase(): boolean {
    return (
      this.ctx.storage.sql
        .exec("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'effect_sql_migrations'")
        .toArray().length > 0
    );
  }

  /**
   * The project's counts and last change, which the Directory object lists
   * at /_/projects, or `undefined` when the project has no database, which
   * this doesn't create.
   */
  async activity(): Promise<ProjectActivity | undefined> {
    if (!this.#hasDatabase()) return undefined;
    return Effect.runPromise(Effect.provideContext(projectActivity, await this.#open()));
  }

  async backup(time: number): Promise<void> {
    const project = this.#project;
    if (!this.#hasDatabase()) throw new Error(`no database for project ${project}`);
    // Read what's on disk even if this build can't migrate it.
    const snapshot = await Effect.runPromise(
      Effect.provideContext(readBackupSnapshot, await this.#openClient()),
    );
    await saveScheduledBackup(this.env.BACKUPS, projectBackupPrefix(project), time, snapshot);
  }

  async restoreBackup(key: string): Promise<{ readonly saved: string } | Refused> {
    const project = this.#project;
    if (!this.#hasDatabase()) return refused(404, "not_found", `no project ${project} to restore`);
    const bucket = this.env.BACKUPS;
    const object = await bucket.get(key);
    if (object === null) return refused(404, "not_found", `no backup at ${key}`);
    const snapshot = await object.json<Snapshot>();

    // Inspect the on-disk schema without opening or migrating the database.
    const database = await this.#openClient();
    const current = await Effect.runPromise(Effect.provideContext(readBackupSnapshot, database));
    const invalid = validateRestoreSnapshot(snapshot, current);
    if (invalid !== undefined) return importRefusal(project, invalid);
    if (JSON.stringify(current.migrations) !== JSON.stringify(migrationKeys)) {
      return refused(
        409,
        "migrations_differ",
        "the project must be at this Worker's migrations before it can be restored",
        { behind: undefined, migrations: current.migrations },
      );
    }
    const saved = recoveryBackupKey(projectBackupPrefix(project), "prerestore");
    await saveBackup(bucket, saved, current);
    // A write during the R2 put must refuse the restore, leaving both the
    // current database and the saved snapshot available.
    const loaded = await Effect.runPromise(
      Effect.result(
        Effect.provideContext(loadSnapshot(snapshot, snapshotState(current)), database),
      ),
    );
    if (loaded._tag === "Failure") {
      const error = loaded.failure;
      if (!(error instanceof SnapshotRefused))
        throw new Error(`restore ${project}`, { cause: error });
      if (error.reason === "changed") {
        return refused(
          409,
          "changed",
          `project ${project} changed during the backup; retry the restore`,
        );
      }
      return importRefusal(project, error);
    }
    this.#committed();
    return { saved };
  }

  /**
   * Starts this object's project, as `create_project` does: registers it in
   * the Directory object, then creates its database, removing a registration
   * this made when the database can't be created. `created` is false when the
   * directory already had the project. Refused for a name the directory
   * refuses, or one taken in another case since the caller resolved it.
   */
  create(): Promise<Outcome<{ readonly project: string; readonly created: boolean }>> {
    const project = this.#project;
    const open = Effect.tryPromise({ try: () => this.#open(), catch: (cause) => cause });
    return outcomeOf(
      Effect.flatMap(registerProject(project), ({ registered }) =>
        open.pipe(
          Effect.orDie,
          Effect.onError(() =>
            registered ? Effect.ignore(hostedDirectory.unregisterProject(project)) : Effect.void,
          ),
          Effect.as({ project, created: registered }),
        ),
      ),
    );
  }

  /**
   * The project's rows as a snapshot, read in one transaction, with their
   * state (`snapshotState`): what a replacing import names to say which rows
   * it replaces. The database is migrated first, as for any request, so the
   * snapshot is at this build's migrations. Refused for a project with no
   * database, which this doesn't create.
   */
  async exportSnapshot(): Promise<
    { readonly state: string; readonly snapshot: Snapshot } | Refused
  > {
    if (!this.#hasDatabase()) return refused(404, "not_found", `no project ${this.#project}`);
    const snapshot = await Effect.runPromise(
      Effect.provideContext(readSnapshot, await this.#open()),
    );
    return { state: snapshotState(snapshot), snapshot };
  }

  /**
   * Makes the project's rows a snapshot's, in one transaction
   * (`loadSnapshot`): what moves a project from a local store to this one.
   * Like `create`, it registers the project in the directory before
   * creating its database, and removes the registration again when it
   * registered it and the import doesn't load, however it ends. Refused
   * unless the snapshot was taken at the migrations this build runs.
   *
   * Without `replace` the project must have no things yet. With it, `replace`
   * is the state an export returned: the project's rows are replaced when
   * they are still in that state, and the import is refused when they have
   * changed since, or when the project has no database to replace.
   */
  async importSnapshot(
    snapshot: Snapshot,
    replace?: string | undefined,
  ): Promise<Record<string, number> | Refused> {
    const project = this.#project;
    if (replace !== undefined && !this.#hasDatabase()) {
      return refused(404, "not_found", `no project ${project} to replace`);
    }
    const registration = await Effect.runPromise(Effect.result(registerProject(project)));
    if (registration._tag === "Failure") {
      const error = registration.failure;
      if (error._tag === "StoreError") throw new Error(error.message, { cause: error.cause });
      return refused(
        error._tag === "NameTakenError" ? 409 : 400,
        error._tag === "NameTakenError" ? "conflict" : "validation",
        `can't create project ${JSON.stringify(project)}: ${error.message}`,
      );
    }
    const load = Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql.withTransaction(Effect.andThen(this.#migrate, loadSnapshot(snapshot, replace))),
    );
    try {
      const loaded = await Effect.runPromise(
        Effect.result(Effect.provideContext(load, await this.#openClient())),
      );
      if (loaded._tag === "Success") {
        this.#committed();
        return loaded.success;
      }
      const error = loaded.failure;
      if (!(error instanceof SnapshotRefused)) {
        throw new Error(`import into ${project}: ${String(error)}`, { cause: error });
      }
      return importRefusal(project, error);
    } finally {
      // Refused, failed or died, the transaction rolled back, so a project
      // this import registered has no database: it isn't one. Unless a
      // `create`, landing while this import waited on the directory, created
      // the database since.
      if (registration.success.registered && !this.#hasDatabase()) {
        await Effect.runPromise(Effect.ignore(hostedDirectory.unregisterProject(project)));
      }
    }
  }

  override fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    // Parsed only when it could be: every MCP and API request comes this way.
    if (pathname.endsWith("/-/api/changes")) {
      const path = parseDashboardPath(pathname);
      if (path?.project === this.#project && path.rest?.join("/") === "api/changes") {
        return Promise.resolve(this.#acceptChanges(request));
      }
    }
    this.#handler ??= this.#build();
    return this.#handler(request);
  }

  /**
   * A page's `api/changes` WebSocket, accepted for hibernation: the object
   * can leave memory while it's open, and each new data version wakes it to
   * send. Refused unless it's a WebSocket upgrade from a page on this site.
   */
  #acceptChanges(request: Request): Response {
    if (request.method !== "GET" || request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return failure(
        426,
        "upgrade_required",
        "api/changes is a WebSocket: send Upgrade: websocket",
      );
    }
    // A WebSocket isn't held to CORS: this keeps another site's page from
    // following a project in a signed-in person's browser. The host is the
    // URL's, since a request in workerd needn't carry `Host`.
    const header = (name: string) => request.headers.get(name) ?? undefined;
    if (isCrossSite(header("sec-fetch-site"), header("origin"), new URL(request.url).host)) {
      return failure(403, "cross_origin", "a page on another site can't follow this project");
    }
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    server.send(this.#versionMessage());
    return new Response(null, { status: 101, webSocket: client });
  }

  #versionMessage(): string {
    return JSON.stringify({ data_version: this.#dataVersion });
  }

  /** Nothing a page sends means anything: the socket only pushes. */
  override webSocketMessage(): void {}

  /** A page closed its socket: closes the object's end too. */
  override webSocketClose(socket: WebSocket, code: number): void {
    // 1005 (the page gave no code) and 1006 (the connection dropped) are
    // codes an end reports but never sends (RFC 6455); closing with 1005 throws.
    socket.close(code === 1005 || code === 1006 ? 1000 : code);
  }

  /**
   * The summaries pass a write scheduled: one batch, then another alarm if
   * more is left. A summary the model fails is recorded and put off
   * (generateQueuedSummaries), never retried at once, so a model that fails
   * everything costs one batch per write, or one every `summaryRetry` while
   * more is queued. With nothing more to take now, the next alarm is when the
   * first summary put off can be tried again, since no sweep would. A write
   * during the pass set an alarm of its own, which stays when it's sooner.
   * Saving summaries isn't a commit, so the pass tells open pages itself.
   */
  override async alarm(): Promise<void> {
    const summaries = this.#summaries;
    if (summaries === undefined || !this.#hasDatabase()) return;
    const project = this.#project;
    const database = await this.#open();
    const { generated, failed, remaining, retryAt } = await Effect.runPromise(
      generateQueuedSummaries(summaryBatchSize, summaryConcurrency).pipe(
        Effect.provide(summaries),
        Effect.provideContext(database),
      ),
    );
    for (const failure of failed) {
      console.warn(`summaries: #${failure.thing_id} in ${project} failed: ${failure.message}`);
    }
    if (generated > 0) this.#announce();
    const next = remaining ? Date.now() + (generated > 0 ? summaryDelay : summaryRetry) : retryAt;
    if (next === undefined) return;
    // While the handler runs, getAlarm is null unless a write set one since.
    const set = await this.ctx.storage.getAlarm();
    if (set === null || set > next) await this.ctx.storage.setAlarm(next);
  }

  /** A client on the object's storage, made once for the object's life; it migrates nothing. */
  #openClient(): Promise<Context.Context<Client>> {
    this.#client ??= ManagedRuntime.make(
      IdCounter.layer.pipe(Layer.provideMerge(SqliteClient.layer({ storage: this.ctx.storage }))),
    ).context();
    return this.#client;
  }

  readonly #migrate = makeMigrate(migrations, {
    beforeMigrating: () =>
      beforeMigrating(this.env.BACKUPS, projectBackupPrefix(this.#project), readBackupSnapshot),
  });

  /**
   * The project's database, migrated, opened once for the object's life:
   * creating it when the project has none, which only `create` or a write to
   * a project registered without one does.
   */
  #open(): Promise<Context.Context<Database>> {
    this.#database ??= this.#openClient()
      .then(async (client) => {
        await Effect.runPromise(
          Effect.provideContext(
            Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(this.#migrate)),
            client,
          ),
        );
        return Context.add(client, CommitListener, {
          committed: Effect.sync(() => this.#committed()),
        });
      })
      .catch((error: unknown) => {
        this.#database = undefined;
        throw new Error(`open project ${this.#project}: ${String(error)}`, { cause: error });
      });
    return this.#database;
  }

  #committed() {
    this.#announce();
    if (this.#summaries === undefined) return;
    // A write in a burst finds the alarm the first one set; one set later,
    // for a retry, is brought forward.
    const due = Date.now() + summaryDelay;
    this.ctx.waitUntil(
      this.ctx.storage
        .getAlarm()
        .then((alarm) =>
          alarm === null || alarm > due ? this.ctx.storage.setAlarm(due) : undefined,
        ),
    );
  }

  /** Moves the data version and sends it to every open page. */
  #announce() {
    this.#dataVersion++;
    const message = this.#versionMessage();
    for (const socket of this.ctx.getWebSockets()) {
      try {
        socket.send(message);
      } catch {
        // A send that throws mustn't fail the write or pass that called this, or keep
        // the other pages from hearing of it; a page that misses one hears
        // the current version when it reconnects.
      }
    }
  }

  #build() {
    const project = this.#project;
    const connection = (name: string) =>
      name === project
        ? Effect.tryPromise({ try: () => this.#open(), catch: (cause) => cause })
        : Effect.die(new Error(`this object serves project ${project}, not ${name}`));
    const store = Layer.effect(
      Store,
      Effect.map(readConfig(this.env), () =>
        Store.of({
          projects: Effect.sync(() => (this.#hasDatabase() ? [project] : [])),
          config: readConfig(this.env),
          connection,
          database: (name) => Layer.effectContext(connection(name)),
          // Its own project exists, so the server never asks to create it.
          createProject,
          withEmptyDatabase: (effect) =>
            Effect.flatMap(
              Effect.promise(() => this.#openClient()),
              (client) => Effect.provideContext(onEmptyStorage(effect), client),
            ),
          // The Worker resolved the name it forwards here, so the object's
          // own name needs no second trip to the Directory object.
          directory: {
            ...hostedDirectory,
            registerProject,
            resolveProject: (name) =>
              name === project ? Effect.succeed(project) : hostedDirectory.resolveProject(name),
          },
        }),
      ),
    );
    return appHandler(store, {
      version,
      dataVersion: () => Effect.sync(() => this.#dataVersion),
      changes: "socket",
      // ROTTA_DEV_EMAIL is set only for local development (config.ts
      // refuses it in a deployment), so the dev dashboard's pill doesn't
      // call generated data real.
      store: { path: project, live: !this.env.ROTTA_DEV_EMAIL?.trim() },
    });
  }
}
