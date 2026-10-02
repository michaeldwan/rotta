import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createClient, thingFields, type MCPClient } from "./client.js";
import { startServer, type TestServer } from "./launcher.js";
import {
  closeThing,
  createThing,
  goal,
  parent,
  refuse,
  type Comment,
  type ID,
  type Items,
  type Thing,
  type Tree,
} from "./lifecycle-fixtures.js";

let server: TestServer;
let client: MCPClient;
let note: Thing;
let other: Thing;
let ready: Thing;
let blocked: Thing;
let task: Thing;
let done: Thing;
let canceled: Thing;
let comment: Comment;
let grandchild: Thing;
beforeAll(async () => {
  server = await startServer();
  client = createClient(server.url, server.project);
  expect(await client.tool("list")).toEqual({ items: [] });
  note = await createThing(client, "MCP read Extension support", {
    body: "bodytoken information",
    subtype: "question",
    tags: ["API", "needs review"],
    properties: { area: "alpha", rank: 1, enabled: true },
  });
  other = await createThing(client, "MCP read Beta rollout", {
    subtype: "bug",
    tags: ["api"],
    properties: { area: "beta", rank: "1", enabled: false },
  });
  ready = await createThing(client, "MCP read Approved plan", {
    goals: [{ outcome: "outcometoken shipped", verification: "verificationtoken checked" }],
    subtype: "milestone",
    tags: ["api", "needs-review"],
    properties: { area: "alpha", rank: 2, enabled: true },
  });
  await client.tool("approve_goals", { id: ready.id });
  blocked = await createThing(client, "MCP read Unapproved plan", { goals: [goal] });
  task = await createThing(client, "MCP read Child step", {
    subtype: "chore",
    type: "task",
    parent: blocked.id,
  });
  done = await createThing(client, "MCP read Finished note");
  done = await closeThing(client, done.id, "done", "imported");
  canceled = await createThing(client, "MCP read Canceled note");
  canceled = await closeThing(client, canceled.id, "canceled", "dismissed");
  await client.tool("link", { source: note.id, target: other.id, type: "relates_to" });
  comment = await client.tool<Comment>("add_comment", {
    id: note.id,
    title: "commenttitletoken",
    body: "commentbodytoken discussion",
  });
  grandchild = await createThing(client, "MCP read Grandchild");
  await parent(client, grandchild.id, task.id);
});
afterAll(async () => {
  await server?.stop();
});

async function listed(filter: Record<string, unknown> = {}) {
  return (await client.tool<Items<Thing>>("list", { filter })).items;
}
function sameIDs(rows: { id: ID }[], expected: ID[]) {
  expect(rows).toHaveLength(expected.length);
  expect(new Set(rows.map((row) => row.id))).toEqual(new Set(expected));
}

