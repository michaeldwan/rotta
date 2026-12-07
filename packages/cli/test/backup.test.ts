import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Backup from "../src/backup.ts";
import { backupName, parseName, type Reason } from "../src/backup.ts";
import * as StoreBackups from "../src/storeBackups.ts";
import { withServices } from "./services.ts";

const list = (...args: Parameters<typeof Backup.list>) => withServices(Backup.list(...args));
const create = (...args: Parameters<typeof Backup.create>) => withServices(Backup.create(...args));
const prune = (...args: Parameters<typeof Backup.prune>) => withServices(Backup.prune(...args));
const writeStamped = <E, R>(...args: Parameters<typeof Backup.writeStamped<E, R>>) =>
  withServices(Backup.writeStamped(...args));
const createBackup = (...args: Parameters<typeof StoreBackups.createBackup>) =>
  withServices(StoreBackups.createBackup(...args));

const hour = 60 * 60 * 1000;
const now = Date.UTC(2026, 6, 10, 12, 0, 0);

const tempDir = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), "rotta-backup-"))),
  (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
);

/** A backup file with only a name's worth of meaning: list and prune never open it. */
const place = (dir: string, time: number, reason: Reason) => {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, backupName(time, reason));
  writeFileSync(path, "backup");
  return path;
};

const database = (path: string, title = "kept") => {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS t (title TEXT)");
  db.prepare("INSERT INTO t VALUES (?)").run(title);
  return db;
};

describe("backup names", () => {
  it("round-trips the time and reason", () => {
    const name = backupName(Date.UTC(2026, 6, 8, 12, 0, 5, 900), "manual");
    assert.strictEqual(name, "things-20260708T120005Z-manual.db");
    assert.deepStrictEqual(parseName(name), {
      time: Date.UTC(2026, 6, 8, 12, 0, 5),
      reason: "manual",
    });
  });

  it("accepts every reason", () => {
    for (const reason of ["manual", "periodic", "premigrate", "prepull"] as const) {
      const time = Date.UTC(2026, 6, 8, 12, 0, 5);
      assert.deepStrictEqual(parseName(backupName(time, reason)), { time, reason });
    }
  });

  it("rejects names that aren't a backup's", () => {
    for (const name of [
      "notes.txt",
      "things-20260708T120000Z-other.db",
      "things-20261308T120000Z-manual.db",
      "things-20260708T120000Z-manual.db-wal",
      "archive.db",
      "things",
    ]) {
      assert.isUndefined(parseName(name), name);
    }
  });
});

describe("list", () => {
  it.effect("lists backups newest first, skipping other files", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const older = place(dir, now - 2 * hour, "manual");
      const newer = place(dir, now - hour, "periodic");
      writeFileSync(join(dir, "notes.txt"), "not a backup");
      mkdirSync(join(dir, backupName(now, "manual")));

      const files = yield* list(dir);
      assert.deepStrictEqual(files, [
        { path: newer, reason: "periodic", created_at: "2026-07-10T11:00:00Z", size: 6 },
        { path: older, reason: "manual", created_at: "2026-07-10T10:00:00Z", size: 6 },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("has none in a missing directory", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      assert.deepStrictEqual(yield* list(join(dir, "missing")), []);
    }).pipe(Effect.scoped),
  );
});

describe("create", () => {
  it.effect("snapshots a database a writer holds open, readable on its own", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const writer = database(join(dir, "project.db"));
      writer.exec("BEGIN; INSERT INTO t VALUES ('uncommitted')");
      const backups = join(dir, "backups", "project");

      const file = yield* create(join(dir, "project.db"), backups, "manual", now + 400);
      writer.exec("ROLLBACK");
      writer.close();

      assert.strictEqual(file.path, join(backups, "things-20260710T120000Z-manual.db"));
      assert.strictEqual(file.created_at, "2026-07-10T12:00:00Z");
      assert.strictEqual(file.size, statSync(file.path).size);
      assert.strictEqual(statSync(file.path).mode & 0o777, 0o600);
      assert.strictEqual(statSync(backups).mode & 0o777, 0o700);
      const copy = new DatabaseSync(file.path, { readOnly: true });
      const titles = copy
        .prepare("SELECT title FROM t")
        .all()
        .map((row) => row["title"]);
      copy.close();
      assert.deepStrictEqual(titles, ["kept"]);
    }).pipe(Effect.scoped),
  );

  it.effect("moves a second later when the name is taken", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      database(join(dir, "project.db")).close();
      const backups = join(dir, "backups");
      place(backups, now, "manual");

      const file = yield* create(join(dir, "project.db"), backups, "manual", now);
      assert.strictEqual(file.created_at, "2026-07-10T12:00:01Z");
    }).pipe(Effect.scoped),
  );

  // Another process that writes its backup under the name between the check
  // and the write: SQLite refuses the path, and that file is left alone.
  it.effect("moves a second later when another writer takes the name first", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const source = database(join(dir, "project.db"));
      yield* Effect.addFinalizer(() => Effect.sync(() => source.close()));
      const backups = join(dir, "backups");
      const taken = join(backups, "things-20260710T120000Z-replaced.db");
      let theirs: Buffer | undefined;

      const written = yield* writeStamped(backups, "replaced", now, (path) =>
        Effect.try(() => {
          if (path === taken) {
            source.prepare("VACUUM INTO ?").run(path);
            theirs = readFileSync(path);
          }
          source.prepare("VACUUM INTO ?").run(path);
        }),
      );
      assert.strictEqual(written.path, join(backups, "things-20260710T120001Z-replaced.db"));
      assert.strictEqual(statSync(written.path).mode & 0o777, 0o600);
      assert.deepStrictEqual(readFileSync(taken), theirs);
    }).pipe(Effect.scoped),
  );

  it.effect("fails for a missing or corrupt database, creating neither", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const backups = join(dir, "backups");
      const missing = yield* Effect.flip(create(join(dir, "missing.db"), backups, "manual", now));
      assert.include(missing.message, "no database");
      assert.isFalse(existsSync(join(dir, "missing.db")));

      writeFileSync(join(dir, "corrupt.db"), "not sqlite");
      const corrupt = yield* Effect.flip(create(join(dir, "corrupt.db"), backups, "manual", now));
      assert.include(corrupt.message, "not a database");
      assert.deepStrictEqual(readdirSync(backups), []);
    }).pipe(Effect.scoped),
  );
});

