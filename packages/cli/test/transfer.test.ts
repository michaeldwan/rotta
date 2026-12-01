// `things push` and `things pull` against a stand-in for the hosted server
// (hostedFake.ts): mostly through `pushProject` and `pullProject`, with each
// command run as a process once for what it prints and how it exits. The
// Worker itself is on the other end in tests/mcp/push-pull.test.ts.
import { copyFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { Directory, migrations, type Snapshot, snapshotState } from "@things/core";
import { Effect, Fiber } from "effect";
import { assert, describe, it } from "vitest";
import { openDirectory, paths } from "../src/StoreDirectory.ts";
import * as Backup from "../src/backup.ts";
import {
  loadProject,
  type PullOptions,
  pullProject,
  type PushOptions,
  pushProject,
  saveProject,
  settlingSave,
} from "../src/transfer.ts";
import { type HostedFake, startHostedFake } from "./hostedFake.ts";
import { freePort, runCli as run, spawnCli, waitForServer } from "./processes.ts";
import {
  emptyStore,
  fileRows,
  onProject,
  projectRows,
  retitle,
  seedProject,
  storeWith,
  titleOf,
} from "./stores.ts";

/** `things push`, in this process. */
const push = (options: Omit<PushOptions, "replace"> & { readonly replace?: boolean }) =>
  Effect.runPromise(pushProject({ replace: false, ...options }));

/** `things pull`, in this process. */
const pull = (options: Omit<PullOptions, "replace"> & { readonly replace?: boolean }) =>
  Effect.runPromise(pullProject({ replace: false, ...options }));

/** What a push or pull was refused with: the message the command prints. */
const refusal = (transfer: Promise<unknown>) =>
  transfer.then(
    () => assert.fail("it wasn't refused"),
    (error: Error) => error.message,
  );

const line = (stdout: string) => JSON.parse(stdout) as Record<string, unknown>;

/** How many rows each of a snapshot's tables has: what a transfer reports as `rows`. */
const counts = (snapshot: Snapshot) =>
  Object.fromEntries(
    Object.entries(snapshot.tables).map(([table, { rows }]) => [table, rows.length]),
  );

/** The store's projects as its directory lists them. */
const registered = (dir: string) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(openDirectory(dir), (directory) => directory(Directory.listProjects)),
    ),
  ).then((projects) => projects.map((project) => project.name));

/** The store's backups of a project, newest first. */
const backups = (dir: string, project: string) =>
  Effect.runPromise(Backup.list(paths(dir).backups(project)));

/** The files `push --replace` has saved for a hosted project. */
const savedFor = (dir: string, project: string) => {
  const folder = paths(dir).hostedBackups(project);
  return existsSync(folder) ? readdirSync(folder) : [];
};

/** A stand-in whose project holds the fixture, thing 1 titled `theirs`. */
const hostedWith = async (project: string) => {
  const fake = await startHostedFake();
  await seedProject(fake.store, project, "theirs");
  return fake;
};

/** This build's migrations and one more, which changes nothing. */
const ahead = { ...migrations, "9999_later": Effect.void };
/** This build's migrations but the newest. */
const behind = Object.fromEntries(Object.entries(migrations).slice(0, -1));

/** Makes the stand-in's exports say they were taken at other migrations than they were. */
const exportingAt = (
  fake: HostedFake,
  change: (keys: Snapshot["migrations"]) => Snapshot["migrations"],
) => {
  fake.onExport = (reply) => ({
    ...reply,
    snapshot: { ...reply.snapshot, migrations: change(reply.snapshot.migrations) },
  });
};

