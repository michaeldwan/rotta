// The server's ProjectDatabase on a store directory: a new project's first
// write registers it in the directory, unless the directory has given its
// name to an alias since the server was built for it, and takes the
// registration back when the database fails to open. A project whose
// database's name changed case takes the database's name.
import { assert, describe, it } from "@effect/vitest";
import { Directory, IdCounter } from "@things/core";
import { layerProjectDatabase, ProjectDatabase, Store } from "@things/server";
import { Context, Effect, Exit, Layer } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";
import { existsSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layerStoreDirectory, openDirectory } from "../src/StoreDirectory.ts";

const tempDir = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), "things-store-"))),
  (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
);

/**
 * Runs a directory operation on the store's `directory.db` through a second
 * open of it, as a `things` command beside a running server does.
 */
const onDirectory = <A, E>(dir: string, operation: Effect.Effect<A, E, SqlClient>) =>
  Effect.scoped(Effect.flatMap(openDirectory(dir), (directory) => directory(operation)));

/**
 * Builds `project`'s ProjectDatabase on the store, then has `before` change the
 * directory, then makes the project's first write.
 */
const firstWrite = (dir: string, project: string, before: Effect.Effect<unknown, unknown>) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const database = yield* Layer.build(layerProjectDatabase(project)).pipe(
      Effect.map((context) => Context.get(context, ProjectDatabase)),
    );
    assert.isTrue(database.isNew());
    yield* before;
    const written = yield* Effect.result(database.write(Effect.void));
    return { written, projects: yield* store.directory.listProjects };
  }).pipe(Effect.provide(layerStoreDirectory(dir)), Effect.scoped);

describe("a new project's first write", () => {
  it.effect("registers the project and creates its database", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const { written, projects } = yield* firstWrite(dir, "fresh", Effect.void);
      assert.isTrue(written._tag === "Success" && written.success.created);
      assert.deepStrictEqual(projects, [{ name: "fresh", aliases: [] }]);
      assert.isTrue(existsSync(join(dir, "projects", "fresh.db")));
    }).pipe(Effect.scoped),
  );

  it.effect("is refused when the name became an alias, creating no database", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const { written, projects } = yield* firstWrite(
        dir,
        "late",
        onDirectory(
          dir,
          Effect.andThen(Directory.registerProject("things"), Directory.addAlias("things", "late")),
        ),
      );
      assert.isTrue(written._tag === "Failure" && written.failure._tag === "NameTakenError");
      assert.deepStrictEqual(projects, [{ name: "things", aliases: ["late"] }]);
      assert.isFalse(existsSync(join(dir, "projects", "late.db")));
    }).pipe(Effect.scoped),
  );

  it.effect("is refused when the name became an alias in another case", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const { written, projects } = yield* firstWrite(
        dir,
        "Late",
        onDirectory(
          dir,
          Effect.andThen(Directory.registerProject("things"), Directory.addAlias("things", "late")),
        ),
      );
      assert.isTrue(written._tag === "Failure" && written.failure._tag === "NameTakenError");
      assert.deepStrictEqual(projects, [{ name: "things", aliases: ["late"] }]);
      assert.deepStrictEqual(readdirSync(join(dir, "projects")), []);
    }).pipe(Effect.scoped),
  );

  it.effect("writes to a project registered in another case since, which takes its name", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const { written, projects } = yield* firstWrite(
        dir,
        "Fresh",
        onDirectory(dir, Directory.registerProject("fresh")),
      );
      assert.isTrue(written._tag === "Success");
      assert.deepStrictEqual(projects, [{ name: "fresh", aliases: [] }]);
      assert.deepStrictEqual(
        readdirSync(join(dir, "projects")).filter((name) => name.endsWith(".db")),
        ["Fresh.db"],
      );
      // The next look at the store's databases renames the project.
      const reopened = yield* Effect.gen(function* () {
        const store = yield* Store;
        return yield* store.directory.listProjects;
      }).pipe(Effect.provide(layerStoreDirectory(dir)), Effect.scoped);
      assert.deepStrictEqual(reopened, [{ name: "Fresh", aliases: [] }]);
    }).pipe(Effect.scoped),
  );

  it.effect("removes the registration again when the database fails to open", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      // The store, but no project's database opens.
      const failing = Layer.effect(
        Store,
        Effect.gen(function* () {
          const store = yield* Store;
          return Store.of({ ...store, connection: () => Effect.die(new Error("won't open")) });
        }),
      ).pipe(Layer.provide(layerStoreDirectory(dir)));
      const { written, projects } = yield* Effect.gen(function* () {
        const store = yield* Store;
        const database = yield* Layer.build(layerProjectDatabase("fresh")).pipe(
          Effect.map((context) => Context.get(context, ProjectDatabase)),
        );
        const written = yield* Effect.exit(database.write(Effect.void));
        return { written, projects: yield* store.directory.listProjects };
      }).pipe(Effect.provide(failing), Effect.scoped);
      assert.isTrue(Exit.isFailure(written));
      assert.deepStrictEqual(projects, []);
    }).pipe(Effect.scoped),
  );
});

describe("a project whose database's name changed case", () => {
  /**
   * Builds the ProjectDatabase of the project `name` names, resolved as the
   * server resolves a request's, and takes the next thing id with a write.
   */
  const nextId = (dir: string, name: string) =>
    Effect.gen(function* () {
      const store = yield* Store;
      const project = (yield* store.directory.resolveProject(name)) ?? name;
      const database = yield* Layer.build(layerProjectDatabase(project)).pipe(
        Effect.map((context) => Context.get(context, ProjectDatabase)),
      );
      const isNew = database.isNew();
      const written = yield* database.write(Effect.flatMap(IdCounter, (ids) => ids.nextThingId));
      return { project, isNew, created: written.created, id: written.result as number };
    }).pipe(Effect.provide(layerStoreDirectory(dir)), Effect.scoped);

  it.effect("is the project, by the database's name, and its first write creates nothing", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      assert.deepStrictEqual(yield* nextId(dir, "Alpha"), {
        project: "Alpha",
        isNew: true,
        created: true,
        id: 1,
      });
      // The file is renamed by hand, or the store copied from another
      // filesystem. Through a temporary name, which a case-insensitive
      // filesystem needs.
      const projects = join(dir, "projects");
      assert.deepStrictEqual(readdirSync(projects), ["Alpha.db"]);
      renameSync(join(projects, "Alpha.db"), join(projects, "tmp.db"));
      renameSync(join(projects, "tmp.db"), join(projects, "alpha.db"));

      // The counter continues the existing database's.
      assert.deepStrictEqual(yield* nextId(dir, "Alpha"), {
        project: "alpha",
        isNew: false,
        created: false,
        id: 2,
      });
      assert.deepStrictEqual(
        readdirSync(projects).filter((name) => name.endsWith(".db")),
        ["alpha.db"],
      );
    }).pipe(Effect.scoped),
  );
});
