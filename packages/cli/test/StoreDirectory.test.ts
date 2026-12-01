// A store directory's projects: names with '/' stored flat with '+', and
// listed by their names, plus selection of a default store.
import { assert, describe, it } from "@effect/vitest";
import { Directory } from "@things/core";
import { Store } from "@things/server";
import { Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, vi } from "vitest";
import { layerProjectDatabase } from "../src/ProjectDatabase.ts";
import {
  checkDevelopmentStore,
  layerStoreDirectory,
  listProjects,
  openDirectory,
  paths,
  projectFileName,
  projectFromFileName,
  resolveDirectory,
  resolveProjectName,
  writeProject,
} from "../src/StoreDirectory.ts";

const tempDir = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), "things-store-"))),
  (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
);

/**
 * Whether the filesystem the temporary directories are on tells names apart
 * by case, so it can hold two files whose names differ only in case.
 */
const caseSensitive = (() => {
  const dir = mkdtempSync(join(tmpdir(), "things-case-"));
  try {
    writeFileSync(join(dir, "probe"), "");
    return !existsSync(join(dir, "PROBE"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

/** Renames a file to a name differing only in case, through a temporary name for a case-insensitive filesystem. */
const renameCase = (from: string, to: string) => {
  renameSync(from, `${from}.tmp`);
  renameSync(`${from}.tmp`, to);
};

describe("project file names", () => {
  it("maps each '/' to '+' and back", () => {
    for (const [project, file] of [
      ["things", "things"],
      ["scratch/demo", "scratch+demo"],
      ["md/things/web", "md+things+web"],
    ] as const) {
      assert.strictEqual(projectFileName(project), file);
      assert.strictEqual(projectFromFileName(file), project);
    }
  });

  it("maps no project from a file name no usable name gives", () => {
    for (const file of ["", "+demo", "demo+", "a++b", "a+_", "-+b", "a+..", "_", "a b"]) {
      assert.isUndefined(projectFromFileName(file), file);
    }
  });

  it("puts a project's database and backups at its file name", () => {
    const store = paths("/store");
    assert.strictEqual(store.database("things"), "/store/projects/things.db");
    assert.strictEqual(store.backups("things"), "/store/backups/things");
    assert.strictEqual(store.database("scratch/demo"), "/store/projects/scratch+demo.db");
    assert.strictEqual(store.backups("scratch/demo"), "/store/backups/scratch+demo");
  });
});

describe("listProjects", () => {
  it.effect("lists projects by name, sorted, skipping files no usable name maps to", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const projects = join(dir, "projects");
      mkdirSync(projects);
      for (const file of [
        "things.db",
        "scratch+demo.db",
        "md+web+app.db",
        "a++b.db",
        "_.db",
        "x+-.db",
        "notes.txt",
      ]) {
        writeFileSync(join(projects, file), "");
      }
      assert.deepStrictEqual(yield* listProjects(dir), ["md/web/app", "scratch/demo", "things"]);
    }).pipe(Effect.scoped),
  );

  it.effect("lists none when projects/ is missing", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* listProjects(yield* tempDir), []);
    }).pipe(Effect.scoped),
  );
});

describe("layerStoreDirectory", () => {
  it.effect("creates a slash-named project's database flat and lists it by name", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      writeFileSync(join(dir, "config.json"), JSON.stringify({ owner: "tester" }));
      yield* Effect.gen(function* () {
        const store = yield* Store;
        yield* Layer.build(store.database("scratch/demo")).pipe(Effect.scoped);
        yield* Layer.build(store.database("things")).pipe(Effect.scoped);

        assert.isTrue(existsSync(join(dir, "projects", "scratch+demo.db")));
        assert.isTrue(existsSync(join(dir, "projects", "things.db")));
        assert.notInclude(readdirSync(join(dir, "projects")), "scratch");
        assert.deepStrictEqual(yield* store.projects, ["scratch/demo", "things"]);
      }).pipe(Effect.provide(layerStoreDirectory(dir)));
    }).pipe(Effect.scoped),
  );

  it.effect("hands every user of a project the one shared connection, kept between uses", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      yield* Effect.gen(function* () {
        const store = yield* Store;
        const client = (project: string) =>
          Effect.map(store.connection(project), (context) => Context.get(context, SqlClient)).pipe(
            Effect.scoped,
          );
        const first = yield* client("things");
        assert.strictEqual(yield* client("things"), first);
        assert.notStrictEqual(yield* client("other"), first);
        assert.isTrue(existsSync(join(dir, "projects", "things.db")));
      }).pipe(Effect.provide(layerStoreDirectory(dir)));
    }).pipe(Effect.scoped),
  );
});

