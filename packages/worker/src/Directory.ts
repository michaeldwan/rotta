// The hosted store's directory: the one Durable Object (named "directory")
// that runs the core's directory (`Directory` in @rotta/core) over its own
// storage, the same users, projects and aliases a local store keeps in
// directory.db. Anyone allowed onto the server reaches every project in it.
// A project is registered by `create_project`, or by importing a snapshot into
// it, before its Project object creates its database.
//
// It also serves @rotta/server's app for what isn't one project's: the
// dashboard's shell, assets and project list, MCP for a request that names no
// project or names one the directory doesn't have, and the redirect or 404
// for a dashboard path that isn't a project's own name.
//
// The first request from a signed-in person registers the user named by the
// deployment's authentication middleware.
import { SqliteClient } from "@effect/sql-sqlite-do";
import { Directory as CoreDirectory, readBackupSnapshot, type SnapshotRefused } from "@rotta/core";
import { makeStoreDirectory, Store, StoreError, type StoreDirectory } from "@rotta/server";
import { DurableObject } from "cloudflare:workers";
import { type Context, Effect, Layer, ManagedRuntime } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";
import { isSqlError } from "effect/sql/SqlError";
import { appHandler, readConfig, version } from "./app.ts";
import { beforeMigrating, directoryBackupPrefix, saveScheduledBackup } from "./backupStorage.ts";
import type { WorkerEnv } from "./env.ts";
import { workerExports } from "./namespaces.ts";

/** A refusal the Worker answers with `status` and `{error, code, detail?}`. */
export interface Refused {
  readonly refused: {
    readonly status: number;
    readonly code: string;
    readonly error: string;
    readonly detail?: {
      readonly behind: SnapshotRefused["behind"];
      readonly migrations: ReadonlyArray<ReadonlyArray<string | number>> | undefined;
    };
  };
}

export const refused = (
  status: number,
  code: string,
  error: string,
  detail?: Refused["refused"]["detail"],
): Refused => ({
  refused: { status, code, error, ...(detail === undefined ? {} : { detail }) },
});

export const isRefused = (value: unknown): value is Refused =>
  typeof value === "object" && value !== null && "refused" in value;

type Fields<T extends abstract new (...args: any) => any> = ConstructorParameters<T>[0];

/**
 * A directory operation's outcome as it crosses RPC, which keeps an error's
 * fields but not its class: its value, or the refusal it failed with.
 */
export type Outcome<A> =
  | { readonly value: A }
  | {
      readonly error:
        | ({ readonly _tag: "NameTakenError" } & Fields<typeof CoreDirectory.NameTakenError>)
        | ({ readonly _tag: "InvalidNameError" } & Fields<typeof CoreDirectory.InvalidNameError>)
        | ({ readonly _tag: "ProjectNotFoundError" } & Fields<
            typeof CoreDirectory.ProjectNotFoundError
          >);
    };