describe("MCP show and list", () => {
  test("show accepts one or several ids, preserving requested order", async () => {
    const one = await client.tool<Items<Thing>>("show", { ids: [note.id] });
    expect(one.items).toHaveLength(1);
    expect(one.items[0]).toMatchObject({
      id: note.id,
      body: note.body,
      type: "note",
      created_by: note.created_by,
    });
    const many = await client.tool<Items<Thing>>("show", { ids: [other.id, note.id, ready.id] });
    expect(many.items.map((row) => row.id)).toEqual([other.id, note.id, ready.id]);
    await refuse(client, "show", { ids: [] });
    await refuse(client, "show", {});
  });

  test("show comments projection retains body and provenance without leaking comments into edges", async () => {
    const shown = await client.tool<Items<Thing>>("show", { ids: [note.id], fields: ["comments"] });
    expect(Object.keys(shown.items[0])).toEqual(["comments"]);
    expect(shown.items[0].comments).toEqual([
      expect.objectContaining({
        id: comment.id,
        body: comment.body,
        created_by: comment.created_by,
        created_at: comment.created_at,
      }),
    ]);
    const edges = await client.tool<Items<Thing>>("show", { ids: [note.id], fields: ["edges"] });
    expect(edges.items[0].edges?.outgoing?.relates_to).toEqual([
      expect.objectContaining({ id: other.id }),
    ]);
    await refuse(client, "show", { ids: [note.id], fields: ["id", "comments.body"] });
  });

  test("show over a real and a missing id returns the one that worked and an error naming the other", async () => {
    const missing = 999_999;
    const result = await client.tool<{
      items: Thing[];
      errors: Array<{ id: ID; code: string; message: string }>;
    }>("show", { ids: [note.id, missing] });
    expect(result.items.map((row) => row.id)).toEqual([note.id]);
    expect(result.errors).toEqual([
      expect.objectContaining({ id: missing, code: "not_found", message: expect.any(String) }),
    ]);
  });

  test("a field show doesn't return is refused with the names it does", async () => {
    const refusal = await refuse(client, "show", { ids: [note.id], fields: ["id", "parents"] });
    expect(refusal.problems).toEqual([
      expect.objectContaining({
        path: "fields[1]",
        allowed: expect.arrayContaining(["id", "title", "edges", "parent_ids", "ancestor_ids"]),
      }),
    ]);
  });

  test("an unknown key names the closest known one", async () => {
    const refusal = await refuse(client, "show", { id: [note.id] });
    expect(refusal.problems).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: "id", closest: "ids" })]),
    );
  });

  test("a thing id is an integer: a numeric string, #N or an old id prefix is refused at its path", async () => {
    for (const id of [String(note.id), `#${note.id}`, "pj3633mw"]) {
      const refusal = await refuse(client, "show", { ids: [note.id, id] });
      expect(refusal.problems).toEqual([expect.objectContaining({ path: "ids[1]" })]);
    }
  });

  test("show and list return the fields named", async () => {
    expect(await client.tool("show", { ids: [note.id], fields: ["id", "title"] })).toEqual({
      items: [{ id: note.id, title: note.title }],
    });
    const minimal = await client.tool<Items<Thing>>("list", { fields: ["id", "status", "title"] });
    for (const row of minimal.items)
      expect(Object.keys(row).sort()).toEqual(["id", "status", "title"]);
    const full = await client.tool<Items<Thing>>("list", {
      filter: { properties: { area: ["beta"] } },
      fields: thingFields,
    });
    expect(full.items).toEqual([
      expect.objectContaining({
        id: other.id,
        body: "",
        properties: expect.objectContaining({ area: "beta", rank: "1", enabled: false }),
        created_at: other.created_at,
      }),
    ]);
    for (const row of full.items) expect(row).not.toHaveProperty("comments");
    for (const fields of ["all", "slim", "id,title", ["bogus"], [], ["id", "properties.rank"]]) {
      await refuse(client, "show", { ids: [note.id], fields });
      await refuse(client, "list", { fields });
    }
  });

  test("list defaults to open; status values and arrays select authored disposition", async () => {
    const open = [note.id, other.id, ready.id, blocked.id, task.id, grandchild.id];
    sameIDs(await listed(), open);
    sameIDs(await listed({ status: ["open"] }), open);
    sameIDs(await listed({ status: ["done"] }), [done.id]);
    sameIDs(await listed({ status: ["done", "canceled"] }), [done.id, canceled.id]);
    sameIDs(await listed({ status: ["open", "done", "canceled"] }), [
      ...open,
      done.id,
      canceled.id,
    ]);
    for (const row of await listed()) {
      expect(row).toHaveProperty("frontier");
      for (const field of ["body", "properties", "comments", "edges", "created_at"])
        expect(row).not.toHaveProperty(field);
    }
  });

  test("type and subtype take an any-of array and compose", async () => {
    sameIDs(await listed({ type: ["task"] }), [task.id]);
    sameIDs(await listed({ type: ["plan", "task"] }), [ready.id, blocked.id, task.id]);
    sameIDs(await listed({ subtype: ["question"] }), [note.id]);
    sameIDs(await listed({ subtype: ["question", "bug"] }), [note.id, other.id]);
    sameIDs(await listed({ type: ["plan"], subtype: ["milestone"] }), [ready.id]);
  });

  test("frontier filters derived state without widening the default status filter", async () => {
    sameIDs(await listed({ frontier: ["ready"] }), [ready.id]);
    sameIDs(await listed({ frontier: ["blocked"] }), [blocked.id, task.id]);
    sameIDs(await listed({ frontier: ["open", "ready"] }), [
      note.id,
      other.id,
      ready.id,
      grandchild.id,
    ]);
    sameIDs(await listed({ frontier: ["done"] }), []);
    sameIDs(await listed({ status: ["done"], frontier: ["done"] }), [done.id]);
  });

  test("unparented:true excludes child_of children; false does not constrain", async () => {
    sameIDs(await listed({ unparented: true }), [note.id, other.id, ready.id, blocked.id]);
    sameIDs(await listed({ unparented: true, type: ["note"] }), [note.id, other.id]);
    sameIDs(await listed({ unparented: false }), [
      note.id,
      other.id,
      ready.id,
      blocked.id,
      task.id,
      grandchild.id,
    ]);
  });

  test("stale:true excludes fresh things; stale:false filters nothing", async () => {
    // Aged rows can't be authored through MCP; packages/core/test/stale.test.ts covers the cutoff.
    sameIDs(await listed({ stale: true }), []);
    sameIDs(await listed({ stale: false }), [
      note.id,
      other.id,
      ready.id,
      blocked.id,
      task.id,
      grandchild.id,
    ]);
  });

  test("search matches case-insensitive substrings in titles, bodies, goals and comments, every term required", async () => {
    for (const term of ["eXtEnSiOn", "bodytoken", "commentbodytoken", "commenttitletoken"]) {
      sameIDs(await listed({ search: term }), [note.id]);
    }
    for (const term of ["outcometoken", "verificationtoken"])
      sameIDs(await listed({ search: term }), [ready.id]);
    sameIDs(await listed({ search: "extension beta" }), []);
    sameIDs(await listed({ search: "extension commentbodytoken" }), [note.id]);
    sameIDs(await listed({ search: "outcometoken VERIFICATIONTOKEN" }), [ready.id]);
    sameIDs(await listed({ search: "not-present-anywhere" }), []);
    sameIDs(await listed({ search: "beta", properties: { area: ["beta"] } }), [other.id]);
  });

  test("tags require all normalized labels", async () => {
    sameIDs(await listed({ tags: ["API"] }), [note.id, other.id, ready.id]);
    sameIDs(await listed({ tags: ["api", "Needs Review"] }), [note.id, ready.id]);
    sameIDs(await listed({ tags: ["absent"] }), []);
    sameIDs(await listed({ tags: ["api"], subtype: ["bug"] }), [other.id]);
  });

  test("properties take any-of values, preserve JSON types, and AND different keys", async () => {
    sameIDs(await listed({ properties: { area: ["beta"] } }), [other.id]);
    sameIDs(await listed({ properties: { area: ["alpha", "beta"] } }), [
      note.id,
      other.id,
      ready.id,
    ]);
    sameIDs(await listed({ properties: { rank: [1] } }), [note.id]);
    sameIDs(await listed({ properties: { rank: ["1"] } }), [other.id]);
    sameIDs(await listed({ properties: { enabled: [true], area: ["alpha"] } }), [
      note.id,
      ready.id,
    ]);
    sameIDs(await listed({ properties: { area: ["absent"] } }), []);
  });

  test.each([
    { status: "open" },
    { status: ["bogus"] },
    { status: [123] },
    { status: [] },
    { type: ["epic"] },
    { type: "plan" },
    { subtype: "bug" },
    { frontier: ["bogus"] },
    { frontier: "ready" },
    { properties: { area: "beta" } },
    { tags: [] },
    { tags: "not-an-array" },
    { properties: { area: [] } },
    { search: ["extension"] },
    { nonesuch: [1] },
  ])("list refuses invalid filter %j", async (filter) => {
    await refuse(client, "list", { filter });
  });
});

