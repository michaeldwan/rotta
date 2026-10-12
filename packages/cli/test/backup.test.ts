import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  chmodSync,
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
import {
  backupName,
  create,
  due,
  list,
  parseName,
  prune,
  runPeriodic,
  type Reason,
  writeStamped,
} from "../src/backup.ts";
import { failures, makeBackupMonitor, staleAfter } from "../src/backupStatus.ts";
import {
  listBackups,
  periodicBackups,
  projectsWithBackups,
  pruneBackups,
} from "../src/storeBackups.ts";

const hour = 60 * 60 * 1000;
const now = Date.UTC(2026, 6, 10, 12, 0, 0);

const tempDir = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), "things-backup-"))),
  (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
);

/** The project a backup or periodic result is of, or `directory.db` for the directory's. */
const of = (item: { readonly project: string } | { readonly directory: true }) =>
  "project" in item ? item.project : "directory.db";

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

describe("periodic backups", () => {
  it.effect("are due when none is newer than 2h; a manual one doesn't count", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      assert.isTrue(yield* due(join(dir, "missing"), now));
      place(dir, now - hour, "manual");
      assert.isTrue(yield* due(dir, now));
      place(dir, now - 2 * hour, "periodic");
      assert.isFalse(yield* due(dir, now));
      assert.isTrue(yield* due(dir, now + 1000));
    }).pipe(Effect.scoped),
  );

  it.effect("take a backup when due, then prune either way", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      database(join(dir, "project.db")).close();
      const backups = join(dir, "backups");
      const expired = place(backups, now - 80 * hour, "manual");

      const first = yield* runPeriodic(join(dir, "project.db"), backups, now);
      assert.strictEqual(first?.reason, "periodic");
      assert.isFalse(existsSync(expired));

      const again = yield* runPeriodic(join(dir, "project.db"), backups, now + hour);
      assert.isUndefined(again);
      assert.lengthOf(yield* list(backups), 1);
    }).pipe(Effect.scoped),
  );

  it.effect("report a project whose backups directory can't be written, and back up the rest", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      mkdirSync(join(dir, "projects"));
      database(join(dir, "projects", "demo.db")).close();
      database(join(dir, "projects", "other.db")).close();
      mkdirSync(join(dir, "backups", "demo"), { recursive: true });
      chmodSync(join(dir, "backups", "demo"), 0o500);

      const results = yield* periodicBackups(dir, now);
      chmodSync(join(dir, "backups", "demo"), 0o700);
      const [demo, other] = results;
      assert.strictEqual(demo && of(demo), "demo");
      assert.include(
        demo !== undefined && "error" in demo ? demo.error.message : "",
        "periodic backup of demo",
      );
      assert.strictEqual(
        other !== undefined && "created" in other ? other.created?.reason : undefined,
        "periodic",
      );
    }).pipe(Effect.scoped),
  );
});

