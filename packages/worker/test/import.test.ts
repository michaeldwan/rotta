// Copying a whole project in and out of the hosted server. POST /_/import
// loads a new project from a snapshot: it creates the project as a first
// write does, the rows land as they were, BLOBs included, and it is refused
// unless the project has no things and the snapshot is at this build's
// migrations. GET /_/export answers a project's rows and their state, and an
// import that names that state replaces the project's rows while they are
// still in it.
import { Directory, makeMigrate, migrations, type Snapshot } from "@things/core";
import { migrationKeys } from "@things/core/testing";
import { SqliteClient } from "@effect/sql-sqlite-do";
import { abortAllDurableObjects, runInDurableObject, SELF } from "cloudflare:test";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import {
  changesOf,
  digest,
  listed,
  onDirectory,
  origin,
  request,
  snapshot,
  storedTables,
  tool,
  toolResult,
} from "./helpers.ts";
import { signIn } from "./signIn.ts";

const imp = { browser: "imp@example.com" };

const importInto = (project: string, body: Snapshot, replace?: unknown) =>
  request("POST", "/_/import", imp, {
    project,
    snapshot: body,
    ...(replace === undefined ? {} : { replace }),
  });

const exportOf = (project: string) =>
  request("GET", `/_/export?project=${encodeURIComponent(project)}`, imp);

/** A project's exported state and snapshot. */
const exported = async (project: string) => {
  const response = await exportOf(project);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as { project: string; state: string; snapshot: Snapshot };
};

const create = async (project: string, title: string) =>
  toolResult<{ id: number }>(await tool(imp, project, "create", { title }));

/** The titles of those of `ids` the project has. */
const titles = async (project: string, ids: ReadonlyArray<number>) =>
  (
    await toolResult<{ items: Array<{ title: string }> }>(
      await tool(imp, project, "show", { ids, fields: ["title"] }),
    )
  ).items.map((item) => item.title);

/**
 * Drops the summaries pass a write scheduled, once it has: a pass that saved
 * a summary between an export and a replace would move the project's state.
 */