describe("MCP tree", () => {
  test("one and several roots produce recursive trees in requested root order", async () => {
    const result = await client.tool<Items<Tree>>("tree", { ids: [blocked.id, other.id] });
    expect(result.items.map((row) => row.id)).toEqual([blocked.id, other.id]);
    expect(result.items[0].children.map((row) => row.id)).toEqual([task.id]);
    expect(result.items[0].children[0]).toMatchObject({ type: "task", frontier: "blocked" });
    expect(result.items[0].children[0].children).toEqual([
      expect.objectContaining({ id: grandchild.id, frontier: "open", children: [] }),
    ]);
    expect(result.items[1].children).toEqual([]);
    const one = await client.tool<Items<Tree>>("tree", { ids: [blocked.id] });
    expect(one.items).toEqual([result.items[0]]);
  });

  test("an omitted depth is unlimited; depth and per-node projections compose", async () => {
    const unlimited = await client.tool<Items<Tree>>("tree", {
      ids: [blocked.id],
      fields: ["id", "title"],
    });
    expect(unlimited.items[0].children[0].children[0].id).toBe(grandchild.id);
    const capped = await client.tool<Items<Tree>>("tree", {
      ids: [blocked.id],
      depth: 1,
      fields: ["id", "title"],
    });
    expect(capped.items[0]).toEqual({
      id: blocked.id,
      title: blocked.title,
      children: [{ id: task.id, title: task.title, children: [] }],
    });
    const two = await client.tool<Items<Tree>>("tree", {
      ids: [blocked.id],
      depth: 2,
      fields: thingFields,
    });
    expect(two.items[0].children[0].children[0]).toMatchObject({
      id: grandchild.id,
      body: grandchild.body,
      children: [],
    });
    await refuse(client, "tree", { ids: [blocked.id], fields: ["id", "children"] });
    await refuse(client, "tree", { ids: [blocked.id], depth: -1 });
    await refuse(client, "tree", { ids: [blocked.id], depth: 0 });
    await refuse(client, "tree", { ids: [] });
  });

  test("show and tree return the ids that worked and list a deleted root in errors", async () => {
    const deleted = await createThing(client, "MCP read deleted lookup");
    await client.tool("delete", { id: deleted.id });
    for (const tool of ["show", "tree"]) {
      const result = await client.tool<{
        items: Array<{ id: ID }>;
        errors: Array<{ id: ID; code: string }>;
      }>(tool, { ids: [note.id, deleted.id, other.id], fields: ["id", "title"] });
      expect(result.items.map((item) => item.id)).toEqual([note.id, other.id]);
      expect(result.errors).toEqual([
        expect.objectContaining({ id: deleted.id, code: "not_found" }),
      ]);
    }
  });

  test("unlinking a child removes it from the rendered tree", async () => {
    const root = await createThing(client, "MCP tree unlink root");
    const leaf = await createThing(client, "MCP tree unlink leaf");
    await parent(client, leaf.id, root.id);
    const before = await client.tool<Items<Tree>>("tree", { ids: [root.id] });
    expect(before.items[0].children.map((row) => row.id)).toEqual([leaf.id]);
    await client.tool("unlink", { source: leaf.id, target: root.id, type: "child_of" });
    const after = await client.tool<Items<Tree>>("tree", { ids: [root.id] });
    expect(after.items[0].children).toEqual([]);
    await client.tool("delete", { id: root.id });
    await client.tool("delete", { id: leaf.id });
  });
});