describe("things push", () => {
  it("as a command, prints what it copied, and prints a refusal on stderr and exits 1", async () => {
    const dir = await storeWith("alpha");
    const fake = await startHostedFake();
    const result = await run(["push", "alpha", fake.origin, "--dir", dir]);
    assert.strictEqual(result.code, 0, result.stderr);
    const local = await projectRows(dir, "alpha");
    const printed = line(result.stdout);
    assert.deepStrictEqual(printed, {
      project: "alpha",
      server: fake.origin,
      from: "alpha",
      snapshot: printed["snapshot"],
      rows: counts(local),
    });
    assert.deepStrictEqual(await projectRows(fake.store, "alpha"), local);

    const again = await run(["push", "alpha", fake.origin, "--dir", dir]);
    assert.strictEqual(again.code, 1);
    assert.match(again.stderr, /^things: project alpha on .* already has things: pass --replace/);
    assert.strictEqual(again.stdout, "");
  });

  it("sends a fresh manual backup of the project, with every row and sequence", async () => {
    const dir = await storeWith("alpha");
    const fake = await startHostedFake();
    const pushed = await push({ dir, project: "alpha", server: fake.origin });
    const local = await projectRows(dir, "alpha");
    assert.deepStrictEqual(await projectRows(fake.store, "alpha"), local);
    assert.isAbove(local.sequences[0]![1], local.tables["comments"]!.rows.length);
    assert.deepStrictEqual(pushed.rows, counts(local));
    assert.deepInclude((await backups(dir, "alpha"))[0], {
      path: pushed.snapshot,
      reason: "manual",
    });
    assert.deepStrictEqual(await fileRows(pushed.snapshot), local);
  });

  it("names the hosted project by the local one's own name, or as --as says", async () => {
    const dir = await storeWith("alpha");
    await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(openDirectory(dir), (directory) =>
          directory(Directory.addAlias("alpha", "first")),
        ),
      ),
    );
    const fake = await startHostedFake();
    for (const name of ["first", "ALPHA"]) {
      const pushed = await push({ dir, project: name, server: fake.origin, replace: true });
      assert.deepInclude(pushed, { project: "alpha", from: "alpha" });
    }
    const renamed = await push({ dir, project: "first", server: fake.origin, as: "team/beta" });
    assert.deepInclude(renamed, { project: "team/beta", from: "alpha" });
    assert.deepStrictEqual(
      await projectRows(fake.store, "team/beta"),
      await projectRows(dir, "alpha"),
    );
    assert.isFalse(fake.has("first"));
  });

  it("refuses a hosted project that has things, changing and saving nothing", async () => {
    const dir = await storeWith("alpha");
    const fake = await hostedWith("alpha");
    const before = await projectRows(fake.store, "alpha");
    assert.include(
      await refusal(push({ dir, project: "alpha", server: fake.origin })),
      "already has things: pass --replace",
    );
    assert.deepStrictEqual(await projectRows(fake.store, "alpha"), before);
    assert.deepStrictEqual(savedFor(dir, "alpha"), []);
  });

  it("with --replace saves the hosted rows as a project database, replaces them, and pushes them back from it", async () => {
    const dir = await storeWith("alpha", "ours");
    const fake = await hostedWith("alpha");
    const before = await projectRows(fake.store, "alpha");

    const pushed = await push({ dir, project: "alpha", server: fake.origin, replace: true });
    const saved = pushed.saved!;
    assert.match(saved, /things-\d{8}T\d{6}Z-replaced\.db$/);
    // One file, with nothing beside it, holding exactly the rows replaced.
    assert.deepStrictEqual(
      savedFor(dir, "alpha").map((name) => join(paths(dir).hostedBackups("alpha"), name)),
      [saved],
    );
    assert.deepStrictEqual(await fileRows(saved), before);
    assert.deepStrictEqual(await projectRows(fake.store, "alpha"), await projectRows(dir, "alpha"));
    // Not a backup of the local project: neither listed nor pruned as one,
    // however old.
    const listed = await backups(dir, "alpha");
    assert.notInclude(
      listed.map((file) => file.path),
      saved,
    );
    const year = 365 * 24 * 60 * 60 * 1000;
    await Effect.runPromise(Backup.prune(paths(dir).backups("alpha"), Date.now() + year));
    assert.isTrue(existsSync(saved));

    // From a store with no project by the name: the file is the whole source.
    const restored = await push({
      dir: await emptyStore(),
      project: "alpha",
      server: fake.origin,
      snapshot: saved,
      replace: true,
    });
    assert.deepInclude(restored, { project: "alpha", snapshot: saved });
    assert.notProperty(restored, "from");
    assert.deepStrictEqual(await projectRows(fake.store, "alpha"), before);
  });

  it("with --replace onto a project the server doesn't have, creates it and saves nothing", async () => {
    const dir = await storeWith("alpha");
    const fake = await startHostedFake();
    const pushed = await push({ dir, project: "alpha", server: fake.origin, replace: true });
    assert.notProperty(pushed, "saved");
    assert.deepStrictEqual(savedFor(dir, "alpha"), []);
    assert.deepStrictEqual(await projectRows(fake.store, "alpha"), await projectRows(dir, "alpha"));
  });

  it("refuses to replace a hosted project that changed after its rows were saved, and removes what it saved", async () => {
    const dir = await storeWith("alpha", "ours");
    const fake = await hostedWith("alpha");
    fake.afterExport = (project) =>
      onProject(fake.store, project, retitle("written since the export"));
    assert.include(
      await refusal(push({ dir, project: "alpha", server: fake.origin, replace: true })),
      "changed after its rows were saved, so nothing was replaced",
    );
    assert.strictEqual(titleOf(await projectRows(fake.store, "alpha")), "written since the export");
    assert.deepStrictEqual(savedFor(dir, "alpha"), []);
  });

  it("refuses to replace when the saved rows aren't in the state the server named", async () => {
    const dir = await storeWith("alpha", "ours");
    const fake = await hostedWith("alpha");
    fake.onExport = (reply) => ({ ...reply, state: "0".repeat(64) });
    assert.include(
      await refusal(push({ dir, project: "alpha", server: fake.origin, replace: true })),
      "aren't in the state the server says it sent",
    );
    assert.notInclude(fake.requests, "POST /_/import");
    assert.deepStrictEqual(savedFor(dir, "alpha"), []);
  });

  it("says which end is behind when the server has run other migrations", async () => {
    const dir = await storeWith("alpha");
    const newer = await startHostedFake(ahead);
    const local = await refusal(push({ dir, project: "alpha", server: newer.origin }));
    assert.include(local, `project alpha in ${dir} is behind the hosted server at ${newer.origin}`);
    assert.include(local, "9999_later. Update this things");
    assert.isFalse(newer.has("alpha"));

    const older = await startHostedFake(behind);
    const hosted = await refusal(push({ dir, project: "alpha", server: older.origin }));
    assert.include(
      hosted,
      `the hosted server at ${older.origin} is behind project alpha in ${dir}`,
    );
    assert.include(hosted, "Deploy the hosted server");
    assert.isFalse(older.has("alpha"));
  });

  it("with --replace, refuses before saving when the server has run other migrations", async () => {
    const dir = await storeWith("alpha", "ours");
    const fake = await hostedWith("alpha");
    exportingAt(fake, (keys) => [...keys, [9999, "later"]]);
    const refused = await refusal(
      push({ dir, project: "alpha", server: fake.origin, replace: true }),
    );
    assert.include(refused, `this things is behind the hosted server at ${fake.origin}`);
    assert.include(refused, "9999_later. Update this things, then push again");
    assert.notInclude(fake.requests, "POST /_/import");
    assert.strictEqual(titleOf(await projectRows(fake.store, "alpha")), "theirs");
    assert.isFalse(existsSync(join(dir, "backups", "@hosted")));
  });

  it("refuses unusable names, a project the store doesn't have and a server that isn't https, before any request or backup", async () => {
    const dir = await storeWith("alpha");
    const fake = await startHostedFake();
    const given = { dir, server: fake.origin };
    for (const [options, message] of [
      [{ ...given, project: "nope" }, `no project nope in ${dir}`],
      [{ ...given, project: "a//b" }, "isn't usable as a project name"],
      [{ ...given, project: "alpha", as: "a+b" }, "isn't usable as a project name"],
      // Unused, with a snapshot and --as, and still checked.
      [
        { ...given, project: "a//b", as: "beta", snapshot: join(dir, "any.db") },
        "isn't usable as a project name",
      ],
      [{ dir, project: "alpha", server: "http://things.invalid" }, "isn't https"],
      [{ dir, project: "alpha", server: "things.invalid" }, "isn't a server's URL"],
    ] as const) {
      assert.include(await refusal(push(options)), message);
    }
    assert.deepStrictEqual(fake.requests, []);
    assert.isFalse(existsSync(paths(dir).backups("alpha")));
  });

  it("refuses a snapshot that is a live database wherever it is, a missing one and a file that isn't a project's, before any request", async () => {
    const dir = await storeWith("alpha");
    const fake = await startHostedFake();
    // A copy of a live database is one too: its rows may be in the -wal file
    // it was copied without.
    const copy = join(dir, "copy.db");
    copyFileSync(paths(dir).database("alpha"), copy);
    const other = join(dir, "other.db");
    const database = new DatabaseSync(other);
    database.exec("CREATE TABLE unrelated (id INTEGER)");
    database.close();
    const text = join(dir, "notes.db");
    await writeFile(text, "not a database, though long enough to be read as one's header");
    for (const [snapshot, message] of [
      [paths(dir).database("alpha"), "is a live database, not a backup"],
      [copy, "is a live database, not a backup"],
      [join(dir, "missing.db"), "no snapshot at"],
      [other, "isn't a things project database"],
      [text, "isn't a things project database"],
    ] as const) {
      assert.include(
        await refusal(push({ dir, project: "alpha", server: fake.origin, snapshot })),
        message,
        snapshot,
      );
    }
    assert.deepStrictEqual(fake.requests, []);
  });

  it("sends a backup from a directory named projects, and leaves the file as it was", async () => {
    const dir = await storeWith("alpha");
    const store = paths(dir);
    const backup = await Effect.runPromise(
      Backup.create(store.database("alpha"), store.backups("alpha"), "manual", Date.now()),
    );
    const folder = join(await emptyStore(), "projects");
    const elsewhere = join(folder, "things-backup.db");
    copyFileSync(backup.path, elsewhere);
    const before = readFileSync(elsewhere);
    const fake = await startHostedFake();
    const pushed = await push({ dir, project: "beta", server: fake.origin, snapshot: elsewhere });
    assert.deepInclude(pushed, { project: "beta", snapshot: elsewhere });
    assert.deepStrictEqual(await projectRows(fake.store, "beta"), await projectRows(dir, "alpha"));
    // Read, not written: the same bytes, and no journal or WAL beside it.
    assert.isTrue(readFileSync(elsewhere).equals(before));
    assert.deepStrictEqual(readdirSync(folder), ["things-backup.db"]);
  });

  it("gives up on a server that doesn't answer, and says where the rows it saved are", async () => {
    const dir = await storeWith("alpha", "ours");
    const fake = await hostedWith("alpha");
    fake.stallImports = true;
    const refused = await refusal(
      push({ dir, project: "alpha", server: fake.origin, replace: true, requestTimeout: 200 }),
    );
    assert.include(refused, `POST ${fake.origin}/_/import: no answer within 0.2 seconds`);
    const [saved] = savedFor(dir, "alpha");
    assert.include(refused, join(paths(dir).hostedBackups("alpha"), saved!));
    assert.strictEqual(
      titleOf(await fileRows(join(paths(dir).hostedBackups("alpha"), saved!))),
      "theirs",
    );
  });

  it("says a project that turned up during a --replace has, rather than to pass --replace", async () => {
    const dir = await storeWith("alpha", "ours");
    const fake = await startHostedFake();
    // Not there for the export, there with things for the import.
    fake.beforeImport = (project) => seedProject(fake.store, project, "theirs");
    const refused = await refusal(
      push({ dir, project: "alpha", server: fake.origin, replace: true }),
    );
    assert.include(refused, "appeared after this push began");
    assert.notInclude(refused, "pass --replace");
    assert.strictEqual(titleOf(await projectRows(fake.store, "alpha")), "theirs");
  });

  it("doesn't call a replace the server answered 200 a failure: it says the outcome isn't known, and where the saved rows are", async () => {
    const dir = await storeWith("alpha", "ours");
    const fake = await hostedWith("alpha");
    fake.onImport = () => ({ ok: true });
    const refused = await refusal(
      push({ dir, project: "alpha", server: fake.origin, replace: true }),
    );
    assert.include(refused, "HTTP 200");
    assert.include(refused, "isn't known");
    const [saved] = savedFor(dir, "alpha");
    assert.include(refused, join(paths(dir).hostedBackups("alpha"), saved!));
    assert.strictEqual(titleOf(await projectRows(fake.store, "alpha")), "ours");
  });

  it("as a command, interrupted after saving, says where the saved rows are and exits 1", async () => {
    const dir = await storeWith("alpha", "ours");
    const fake = await hostedWith("alpha");
    fake.stallImports = true;
    const pushing = spawnCli(["push", "alpha", fake.origin, "--replace", "--dir", dir]);
    while (!fake.requests.includes("POST /_/import")) {
      if (pushing.child.exitCode !== null) assert.fail(pushing.stderr());
      await delay(25);
    }
    pushing.child.kill("SIGINT");
    assert.strictEqual(await pushing.exited, 1);
    const [saved] = savedFor(dir, "alpha");
    assert.include(pushing.stderr(), "things: interrupted.");
    assert.include(pushing.stderr(), join(paths(dir).hostedBackups("alpha"), saved!));
    assert.strictEqual(pushing.stdout(), "");
  });
});