describe("prune", () => {
  it.effect("keeps 24h of backups, then the newest per UTC day until 72h", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const recent = place(dir, now - hour, "manual");
      const recentOther = place(dir, now - 23 * hour, "periodic");
      const dayOneOlder = place(dir, now - 30 * hour, "periodic");
      const dayOneNewest = place(dir, now - 26 * hour, "manual");
      const dayTwo = place(dir, now - 50 * hour, "periodic");
      const expired = place(dir, now - 80 * hour, "periodic");
      const exactlyThreeDays = place(dir, now - 72 * hour, "manual");

      const deleted = yield* prune(dir, now);
      assert.deepStrictEqual(
        deleted.map((file) => file.path),
        [expired, exactlyThreeDays, dayOneOlder],
      );
      assert.deepStrictEqual(
        (yield* list(dir)).map((file) => file.path),
        [recent, recentOther, dayOneNewest, dayTwo],
      );
    }).pipe(Effect.scoped),
  );
});

describe("prune and a prepull backup", () => {
  it.effect("never deletes one, and never keeps one as its day's newest", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const expired = place(dir, now - 200 * hour, "prepull");
      const dayOnePeriodic = place(dir, now - 30 * hour, "periodic");
      const dayOnePrepull = place(dir, now - 26 * hour, "prepull");

      assert.deepStrictEqual(yield* prune(dir, now), []);
      assert.deepStrictEqual(
        (yield* list(dir)).map((file) => file.path),
        [dayOnePrepull, dayOnePeriodic, expired],
      );
    }).pipe(Effect.scoped),
  );
});

describe("a project's backup in the store", () => {
  it.effect("goes into the project's '+' directory, with retention only there", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const root = join(dir, "backups");
      mkdirSync(join(dir, "projects"));
      database(join(dir, "projects", "scratch+demo.db")).close();
      const old = place(join(root, "scratch+demo"), now - 80 * hour, "manual");
      const other = place(join(root, "things"), now - 80 * hour, "manual");
      const topLevel = place(root, now - 80 * hour, "periodic");

      const backup = yield* createBackup(dir, "scratch/demo", now);
      assert.isTrue(backup.path.startsWith(join(root, "scratch+demo") + "/"));
      assert.strictEqual(backup.reason, "manual");
      assert.deepStrictEqual(
        (yield* list(join(root, "scratch+demo"))).map((file) => file.path),
        [backup.path],
      );
      assert.isFalse(existsSync(old));
      assert.isTrue(existsSync(other));
      assert.isTrue(existsSync(topLevel));
    }).pipe(Effect.scoped),
  );

  it.effect("is refused for an unusable name or a project with no database", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const unusable = yield* Effect.flip(createBackup(dir, "a+b", now));
      assert.include(unusable.message, "isn't usable as a project name");
      const missing = yield* Effect.flip(createBackup(dir, "nothing", now));
      assert.include(missing.message, "no project nothing");
      assert.isFalse(existsSync(join(dir, "backups")));
    }).pipe(Effect.scoped),
  );
});