describe("backup status", () => {
  const setUp = (dir: string) => {
    mkdirSync(join(dir, "projects"));
    database(join(dir, "projects", "demo.db")).close();
    return makeBackupMonitor(dir);
  };
  const demoStatus = (monitor: ReturnType<typeof makeBackupMonitor>, at: number) =>
    Effect.map(monitor.status(at), (all) => {
      assert.deepStrictEqual(
        all.map((status) => ("project" in status ? status.project : "directory.db")),
        ["demo"],
      );
      return all[0]!;
    });

  it.effect("reports nothing wrong before the first check and after one that backs up", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const monitor = setUp(dir);
      assert.deepStrictEqual(yield* demoStatus(monitor, now), { project: "demo", stale: false });

      const results = yield* monitor.check(now);
      assert.isUndefined(failures(results));
      assert.deepStrictEqual(yield* demoStatus(monitor, now), {
        project: "demo",
        checked_at: new Date(now).toISOString(),
        newest_backup_at: new Date(now).toISOString(),
        stale: false,
      });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "reports a failed check and a stale backup, then clears both once a check succeeds",
    () =>
      Effect.gen(function* () {
        const dir = yield* tempDir;
        const monitor = setUp(dir);
        yield* monitor.check(now);
        const backups = join(dir, "backups", "demo");

        // Due again after two hours; the directory refuses the new file.
        chmodSync(backups, 0o500);
        const failedAt = now + 3 * hour;
        const results = yield* monitor
          .check(failedAt)
          .pipe(Effect.ensuring(Effect.sync(() => chmodSync(backups, 0o700))));
        assert.include(failures(results), "periodic backup of demo");
        const failed = yield* demoStatus(monitor, failedAt);
        assert.include(failed.error, "periodic backup of demo");
        assert.strictEqual(failed.checked_at, new Date(failedAt).toISOString());
        assert.strictEqual(failed.newest_backup_at, new Date(now).toISOString());
        assert.isFalse(failed.stale);

        // Past twice the interval, the old backup is stale as well.
        assert.isTrue((yield* demoStatus(monitor, now + staleAfter + 1000)).stale);
        assert.isFalse((yield* demoStatus(monitor, now + staleAfter)).stale);

        const recoveredAt = now + 5 * hour;
        assert.isUndefined(failures(yield* monitor.check(recoveredAt)));
        assert.deepStrictEqual(yield* demoStatus(monitor, recoveredAt), {
          project: "demo",
          checked_at: new Date(recoveredAt).toISOString(),
          newest_backup_at: new Date(recoveredAt).toISOString(),
          stale: false,
        });
      }).pipe(Effect.scoped),
  );

  it.effect("reports a project with no backup after a check as stale", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const monitor = setUp(dir);
      yield* monitor.check(now);
      rmSync(join(dir, "backups", "demo"), { recursive: true });
      const status = yield* demoStatus(monitor, now + hour);
      assert.isUndefined(status.newest_backup_at);
      assert.isTrue(status.stale);
    }).pipe(Effect.scoped),
  );
});

describe("store backups", () => {
  it.effect("ignore top-level files when listing and pruning project backups", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const root = join(dir, "backups");
      // A top-level file with a backup name old enough to prune must stay untouched.
      const topLevelBackup = place(root, now - 80 * hour, "periodic");
      writeFileSync(join(root, "archive.db"), "unrelated");
      const things = place(join(root, "things"), now - 80 * hour, "manual");
      const other = place(join(root, "other"), now - hour, "manual");

      assert.deepStrictEqual(yield* projectsWithBackups(dir), ["other", "things"]);
      assert.deepStrictEqual(
        (yield* listBackups(dir, undefined)).map((file) => [of(file), file.path]),
        [
          ["other", other],
          ["things", things],
        ],
      );
      const deleted = yield* pruneBackups(dir, undefined, now);
      assert.deepStrictEqual(
        deleted.map((file) => [of(file), file.path]),
        [["things", things]],
      );
      assert.isTrue(existsSync(topLevelBackup));
      assert.isTrue(existsSync(join(root, "archive.db")));
    }).pipe(Effect.scoped),
  );

  it.effect("keep a slash-named project's backups in its '+' directory, listed by name", () =>
    Effect.gen(function* () {
      const dir = yield* tempDir;
      const root = join(dir, "backups");
      mkdirSync(join(dir, "projects"));
      database(join(dir, "projects", "scratch+demo.db")).close();
      const things = place(join(root, "things"), now - hour, "manual");
      // Directories no usable project name maps to.
      place(join(root, "a++b"), now - hour, "manual");
      place(join(root, "_"), now - hour, "manual");

      const created = yield* periodicBackups(dir, now);
      assert.strictEqual(created.length, 1);
      assert.strictEqual(created[0] && of(created[0]), "scratch/demo");
      const backup =
        created[0] !== undefined && "created" in created[0] ? created[0].created : undefined;
      assert.strictEqual(backup?.path.startsWith(join(root, "scratch+demo") + "/"), true);

      assert.deepStrictEqual(yield* projectsWithBackups(dir), ["scratch/demo", "things"]);
      assert.deepStrictEqual(
        (yield* listBackups(dir, "scratch/demo")).map((file) => [of(file), file.path]),
        [["scratch/demo", backup?.path]],
      );
      assert.deepStrictEqual((yield* listBackups(dir, undefined)).map(of), [
        "scratch/demo",
        "things",
      ]);
      assert.deepStrictEqual(
        (yield* listBackups(dir, "things")).map((file) => file.path),
        [things],
      );
      const refused = yield* Effect.flip(listBackups(dir, "a+b"));
      assert.include(refused.message, "isn't usable as a project name");
    }).pipe(Effect.scoped),
  );
});