describe("a file saved for a replace", () => {
  const savedFile = async () => {
    const path = join(await emptyStore(), "saved.db");
    await writeFile(path, "rows");
    return path;
  };

  it("is removed when the replace left the rows unchanged, and the failure passed on", async () => {
    const saved = await savedFile();
    const failed = await Effect.runPromise(
      Effect.flip(
        settlingSave(
          saved,
          "local",
          Effect.fail({ left: "unchanged", error: "refused" } as const),
          () => "unknown",
        ),
      ),
    );
    assert.strictEqual(failed, "refused");
    assert.isFalse(existsSync(saved));
  });

  it("is kept, and named in the failure, when how the replace left the rows isn't known", async () => {
    const saved = await savedFile();
    const failed = await Effect.runPromise(
      Effect.flip(
        settlingSave(
          saved,
          "local",
          Effect.fail({ left: "unknown", error: new Error("the disk filled") } as const),
          () => "unchanged",
        ),
      ),
    );
    assert.deepInclude(failed, { _tag: "TransferError" });
    assert.include(
      (failed as Error).message,
      "the disk filled. Whether or not the replace happened",
    );
    assert.include((failed as Error).message, saved);
    assert.isTrue(existsSync(saved));
  });

  it("is removed when the replace is interrupted before it began", async () => {
    const saved = await savedFile();
    const fiber = Effect.runFork(settlingSave(saved, "local", Effect.never, () => "unchanged"));
    await Effect.runPromise(Fiber.interrupt(fiber));
    assert.isFalse(existsSync(saved));
  });
});