describe("the store's directory", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** A store with `config.json` and an empty file for each project's database. */
  const store = (files: ReadonlyArray<string>, config: unknown = { owner: "tester" }) =>
    Effect.map(tempDir, (dir) => {
      writeFileSync(join(dir, "config.json"), JSON.stringify(config));
      mkdirSync(join(dir, "projects"));
      for (const file of files) writeFileSync(join(dir, "projects", `${file}.db`), "");
      return dir;
    });

  const users = Effect.gen(function* () {
    const sql = yield* SqlClient;
    const rows = yield* sql<{ readonly name: string }>`SELECT name FROM users ORDER BY name`;
    return rows.map((row) => row.name);
  });

  /**
   * Runs a directory operation on the store's `directory.db` through a second
   * open of it, as a `things` command beside a running server does.
   */
  const onDirectory = <A, E>(dir: string, operation: Effect.Effect<A, E, SqlClient>) =>
    Effect.scoped(
      Effect.flatMap(
        openDirectory(dir, () => Effect.void),
        (directory) => directory(operation),
      ),
    );

  /** Runs `use` with the store over `dir`, collecting what it warns. */
  const withStore = <A, E>(dir: string, use: (store: Store["Service"]) => Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      const warnings: Array<string> = [];
      const result = yield* Effect.gen(function* () {
        return yield* use(yield* Store);
      }).pipe(
        Effect.provide(
          layerStoreDirectory(dir, {
            warn: (message) => Effect.sync(() => warnings.push(message)),
          }),
        ),
      );
      return { result, warnings };
    });

  it.effect("registers the owner and every project already in projects/ when it first opens", () =>
    Effect.gen(function* () {
      const dir = yield* store(["things", "scratch+demo"]);
      const { result, warnings } = yield* withStore(dir, (store) =>
        Effect.all({
          projects: store.directory.listProjects,
          users: onDirectory(dir, users),
        }),
      );
      assert.isTrue(existsSync(join(dir, "directory.db")));
      assert.deepStrictEqual(result, {
        projects: [
          { name: "scratch/demo", aliases: [] },
          { name: "things", aliases: [] },
        ],
        users: ["tester"],
      });
      assert.deepStrictEqual(warnings, []);
    }).pipe(Effect.scoped),
  );

  it.effect("registers $USER when config.json names no owner, and keeps what it registered", () =>
    Effect.gen(function* () {
      const dir = yield* store(["things"], {});
      vi.stubEnv("USER", "someone");
      yield* withStore(dir, () => onDirectory(dir, Directory.addAlias("things", "t")));
      vi.stubEnv("USER", "another");
      const { result } = yield* withStore(dir, (store) =>
        Effect.all({
          projects: store.directory.listProjects,
          users: onDirectory(dir, users),
        }),
      );
      assert.deepStrictEqual(result, {
        projects: [{ name: "things", aliases: ["t"] }],
        users: ["another", "someone"],
      });
    }).pipe(Effect.scoped),
  );

  it.effect("creates a project's database without registering it", () =>
    Effect.gen(function* () {
      const dir = yield* store([]);
      const { result } = yield* withStore(dir, (store) =>
        Effect.gen(function* () {
          yield* store.connection("alpha").pipe(Effect.scoped);
          yield* Layer.build(store.database("scratch/demo")).pipe(Effect.scoped);
          return yield* store.directory.listProjects;
        }),
      );
      // The server registers a project before its first write creates the
      // database (serverProjectDatabase.test.ts).
      assert.deepStrictEqual(result, []);
      assert.isTrue(existsSync(join(dir, "projects", "alpha.db")));
      assert.isTrue(existsSync(join(dir, "projects", "scratch+demo.db")));
    }).pipe(Effect.scoped),
  );

  it.effect("renames a project to its database's name when that differs only in case", () =>
    Effect.gen(function* () {
      const dir = yield* store(["Alpha"]);
      yield* withStore(dir, () => onDirectory(dir, Directory.addAlias("Alpha", "beta")));
      // Renamed by hand, or the store copied from another filesystem.
      renameCase(join(dir, "projects", "Alpha.db"), join(dir, "projects", "alpha.db"));
      // A database named like an alias is refused.
      writeFileSync(join(dir, "projects", "beta.db"), "");

      const { result, warnings } = yield* withStore(dir, (store) =>
        Effect.all({
          projects: store.directory.listProjects,
          databases: store.projects,
          alias: store.directory.resolveProject("BETA"),
        }),
      );
      assert.deepStrictEqual(result, {
        projects: [{ name: "alpha", aliases: ["beta"] }],
        databases: ["alpha", "beta"],
        alias: "alpha",
      });
      assert.lengthOf(warnings, 1);
      assert.include(warnings[0], join(dir, "projects", "beta.db"));
      assert.include(warnings[0], "an alias of project");
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(!caseSensitive)(
    "leaves out the other databases whose names differ only in case, warning",
    () =>
      Effect.gen(function* () {
        // Only a case-sensitive filesystem holds several; the core's shared
        // directory cases cover which is kept on any.
        const dir = yield* store(["alpha", "ALPHA", "Alpha"]);
        const opened = yield* withStore(dir, (store) =>
          Effect.all({
            projects: store.directory.listProjects,
            databases: store.projects,
          }),
        );
        // The first by name registers the project.
        assert.deepStrictEqual(opened.result, {
          projects: [{ name: "ALPHA", aliases: [] }],
          databases: ["ALPHA"],
        });
        assert.lengthOf(opened.warnings, 2);
        for (const [index, file] of ["Alpha.db", "alpha.db"].entries()) {
          assert.include(opened.warnings[index], `${join(dir, "projects", file)} is left out`);
          assert.include(opened.warnings[index], join(dir, "projects", "ALPHA.db"));
        }

        const reopen = () =>
          withStore(dir, (store) =>
            Effect.all({
              projects: store.directory.listProjects,
              databases: store.projects,
            }),
          );
        // Once ALPHA.db is gone, the first left by name is the project's,
        // which takes its name.
        rmSync(join(dir, "projects", "ALPHA.db"));
        const renamed = yield* reopen();
        assert.deepStrictEqual(renamed.result, {
          projects: [{ name: "Alpha", aliases: [] }],
          databases: ["Alpha"],
        });
        assert.lengthOf(renamed.warnings, 1);
        // One that appears later is left out, though it's first by name: the
        // project keeps the database it has.
        writeFileSync(join(dir, "projects", "ALPHA.db"), "");
        const kept = yield* reopen();
        assert.deepStrictEqual(kept.result, renamed.result);
        assert.lengthOf(kept.warnings, 2);
        assert.include(kept.warnings[0], `${join(dir, "projects", "ALPHA.db")} is left out`);
      }).pipe(Effect.scoped),
  );

  it.effect("sees another connection's writes to the directory without reopening it", () =>
    Effect.gen(function* () {
      const dir = yield* store(["things"]);
      const { result } = yield* withStore(dir, (store) =>
        Effect.gen(function* () {
          const before = yield* store.directory.resolveProject("t");
          // Another open of the directory, as a `things` command beside a
          // running server makes, with its own connection.
          yield* Effect.flatMap(openDirectory(dir), (other) =>
            other(Directory.addAlias("things", "t")),
          ).pipe(Effect.scoped);
          const after = yield* store.directory.resolveProject("t");
          return { before, after };
        }),
      );
      assert.deepStrictEqual(result, { before: undefined, after: "things" });
    }).pipe(Effect.scoped),
  );
});

describe("writeProject", () => {
  const titles = Effect.gen(function* () {
    const sql = yield* SqlClient;
    return (yield* sql<{ readonly title: string }>`SELECT title FROM things`).map(
      (row) => row.title,
    );
  });
  const addThing = (title: string) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      yield* sql`
        INSERT INTO things (id, type, title, created_at, updated_at) VALUES (1, 'note', ${title}, 0, 0)
      `;
    });
  const registered = (dir: string) =>
    Effect.scoped(
      Effect.flatMap(openDirectory(dir), (directory) => directory(Directory.listProjects)),
    ).pipe(Effect.map((projects) => projects.map((project) => project.name)));

  it.effect("creates, registers and migrates a project the store doesn't have", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const written = yield* writeProject(dir, "scratch/demo", addThing("first"));
      assert.deepInclude(written, {
        project: "scratch/demo",
        database: join(dir, "projects", "scratch+demo.db"),
        created: true,
      });
      assert.deepStrictEqual(yield* registered(dir), ["scratch/demo"]);
      // Nothing was there to back up before migrating.
      assert.isFalse(existsSync(join(dir, "backups")));

      const again = yield* writeProject(dir, "Scratch/Demo", titles);
      assert.deepInclude(again, { project: "scratch/demo", created: false, result: ["first"] });
    }).pipe(Effect.scoped),
  );

  it.effect("leaves no database and no registration when the write fails", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const failed = yield* Effect.flip(
        writeProject(dir, "alpha", Effect.andThen(addThing("lost"), Effect.fail("refused"))),
      );
      assert.strictEqual(failed, "refused");
      assert.deepStrictEqual(readdirSync(join(dir, "projects")), []);
      assert.deepStrictEqual(yield* registered(dir), []);
    }).pipe(Effect.scoped),
  );

  // A server's first write to the project, landing while this one is still
  // being built: the server's database is the project's, and stays.
  it.effect("refuses, leaving a database another writer created while it ran", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const database = join(dir, "projects", "alpha.db");
      const theirs = Layer.build(
        layerProjectDatabase(database, join(dir, "backups", "alpha")),
      ).pipe(
        Effect.flatMap((context) => Effect.provideContext(addThing("the server's"), context)),
        Effect.scoped,
      );
      const failed = yield* Effect.flip(
        writeProject(dir, "alpha", Effect.andThen(addThing("this run's"), theirs)),
      );
      assert.include(failed.message, "was created by another process while this ran");
      assert.deepStrictEqual(
        readdirSync(join(dir, "projects")).filter((name) => !/-(wal|shm)$/.test(name)),
        ["alpha.db"],
      );
      assert.deepStrictEqual(yield* registered(dir), ["alpha"]);
      const kept = yield* writeProject(dir, "alpha", titles);
      assert.deepInclude(kept, { created: false, result: ["the server's"] });
    }).pipe(Effect.scoped),
  );

  // Root writes where the mode says no one may.
  it.effect.skipIf(process.getuid?.() === 0)(
    "leaves no registration when the database can't be created",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempDir;
        const projects = join(dir, "projects");
        mkdirSync(projects);
        chmodSync(projects, 0o500);
        yield* Effect.addFinalizer(() => Effect.sync(() => chmodSync(projects, 0o700)));
        const failed = yield* Effect.flip(writeProject(dir, "alpha", addThing("lost")));
        assert.include(failed.message, `create ${join(projects, "alpha.db")}`);
        assert.deepStrictEqual(readdirSync(projects), []);
        assert.deepStrictEqual(yield* registered(dir), []);
      }).pipe(Effect.scoped),
  );

  // A database the directory hasn't heard of, named in another case: on a
  // filesystem that ignores case its file is the one the name finds, and on
  // one that doesn't the directory still gives the name to its project.
  it.effect("leaves a database that was there when the write fails, in whatever case", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      mkdirSync(join(dir, "projects"));
      yield* Layer.build(
        layerProjectDatabase(join(dir, "projects", "Foo.db"), join(dir, "backups", "Foo")),
      ).pipe(Effect.flatMap((context) => Effect.provideContext(addThing("kept"), context)));

      const failed = yield* Effect.flip(writeProject(dir, "foo", Effect.fail("refused")));
      assert.strictEqual(failed, "refused");
      assert.deepStrictEqual(
        readdirSync(join(dir, "projects")).filter((name) => name.endsWith(".db")),
        ["Foo.db"],
      );
      assert.deepStrictEqual(yield* registered(dir), ["Foo"]);
      const kept = yield* writeProject(dir, "foo", titles);
      assert.deepInclude(kept, { project: "Foo", created: false, result: ["kept"] });
    }).pipe(Effect.scoped),
  );
});

