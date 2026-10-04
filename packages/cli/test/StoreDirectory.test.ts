// A store directory's projects: names with '/' stored flat with '+', and
// listed by their names; and the store each environment defaults to.
import { assert, describe, it } from "@effect/vitest";
import { Store } from "@things/server";
import { Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, vi } from "vitest";
import { developmentStore, type Environment } from "../src/environment.ts";
import {
  isLiveStore,
  layerStoreDirectory,
  listProjects,
  paths,
  projectFileName,
  projectFromFileName,
  resolveDirectory,
} from "../src/StoreDirectory.ts";

const tempDir = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), "things-store-"))),
  (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
);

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
      const store = yield* Effect.provide(
        Effect.gen(function* () {
          return yield* Store;
        }),
        layerStoreDirectory(dir),
      );
      yield* Layer.build(store.database("scratch/demo")).pipe(Effect.scoped);
      yield* Layer.build(store.database("things")).pipe(Effect.scoped);

      assert.isTrue(existsSync(join(dir, "projects", "scratch+demo.db")));
      assert.isTrue(existsSync(join(dir, "projects", "things.db")));
      assert.notInclude(readdirSync(join(dir, "projects")), "scratch");
      assert.deepStrictEqual(yield* store.projects, ["scratch/demo", "things"]);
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

describe("resolveDirectory", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const resolved = (flag: string | undefined, env: Environment) =>
    Effect.runSync(resolveDirectory(flag, env));

  it("takes --dir in every environment", () => {
    vi.stubEnv("THINGS_DIR", "/elsewhere");
    for (const env of ["production", "development", "test"] as const) {
      assert.strictEqual(resolved("/store", env), "/store");
    }
  });

  it("defaults production to THINGS_DIR, else ~/.config/things", () => {
    vi.stubEnv("THINGS_DIR", "/elsewhere");
    assert.strictEqual(resolved(undefined, "production"), "/elsewhere");
    vi.stubEnv("THINGS_DIR", "");
    assert.strictEqual(resolved(undefined, "production"), join(homedir(), ".config", "things"));
  });

  it("defaults development to the checkout's storage/dev, ignoring THINGS_DIR", () => {
    vi.stubEnv("THINGS_DIR", "/elsewhere");
    const dir = resolved(undefined, "development");
    assert.strictEqual(dir, developmentStore);
    assert.isTrue(dir.endsWith(join("storage", "dev")));
  });

  it("gives test no default", () => {
    vi.stubEnv("THINGS_DIR", "/elsewhere");
    const error = Effect.runSync(Effect.flip(resolveDirectory(undefined, "test")));
    assert.include(error.message, "--dir");
  });
});

describe("isLiveStore", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is every production store, and outside production only the store production defaults to", () => {
    vi.stubEnv("THINGS_DIR", "/elsewhere");
    assert.isTrue(isLiveStore("/scratch", "production"));
    for (const env of ["development", "test"] as const) {
      assert.isFalse(isLiveStore("/scratch", env));
      assert.isTrue(isLiveStore("/elsewhere", env));
      assert.isTrue(isLiveStore(join(homedir(), ".config", "things"), env));
    }
  });
});