describe("things pull", () => {
  it("as a command, prints what it copied, and prints a refusal on stderr and exits 1", async () => {
    const dir = await emptyStore();
    const fake = await hostedWith("alpha");
    const result = await run(["pull", "alpha", fake.origin, "--dir", dir]);
    assert.strictEqual(result.code, 0, result.stderr);
    const hosted = await projectRows(fake.store, "alpha");
    assert.deepStrictEqual(line(result.stdout), {
      project: "alpha",
      server: fake.origin,
      from: "alpha",
      database: paths(dir).database("alpha"),
      created: true,
      rows: counts(hosted),
    });
    assert.deepStrictEqual(await projectRows(dir, "alpha"), hosted);
    assert.deepStrictEqual(await registered(dir), ["alpha"]);

    const again = await run(["pull", "alpha", fake.origin, "--dir", dir]);
    assert.strictEqual(again.code, 1);
    assert.match(again.stderr, /^things: project alpha in .* already has things: pass --replace/);
    assert.strictEqual(again.stdout, "");
  });

  it("names the local project by the hosted one's own name, or as --as says, and loads into one that has no things", async () => {
    const dir = await emptyStore();
    await onProject(dir, "empty", Effect.void);
    const fake = await hostedWith("alpha");
    fake.aliases["first"] = "alpha";
    const given = { dir, project: "first", server: fake.origin };

    assert.deepInclude(await pull(given), { project: "alpha", from: "alpha", created: true });
    // The new project's database is whole where it is, with no file beside
    // it, and backs up and pushes before anything else has opened it.
    assert.deepStrictEqual(readdirSync(paths(dir).projects), ["alpha.db", "empty.db"]);
    await push({ dir, project: "alpha", server: fake.origin, as: "back" });
    assert.deepStrictEqual(
      await projectRows(fake.store, "back"),
      await projectRows(fake.store, "alpha"),
    );
    for (const [name, created] of [
      ["team/beta", true],
      ["empty", false],
    ] as const) {
      const pulled = await pull({ ...given, as: name });
      assert.deepInclude(pulled, { project: name, from: "alpha", created });
      assert.notProperty(pulled, "saved");
      assert.deepStrictEqual(await projectRows(dir, name), await projectRows(fake.store, "alpha"));
    }
    assert.isFalse(existsSync(paths(dir).database("first")));
    assert.deepStrictEqual(await registered(dir), ["alpha", "empty", "team/beta"]);
  });

  it("refuses a local project that has things, changing and backing up nothing", async () => {
    const dir = await storeWith("alpha", "ours");
    const fake = await hostedWith("alpha");
    assert.include(
      await refusal(pull({ dir, project: "alpha", server: fake.origin })),
      `project alpha in ${dir} already has things: pass --replace to replace them`,
    );
    assert.strictEqual(titleOf(await projectRows(dir, "alpha")), "ours");
    assert.isFalse(existsSync(paths(dir).backups("alpha")));
  });

  // A database the directory hasn't registered, named in another case: the
  // pull is the project's, and refusing it must leave the database there.
  it("refuses a project whose database is named in another case, and leaves it", async () => {
    const dir = await emptyStore();
    await seedProject(dir, "Foo", "ours");
    const fake = await hostedWith("alpha");
    assert.include(
      await refusal(pull({ dir, project: "alpha", server: fake.origin, as: "foo" })),
      `project Foo in ${dir} already has things`,
    );
    assert.strictEqual(titleOf(await projectRows(dir, "Foo")), "ours");
    assert.deepStrictEqual(await registered(dir), ["Foo"]);
  });

  it("beside a running serve, creates a project the server then serves, and with --replace backs one up and replaces its rows", async () => {
    const dir = await storeWith("alpha", "ours");
    const fake = await hostedWith("alpha");
    const port = await freePort();
    const server = spawnCli(["serve", "--dir", dir], { env: { THINGS_WEB_PORT: String(port) } });
    await waitForServer(server, dir);
    const served = async (project = "alpha") => {
      const response = await fetch(`http://127.0.0.1:${port}/${project}/-/api/things/1`);
      return ((await response.json()) as { title: string }).title;
    };
    assert.strictEqual(await served(), "ours");

    const made = await pull({ dir, project: "alpha", server: fake.origin, as: "fresh" });
    assert.deepInclude(made, { project: "fresh", created: true });
    assert.strictEqual(await served("fresh"), "theirs");

    const before = await projectRows(dir, "alpha");

    const pulled = await pull({ dir, project: "alpha", server: fake.origin, replace: true });
    assert.deepInclude(pulled, { project: "alpha", created: false });
    assert.deepStrictEqual(await projectRows(dir, "alpha"), await projectRows(fake.store, "alpha"));
    assert.strictEqual(await served(), "theirs");
    // The backup holds the rows the pull replaced, and is listed as the project's.
    assert.deepStrictEqual(await fileRows(pulled.saved!), before);
    assert.deepInclude(
      (await backups(dir, "alpha")).find((file) => file.path === pulled.saved),
      { reason: "prepull" },
    );
  });

  it("refuses to replace a project that changed after it was backed up", async () => {
    const dir = await storeWith("alpha", "ours");
    const theirs = await projectRows(await storeWith("alpha", "theirs"), "alpha");
    const saved = await Effect.runPromise(saveProject(dir, "alpha", Date.now()));
    assert.strictEqual(saved.backup.reason, "prepull");
    await onProject(dir, "alpha", retitle("written since the backup"));
    const refused = await Effect.runPromise(
      Effect.flip(loadProject(dir, "alpha", theirs, saved.state)),
    );
    assert.deepInclude(refused, { _tag: "SnapshotRefused", reason: "changed" });
    assert.strictEqual(titleOf(await projectRows(dir, "alpha")), "written since the backup");

    // Backed up again, the rows are the ones to replace.
    const again = await Effect.runPromise(saveProject(dir, "alpha", Date.now()));
    assert.notStrictEqual(again.state, saved.state);
    await Effect.runPromise(loadProject(dir, "alpha", theirs, again.state));
    assert.strictEqual(snapshotState(await projectRows(dir, "alpha")), snapshotState(theirs));
  });

  it("refuses a project the server doesn't have, creating nothing", async () => {
    const dir = await emptyStore();
    const fake = await startHostedFake();
    assert.include(
      await refusal(pull({ dir, project: "nope", server: fake.origin })),
      `no project nope on ${fake.origin}`,
    );
    assert.deepStrictEqual(readdirSync(paths(dir).projects), []);
  });

  it("says which end is behind when the server has run other migrations, leaving no project", async () => {
    const dir = await emptyStore();
    const fake = await hostedWith("alpha");
    const given = { dir, project: "alpha", server: fake.origin };

    exportingAt(fake, (keys) => [...keys, [9999, "later"]]);
    const local = await refusal(pull(given));
    assert.include(local, `this things is behind the hosted server at ${fake.origin}`);
    assert.include(local, "9999_later. Update this things, then pull again");

    exportingAt(fake, (keys) => keys.slice(0, -1));
    const hosted = await refusal(pull(given));
    assert.include(hosted, `the hosted server at ${fake.origin} is behind this things`);
    assert.include(hosted, "Deploy the hosted server");

    // The project each pull created is gone again, and unregistered.
    assert.deepStrictEqual(readdirSync(paths(dir).projects), []);
    assert.deepStrictEqual(await registered(dir), []);
  });

  it("with --replace, a refused pull removes the backup it took", async () => {
    const dir = await storeWith("alpha", "ours");
    const fake = await hostedWith("alpha");
    exportingAt(fake, (keys) => [...keys, [9999, "later"]]);
    assert.include(
      await refusal(pull({ dir, project: "alpha", server: fake.origin, replace: true })),
      "this things is behind",
    );
    assert.deepStrictEqual(await backups(dir, "alpha"), []);
    assert.strictEqual(titleOf(await projectRows(dir, "alpha")), "ours");
  });
});