const withoutSummaries = (project: string) =>
  runInDurableObject(env.Project.getByName(project), async (_instance, state) => {
    const deadline = Date.now() + 2_000;
    while ((await state.storage.getAlarm()) === null) {
      if (Date.now() > deadline) throw new Error(`no summaries alarm in ${project}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await state.storage.deleteAlarm();
  });

describe("importing a snapshot", () => {
  it("creates the project and loads the rows as they were, BLOBs and counters included", async () => {
    const response = await importInto("moved", snapshot());
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toEqual({
      project: "moved",
      imported: { counters: 1, actors: 1, things: 1, summaries: 1 },
    });
    expect(await listed(imp)).toContainEqual({ project: "moved", aliases: [] });
    const shown = await toolResult<{ items: Array<{ title: string; summary: string | null }> }>(
      await tool(imp, "moved", "show", { ids: [7], fields: ["title", "summary"] }),
    );
    // The summary reads as current only if its digest matches the thing's byte for byte.
    expect(shown.items[0]).toEqual({
      title: "Imported plan",
      summary: "The imported plan in brief",
    });
    const next = await toolResult<{ id: number }>(
      await tool(imp, "moved", "create", { title: "after the import" }),
    );
    expect(next.id).toBe(8);
  });

  it("sends an open dashboard the new data version", async () => {
    // Straight to the object: the Worker sends a page's socket on only once
    // the project exists.
    const changes = changesOf(
      await env.Project.getByName("watched").fetch(
        new Request(`${origin}/watched/-/api/changes`, { headers: { upgrade: "websocket" } }),
      ),
    );
    const before = await changes.next();
    const response = await importInto("watched", snapshot());
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await changes.next()).toBeGreaterThan(before);
    changes.socket.close(1000);
  });

  it("refuses a project that already has things", async () => {
    await toolResult(await tool(imp, "full", "create", { title: "already here" }));
    const response = await importInto("full", snapshot());
    expect(response.status).toBe(409);
    expect(await response.text()).toContain("already has things");
  });

  it("refuses a snapshot at other migrations, or with tables it doesn't know", async () => {
    const older = await importInto("empty", snapshot({ migrations: [[1, "init"]] }));
    expect(older.status).toBe(409);
    expect(await older.text()).toContain("migrations");
    const unknown = await importInto(
      "empty",
      snapshot({ tables: { ...snapshot().tables, extra: { columns: ["x"], rows: [[1]] } } }),
    );
    expect(unknown.status).toBe(409);
    expect(await unknown.text()).toContain("unknown tables");
    // Neither refusal left anything behind.
    expect((await importInto("empty", snapshot())).status).toBe(200);
  });

  it("refuses a snapshot whose rows don't load, leaving no project behind", async () => {
    const response = await importInto(
      "broken",
      snapshot({
        tables: {
          ...snapshot().tables,
          things: { columns: ["id", "no_such_column"], rows: [[1, "x"]] },
        },
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "validation" });
    expect((await listed(imp)).map((entry) => entry.project)).not.toContain("broken");
    expect(await storedTables("broken")).toEqual([]);
    expect((await importInto("broken", snapshot())).status).toBe(200);
  });

  it("refuses a snapshot that isn't shaped as one, leaving no project behind", async () => {
    for (const body of [
      { migrations: [1], tables: {} },
      { migrations: migrationKeys, tables: { things: { columns: ["id"] } } },
      { migrations: migrationKeys, sequences: [["comments"]], tables: {} },
    ]) {
      const response = await importInto("misshapen", body as unknown as Snapshot);
      expect(response.status, await response.clone().text()).toBe(400);
      expect(await response.json()).toMatchObject({ code: "validation" });
      expect((await listed(imp)).map((entry) => entry.project)).not.toContain("misshapen");
      expect(await storedTables("misshapen")).toEqual([]);
    }
  });

  it("refuses rows that leave no usable id counter", async () => {
    const counters = (rows: Snapshot["tables"][string]["rows"]) =>
      importInto(
        "uncounted",
        snapshot({
          tables: { ...snapshot().tables, counters: { columns: ["name", "value"], rows } },
        }),
      );
    for (const rows of [[], [["things", 6]]]) {
      const response = await counters(rows);
      expect(response.status).toBe(400);
      expect(await response.text()).toContain("id counter");
    }
    expect((await listed(imp)).map((entry) => entry.project)).not.toContain("uncounted");
    expect((await counters([["things", 7]])).status).toBe(200);
  });

  it("leaves no project behind when the load dies", async () => {
    const died = await runInDurableObject(
      env.Project.getByName("dying"),
      async (instance, state) => {
        // The object's storage refusing to start a transaction, as nothing
        // the snapshot holds can make it.
        state.storage.transaction = () => {
          throw new Error("no transactions today");
        };
        return instance.importSnapshot(snapshot()).then(
          () => "loaded",
          (error: unknown) => String(error),
        );
      },
    );
    expect(died).toContain("no transactions today");
    expect((await listed(imp)).map((entry) => entry.project)).not.toContain("dying");
  });

  it("is refused when a project in another case registered since the Worker resolved the name", async () => {
    await onDirectory(Directory.registerProject("Cased"));
    // Straight to the object, as a request that resolved "cased" before
    // "Cased" registered would arrive.
    const imported = await env.Project.getByName("cased").importSnapshot(snapshot());
    expect(imported).toMatchObject({ refused: { status: 409, code: "conflict" } });
    expect(await storedTables("cased")).toEqual([]);
    expect((await listed(imp)).map((entry) => entry.project)).toContain("Cased");
  });

  it("imports into the project an alias names", async () => {
    await onDirectory(
      Effect.andThen(Directory.registerProject("aliased"), Directory.addAlias("aliased", "al")),
    );
    const response = await importInto("AL", snapshot());
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({ project: "aliased" });
  });
});

describe("exporting a snapshot", () => {
  it("answers the project's rows as an import takes them, with their state", async () => {
    await create("source", "first");
    const second = await create("source", "second");
    await toolResult(
      await tool(imp, "source", "add_comment", { id: second.id, body: "a comment" }),
    );
    // A comment whose row is gone: its id was handed out all the same.
    await runInDurableObject(env.Project.getByName("source"), (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO comments (thing_id, created_at, updated_at) VALUES (?, 0, 0)",
        second.id,
      );
      state.storage.sql.exec("DELETE FROM comments WHERE id = 2");
    });
    await withoutSummaries("source");
    const { project, state, snapshot: rows } = await exported("source");
    expect(project).toBe("source");
    expect(state).toMatch(/^[0-9a-f]{64}$/);
    expect(rows.migrations).toEqual(migrationKeys);
    const things = rows.tables["things"]!;
    const column = (name: string) => things.columns.indexOf(name);
    expect(things.rows.map((row) => row[column("title")])).toEqual(["first", "second"]);
    // A BLOB travels as base64: a digest is 16 bytes.
    expect(things.rows[0]![column("content_digest")]).toEqual({
      $base64: expect.stringMatching(/^[A-Za-z0-9+/]{22}==$/),
    });
    expect(rows.tables["comments"]!.rows).toHaveLength(1);
    // Read again unchanged, it is the same state.
    expect((await exported("source")).state).toBe(state);

    const copied = await importInto("copy", rows);
    expect(copied.status, await copied.clone().text()).toBe(200);
    const copy = await exported("copy");
    expect(copy.snapshot).toEqual(rows);
    expect(copy.state).toBe(state);
    // The copy hands out the comment id the source would, not a deleted comment's.
    expect(rows.sequences).toContainEqual(["comments", 2]);
    for (const project of ["source", "copy"]) {
      const comment = await toolResult<{ id: number }>(
        await tool(imp, project, "add_comment", { id: second.id, body: "the next" }),
      );
      expect(comment.id).toBe(3);
    }
    // A write moves the state.
    expect((await exported("source")).state).not.toBe(state);
  });

  it("names the project an alias or another case reaches", async () => {
    await create("Named", "here");
    await onDirectory(Directory.addAlias("Named", "nm"));
    expect((await exported("NM")).project).toBe("Named");
    expect((await exported("named")).project).toBe("Named");
  });

  it("takes a bearer token, as import does, and not a browser's session", async () => {
    await create("guarded", "here");
    const url = `${origin}/_/export?project=guarded`;
    const challenged = await SELF.fetch(url);
    expect(challenged.status).toBe(401);
    expect(challenged.headers.get("www-authenticate")).toContain('scope="things"');
    const { browser } = await signIn("imp@example.com");
    expect((await browser.fetch("/_/export?project=guarded")).status).toBe(401);
  });

  it("refuses a project that doesn't exist, creating nothing", async () => {
    const missing = await exportOf("nowhere");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ code: "not_found" });
    // One the directory has, whose database a first write never made.
    await onDirectory(Directory.registerProject("registered-only"));
    const empty = await exportOf("registered-only");
    expect(empty.status).toBe(404);
    expect(await empty.json()).toMatchObject({ code: "not_found" });
    for (const project of ["nowhere", "registered-only"]) {
      expect(await storedTables(project)).toEqual([]);
    }
    expect((await listed(imp)).map((entry) => entry.project)).not.toContain("nowhere");
    expect((await exportOf("")).status).toBe(400);
    expect((await exportOf("not a name")).status).toBe(400);
  });

  it("migrates a project an older build left before reading it", async () => {
    await onDirectory(Directory.registerProject("older"));
    await runInDurableObject(env.Project.getByName("older"), (_instance, state) =>
      Effect.runPromise(
        makeMigrate({ "0001_init": migrations["0001_init"]! }).pipe(
          Effect.provide(SqliteClient.layer({ storage: state.storage })),
        ),
      ),
    );
    expect((await exported("older")).snapshot.migrations).toEqual(migrationKeys);
  });
});

describe("replacing a project's rows", () => {
  it("replaces every row with the snapshot's when the project is in the state named", async () => {
    const old = await create("replaced", "to be replaced");
    await withoutSummaries("replaced");
    const { state } = await exported("replaced");
    // The object leaving memory between the export and the replace changes
    // nothing: its storage, not its instance, says what state it is in.
    await abortAllDurableObjects();

    const response = await importInto("replaced", snapshot(), state);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toEqual({
      project: "replaced",
      imported: { counters: 1, actors: 1, things: 1, summaries: 1 },
    });
    expect(old.id).not.toBe(7);
    expect(await titles("replaced", [7, old.id])).toEqual(["Imported plan"]);
    expect((await listed(imp)).filter((entry) => entry.project === "replaced")).toHaveLength(1);
    // The id counter is the snapshot's.
    expect((await create("replaced", "after the replace")).id).toBe(8);
  });

  it("tells open pages and schedules summaries, as any commit does", async () => {
    await create("heard", "to be replaced");
    await withoutSummaries("heard");
    const changes = changesOf(
      await env.Project.getByName("heard").fetch(
        new Request(`${origin}/heard/-/api/changes`, { headers: { upgrade: "websocket" } }),
      ),
    );
    const before = await changes.next();
    const { state } = await exported("heard");
    expect((await importInto("heard", snapshot(), state)).status).toBe(200);
    expect(await changes.next()).toBeGreaterThan(before);
    changes.socket.close(1000);
    // Throws unless the replace set the summaries alarm.
    await withoutSummaries("heard");
  });

  it("refuses when the project has changed since the export, keeping the write", async () => {
    await create("moving", "before the export");
    await withoutSummaries("moving");
    const { state } = await exported("moving");
    const since = await create("moving", "since the export");
    const response = await importInto("moving", snapshot(), state);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "changed" });
    expect(await titles("moving", [since.id])).toEqual(["since the export"]);
    // The state of the rows as they are now replaces them.
    await withoutSummaries("moving");
    const again = await importInto("moving", snapshot(), (await exported("moving")).state);
    expect(again.status, await again.clone().text()).toBe(200);
  });

  it("never loses a write that races the replace", async () => {
    await create("raced", "before the export");
    await withoutSummaries("raced");
    const { state } = await exported("raced");
    // Enough rows that the replace is still running when the write arrives.
    const base = snapshot();
    const many = snapshot({
      tables: {
        ...base.tables,
        counters: { columns: ["name", "value"], rows: [["things", 5_000]] },
        things: {
          columns: base.tables["things"]!.columns,
          rows: Array.from({ length: 5_000 }, (_, index) =>
            base.tables["things"]!.rows[0]!.with(0, index + 1),
          ),
        },
        summaries: { columns: base.tables["summaries"]!.columns, rows: [] },
      },
    });
    const [response, racing] = await Promise.all([
      importInto("raced", many, state),
      new Promise((resolve) => setTimeout(resolve, 10)).then(() => create("raced", "racing")),
    ]);
    // The write landed first and the replace was refused, or it waited for
    // the replace and landed on the new rows.
    expect([200, 409]).toContain(response.status);
    expect(racing.id).toBe(response.status === 200 ? 5_001 : 2);
    expect(await titles("raced", [racing.id])).toEqual(["racing"]);
  });

  it("counts a summary saved since the export as a change", async () => {
    await toolResult(
      await tool(imp, "summarized", "create", { title: "a plan", body: "Worth a summary." }),
    );
    const { state } = await exported("summarized");
    await runInDurableObject(env.Project.getByName("summarized"), async (instance, storage) => {
      await storage.storage.deleteAlarm();
      await instance.alarm();
    });
    const response = await importInto("summarized", snapshot(), state);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "changed" });
  });

  it("still refuses a project with things when no state is named", async () => {
    await create("kept", "already here");
    const response = await importInto("kept", snapshot());
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "has_things" });
    for (const replace of [true, "", 1]) {
      const invalid = await importInto("kept", snapshot(), replace);
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ code: "validation" });
    }
    expect(await titles("kept", [1])).toEqual(["already here"]);
  });

  it("refuses a project that doesn't exist, creating nothing", async () => {
    const response = await importInto("never", snapshot(), "0".repeat(64));
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: "not_found" });
    expect(await storedTables("never")).toEqual([]);
    expect((await listed(imp)).map((entry) => entry.project)).not.toContain("never");
  });

  it("says which end is behind when the migrations differ, and changes nothing", async () => {
    await create("versioned", "kept");
    await withoutSummaries("versioned");
    const { state } = await exported("versioned");
    const refusal = async (migrations: Snapshot["migrations"]) => {
      const response = await importInto("versioned", snapshot({ migrations }), state);
      expect(response.status).toBe(409);
      return (await response.json()) as { code: string; detail: unknown };
    };
    expect(await refusal(migrationKeys.slice(0, 1))).toMatchObject({
      code: "migrations_differ",
      detail: { behind: "snapshot", migrations: migrationKeys },
    });
    expect(await refusal([...migrationKeys, [999, "later"]])).toMatchObject({
      code: "migrations_differ",
      detail: { behind: "destination", migrations: migrationKeys },
    });
    expect(await refusal([[1, "other"]])).toMatchObject({
      code: "migrations_differ",
      detail: { behind: "neither", migrations: migrationKeys },
    });
    expect((await exported("versioned")).state).toBe(state);
  });

  it("leaves the rows as they were when the snapshot's don't load", async () => {
    await create("intact", "kept");
    await withoutSummaries("intact");
    const { state } = await exported("intact");
    const response = await importInto(
      "intact",
      snapshot({
        tables: {
          ...snapshot().tables,
          summaries: {
            columns: ["thing_id", "text", "source_digest", "generated_by", "generated_at"],
            rows: [[99, "of no thing", digest, "test", 1]],
          },
        },
      }),
      state,
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "validation" });
    expect((await exported("intact")).state).toBe(state);
  });
});

describe("a project too large for one call", () => {
  // Workers RPC carries at most 32 MiB between the Worker and a project's object.
  const megabyte = "x".repeat(1024 * 1024);

  it("is refused on import, creating nothing", async () => {
    const base = snapshot();
    const response = await importInto("huge", {
      ...base,
      tables: {
        ...base.tables,
        things: {
          columns: base.tables["things"]!.columns,
          rows: Array.from({ length: 34 }, (_, index) =>
            base.tables["things"]!.rows[0]!.with(0, index + 1).with(3, megabyte),
          ),
        },
      },
    });
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ code: "too_large" });
    expect(await storedTables("huge")).toEqual([]);
  });

  // Twice the RPC limit: the Worker doesn't read a body it couldn't pass on.
  it("is refused on import by its Content-Length, before the body is read", async () => {
    const response = await request(
      "POST",
      "/_/import",
      imp,
      { project: "unread", snapshot: snapshot() },
      { "content-length": String(64 * 1024 * 1024 + 1) },
    );
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ code: "too_large" });
    expect(await storedTables("unread")).toEqual([]);
  });

  it("is refused on export", async () => {
    await create("grown", "first");
    await runInDurableObject(env.Project.getByName("grown"), (_instance, state) => {
      for (let id = 100; id < 134; id++) {
        state.storage.sql.exec(
          "INSERT INTO things (id, type, title, body, created_at, updated_at) VALUES (?, 'note', 'big', ?, 0, 0)",
          id,
          megabyte,
        );
      }
    });
    const response = await exportOf("grown");
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ code: "too_large" });
  });
});
