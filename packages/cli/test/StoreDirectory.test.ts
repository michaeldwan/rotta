// A store directory's projects: names with '/' stored flat with '+', and
// listed by their names.
import { assert, describe, it } from "@effect/vitest";
import { Store } from "@things/server";
import { Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  layerStoreDirectory,
  listProjects,
  paths,
  projectFileName,
  projectFromFileName,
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