describe("resolveProjectName", () => {
  /** A store with an empty file for each project's database, and `alias` an alias of `things`. */
  const store = (files: ReadonlyArray<string>, alias: string) =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      mkdirSync(join(dir, "projects"));
      writeFileSync(join(dir, "projects", "things.db"), "");
      yield* Effect.flatMap(
        openDirectory(dir, () => Effect.void),
        (directory) => directory(Directory.addAlias("things", alias)),
      ).pipe(Effect.scoped);
      for (const file of files) writeFileSync(join(dir, "projects", `${file}.db`), "");
      return dir;
    });

  it.effect("resolves a project's name or alias, in any case, to the project's own name", () =>
    Effect.gen(function* () {
      const dir = yield* store([], "Foo");
      for (const name of ["things", "THINGS", "Foo", "foo"]) {
        assert.strictEqual(yield* resolveProjectName(dir, name), "things", name);
      }
      assert.strictEqual(yield* resolveProjectName(dir, "Nope"), "Nope");
    }).pipe(Effect.scoped),
  );

  it.effect("takes an alias over a database file of the same name", () =>
    Effect.gen(function* () {
      // foo.db's name is taken by the alias Foo, so the directory leaves it
      // unregistered, and the name is the alias's, as the server resolves it.
      const dir = yield* store(["foo"], "Foo");
      assert.strictEqual(yield* resolveProjectName(dir, "foo"), "things");
    }).pipe(Effect.scoped),
  );

  it.effect("gives a name back as given in a store without directory.db, creating none", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      mkdirSync(join(dir, "projects"));
      writeFileSync(join(dir, "projects", "things.db"), "");
      assert.strictEqual(yield* resolveProjectName(dir, "Things"), "Things");
      assert.isFalse(existsSync(join(dir, "directory.db")));
    }).pipe(Effect.scoped),
  );
});

