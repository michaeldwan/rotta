// Scratch stores for tests, and the projects in them: made and read through
// the store's own paths and database layers, with the core's snapshot fixture
// as their rows.
import { type IdCounter, readSnapshot, type Snapshot } from "@rotta/core";
import { seedSnapshotFixture } from "@rotta/core/testing";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { layerProjectDatabase, layerReadOnlyDatabase } from "../src/ProjectDatabase.ts";
import { paths } from "../src/StoreDirectory.ts";
import { tempDir } from "./processes.ts";
import { layerWithServices, withServices } from "./services.ts";

/** The paths of the store directory `dir`'s files (`paths`). */
export const storePaths = (dir: string) => Effect.runSync(withServices(paths(dir)));

/** Migrations to run in place of this build's, as `layerProjectDatabase` takes them. */
export type Migrations = Record<string, Effect.Effect<void, unknown, SqlClient>>;

/** A store directory with no projects, removed when the test ends. */
export const emptyStore = async () => {
  const dir = await tempDir("rotta-store-");
  await writeFile(join(dir, "config.json"), JSON.stringify({ owner: "tester" }));
  await mkdir(storePaths(dir).projects);
  return dir;
};

/** Runs `effect` on a project's database in the store, creating and migrating it if missing. */
export const onProject = <A, E>(
  dir: string,
  project: string,
  effect: Effect.Effect<A, E, SqlClient | IdCounter>,
  migrations?: Migrations,
) =>
  Effect.runPromise(
    Effect.provide(
      effect,
      layerWithServices(
        layerProjectDatabase(
          storePaths(dir).database(project),
          storePaths(dir).backups(project),
          migrations === undefined ? {} : { migrations },
        ),
      ),
    ),
  );

/** Retitles thing 1, so a project's rows differ from the fixture's. */
export const retitle = (title: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql`UPDATE things SET title = ${title} WHERE id = 1`;
  });

/** Fills a project in the store with the snapshot fixture, thing 1 titled `title` when given. */
export const seedProject = async (dir: string, project: string, title?: string) => {
  await onProject(dir, project, seedSnapshotFixture);
  if (title !== undefined) await onProject(dir, project, retitle(title));
};

/** A store whose project holds the snapshot fixture. */
export const storeWith = async (project: string, title?: string) => {
  const dir = await emptyStore();
  await seedProject(dir, project, title);
  return dir;
};

/** A project's rows, read as the store opens it. */
export const projectRows = (dir: string, project: string) => onProject(dir, project, readSnapshot);

/** The rows of a backup or another database file not in WAL mode, read without writing to it. */
export const fileRows = (file: string) =>
  Effect.runPromise(Effect.provide(readSnapshot, layerReadOnlyDatabase(file)));

/** The title of thing 1 in a snapshot. */
export const titleOf = (snapshot: Snapshot) => {
  const things = snapshot.tables["things"]!;
  return things.rows.find((row) => row[things.columns.indexOf("id")] === 1)![
    things.columns.indexOf("title")
  ];
};