export class Directory extends DurableObject<WorkerEnv> {
  // Set before any call reaches the object: the constructor blocks them until
  // the directory is migrated.
  #database!: Context.Context<SqlClient>;
  #handler: ((request: Request) => Promise<Response>) | undefined;
  readonly #directory: StoreDirectory = makeStoreDirectory((operation) =>
    Effect.suspend(() => Effect.provideContext(operation, this.#database)),
  );

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      const database = await ManagedRuntime.make(
        SqliteClient.layer({ storage: ctx.storage }),
      ).context();
      const migrate = CoreDirectory.makeMigrate(CoreDirectory.migrations, {
        beforeMigrating: () =>
          beforeMigrating(env.BACKUPS, directoryBackupPrefix, readBackupSnapshot),
      });
      await Effect.runPromise(Effect.provideContext(migrate, database));
      this.#database = database;
    });
  }

  override fetch(request: Request): Promise<Response> {
    this.#handler ??= this.#build();
    return this.#handler(request);
  }

  /**
   * The app, over a store with no project of its own to serve. Its projects
   * with a database are those the directory has: registering a project comes
   * before anything creates its database.
   */
  #build() {
    const unserved = Effect.die(new Error("no project is served here"));
    return appHandler(
      Layer.effect(
        Store,
        Effect.map(readConfig(this.env), () =>
          Store.of({
            projects: Effect.map(this.#directory.listProjects, (projects) =>
              projects.map((project) => project.name),
            ),
            config: readConfig(this.env),
            connection: () => unserved,
            database: () => Layer.effectContext(unserved),
            withEmptyDatabase: () => unserved,
            createProject,
            directory: this.#directory,
          }),
        ),
      ),
      {
        version,
        // Each project's database is its own object's: /_/projects asks it.
        projectActivity: (project) =>
          Effect.tryPromise(() => workerExports.Project.getByName(project).activity()),
      },
    );
  }

  resolveProject(name: string): Promise<Outcome<string | undefined>> {
    return outcomeOf(this.#directory.resolveProject(name));
  }

  listProjects(): Promise<Outcome<ReadonlyArray<CoreDirectory.DirectoryProject>>> {
    return outcomeOf(this.#directory.listProjects);
  }

  async backup(time: number): Promise<void> {
    const snapshot = await Effect.runPromise(
      Effect.provideContext(readBackupSnapshot, this.#database),
    );
    await saveScheduledBackup(this.env.BACKUPS, directoryBackupPrefix, time, snapshot);
  }

  registerProject(
    name: string,
  ): Promise<Outcome<{ readonly project: string; readonly registered: boolean }>> {
    return outcomeOf(this.#directory.registerProject(name));
  }

  unregisterProject(name: string): Promise<Outcome<void>> {
    return outcomeOf(this.#directory.unregisterProject(name));
  }

  /** Adds the user `name`, or does nothing when the directory has one by this name. */
  registerUser(
    name: string,
  ): Promise<Outcome<{ readonly user: string; readonly registered: boolean }>> {
    return outcomeOf(
      Effect.suspend(() =>
        Effect.provideContext(CoreDirectory.registerUser(name), this.#database),
      ).pipe(
        Effect.catchIf(isSqlError, (cause) =>
          Effect.fail(
            new StoreError({ message: `register user ${name}: ${cause.message}`, cause }),
          ),
        ),
      ),
    );
  }
}

/**
 * Runs a directory operation for an RPC caller: its outcome, with a refusal
 * as data. Any other failure rejects.
 */
export const outcomeOf = async <A>(
  operation: Effect.Effect<
    A,
    | CoreDirectory.NameTakenError
    | CoreDirectory.InvalidNameError
    | CoreDirectory.ProjectNotFoundError
    | StoreError
  >,
): Promise<Outcome<A>> => {
  const result = await Effect.runPromise(Effect.result(operation));
  if (result._tag === "Success") return { value: result.success };
  const error = result.failure;
  if (error._tag === "StoreError") throw new Error(error.message, { cause: error.cause });
  return { error: { ...error, _tag: error._tag } } as Outcome<A>;
};

/** The one Directory object. */
export const directory = () => workerExports.Directory.getByName("directory");

/** An RPC call's outcome as an Effect: its value, its refusal, or a `StoreError`. */
export const fromOutcome = <A, E>(
  call: () => Promise<Outcome<A>>,
): Effect.Effect<A, E | StoreError> =>
  Effect.tryPromise({
    try: call,
    catch: (cause) =>
      new StoreError({
        message: `directory: ${cause instanceof Error ? cause.message : String(cause)}`,
        cause,
      }),
  }).pipe(
    Effect.flatMap((outcome): Effect.Effect<A, unknown> => {
      if ("value" in outcome) return Effect.succeed(outcome.value);
      const { _tag, ...fields } = outcome.error;
      switch (_tag) {
        case "NameTakenError":
          return Effect.fail(
            new CoreDirectory.NameTakenError(fields as Fields<typeof CoreDirectory.NameTakenError>),
          );
        case "InvalidNameError":
          return Effect.fail(
            new CoreDirectory.InvalidNameError(
              fields as Fields<typeof CoreDirectory.InvalidNameError>,
            ),
          );
        case "ProjectNotFoundError":
          return Effect.fail(
            new CoreDirectory.ProjectNotFoundError(
              fields as Fields<typeof CoreDirectory.ProjectNotFoundError>,
            ),
          );
      }
    }),
  ) as Effect.Effect<A, E | StoreError>;

/**
 * The server's directory (`Store.directory`) on the Directory object, for the
 * Worker's own app and each Project object's. It has no databases to
 * register: a hosted project's database is created only by `create_project`
 * or an import, each of which registers the project first.
 */
export const hostedDirectory: StoreDirectory = {
  resolveProject: (name) => fromOutcome(() => directory().resolveProject(name)),
  listProjects: fromOutcome(() => directory().listProjects()),
  registerProject: (name) => fromOutcome(() => directory().registerProject(name)),
  unregisterProject: (name) => fromOutcome(() => directory().unregisterProject(name)),
  registerDatabases: () => Effect.void,
};

/**
 * `Store.createProject` for the Worker's apps: the project's own object
 * registers it and creates its database (`Project.create`).
 */
export const createProject: Store["Service"]["createProject"] = (name) =>
  fromOutcome<
    { readonly project: string; readonly created: boolean },
    CoreDirectory.NameTakenError | CoreDirectory.InvalidNameError
  >(() => workerExports.Project.getByName(name).create());