describe("resolveDirectory", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("takes --dir in development and in tests", () => {
    for (const vitest of [undefined, "true"]) {
      vi.stubEnv("VITEST", vitest);
      assert.strictEqual(Effect.runSync(resolveDirectory("/store")), "/store");
    }
  });

  it("defaults development to the checkout's storage/dev, ignoring THINGS_DIR", () => {
    vi.stubEnv("VITEST", undefined);
    vi.stubEnv("THINGS_DIR", "/elsewhere");
    const dir = Effect.runSync(resolveDirectory(undefined));
    assert.isTrue(dir.endsWith(join("storage", "dev")));
  });

  it("gives test no default", () => {
    vi.stubEnv("VITEST", "true");
    const error = Effect.runSync(Effect.flip(resolveDirectory(undefined)));
    assert.include(error.message, "--dir");
  });

  it.effect("refuses overlap with a legacy store, even through a symlink", () =>
    Effect.gen(function* () {
      const base = yield* tempDir;
      const storage = join(base, "storage");
      const dev = join(storage, "dev");
      mkdirSync(storage);
      const alias = join(base, "alias");
      symlinkSync(storage, alias);

      for (const legacy of [storage, dev, join(dev, "old"), join(alias, "dev")]) {
        vi.stubEnv("THINGS_DIR", legacy);
        const error = yield* Effect.flip(checkDevelopmentStore(dev));
        assert.include(error.message, "overlaps the legacy store");
      }

      vi.stubEnv("THINGS_DIR", join(storage, "dev-other"));
      assert.strictEqual(yield* checkDevelopmentStore(dev), dev);
      assert.isFalse(existsSync(dev));
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a symlink at or immediately above the development store", () =>
    Effect.gen(function* () {
      const base = yield* tempDir;
      const storage = join(base, "storage");
      const dev = join(storage, "dev");
      const outside = join(base, "outside");

      assert.strictEqual(yield* checkDevelopmentStore(dev), dev);

      symlinkSync(outside, storage);
      assert.include((yield* Effect.flip(checkDevelopmentStore(dev))).message, storage);
      rmSync(storage);
      mkdirSync(storage);
      symlinkSync(outside, dev);
      assert.include((yield* Effect.flip(checkDevelopmentStore(dev))).message, dev);
      assert.isFalse(existsSync(outside));
    }).pipe(Effect.scoped),
  );
});
