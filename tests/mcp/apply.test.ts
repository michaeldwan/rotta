import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createClient, type MCPClient } from "./client.js";
import { startServer, type TestServer } from "./launcher.js";

type ID = string | number;
interface Thing {
  id: ID;
  title: string;
  status: string;
  type: string;
  frontier?: string;
  edges?: { incoming?: Record<string, { id: ID }[]>; outgoing?: Record<string, { id: ID }[]> };
  body?: string;
  properties?: Record<string, unknown>;
  effects?: { record: { id: ID; title: string; status: string; type: string }; relation: string }[];
}
interface Edge {
  source_id: ID;
  target_id: ID;
  type: string;
}
type OpResult = Thing | Edge;

let server: TestServer;
let client: MCPClient;
beforeAll(async () => {
  server = await startServer();
  client = createClient(server.url, server.project);
});
afterAll(async () => {
  await server?.stop();
});

async function note(title: string): Promise<Thing> {
  return client.tool<Thing>("new", { title, type: "note" });
}
async function refuses(args: Record<string, unknown>, code: string) {
  const result = await client.callTool("apply", args);
  expect(result.isError).toBe(true);
  expect(result.errors).toEqual([expect.objectContaining({ code })]);
}
async function shown(ids: ID[], fields = "all"): Promise<Thing[]> {
  return (await client.tool<{ items: Thing[] }>("show", { ids, fields })).items;
}

// Compare the mutation fields agents use, not generated ids, timestamps or scopes.
function resultFields(thing: Thing) {
  return {
    title: thing.title,
    status: thing.status,
    type: thing.type,
    frontier: thing.frontier,
    body: thing.body,
    properties: thing.properties,
    effects: thing.effects?.map(({ record, relation }) => ({
      record: { title: record.title, status: record.status, type: record.type },
      relation,
    })),
  };
}

describe("apply", () => {
  test("all five op kinds return one ordered result each and resolve refs in later ops", async () => {
    const { items } = await client.tool<{ items: OpResult[] }>("apply", {
      fields: "all",
      ops: [
        { op: "new", ref: "$a", title: "batch a", type: "note", body: "initial" },
        { op: "new", ref: "$b", title: "batch b", type: "note" },
        { op: "update", id: "$a", title: "batch a edited", body: "edited" },
        { op: "link", source: "$a", target: "$b", type: "relates_to" },
        { op: "unlink", source: "$a", target: "$b", type: "relates_to" },
        { op: "delete", id: "$b" },
      ],
    });
    expect(items).toHaveLength(6);
    const a = items[0] as Thing;
    const b = items[1] as Thing;
    expect(a).toMatchObject({ title: "batch a", status: "open", type: "note", body: "initial" });
    expect(b).toMatchObject({ title: "batch b", status: "open", type: "note" });
    expect(items[2]).toMatchObject({ id: a.id, title: "batch a edited", body: "edited" });
    for (const edge of items.slice(3, 5)) {
      expect(edge).toMatchObject({ source_id: a.id, target_id: b.id, type: "relates_to" });
    }
    expect(items[5]).toMatchObject({ id: b.id, title: "batch b" });
    expect((await shown([a.id], "id,title,body,edges"))[0]).toMatchObject({
      id: a.id,
      title: "batch a edited",
      body: "edited",
    });
    const survivor = (
      await client.tool<{ items: { edges?: unknown }[] }>("show", { ids: [a.id], fields: "edges" })
    ).items[0];
    expect(survivor.edges).toBeUndefined();
    const missing = await client.callTool("show", { ids: [b.id] });
    expect(missing.isError).toBe(true);
    expect(missing.errors).toEqual([expect.objectContaining({ code: "not_found" })]);
  });

  test.each([undefined, "slim", "all"])(
    "matches singular calls with fields=%s for every op kind",
    async (fields) => {
      const options = fields === undefined ? {} : { fields };
      const payload = {
        title: "equivalent note",
        type: "note",
        body: "authored body",
        properties: { tag: "value" },
      };
      const single = await client.tool<Thing>("new", { ...payload, ...options });
      const peer = await note("equivalence peer");
      const batch = await client.tool<{ items: OpResult[] }>("apply", {
        ...options,
        ops: [
          { op: "new", ref: "$n", ...payload },
          { op: "update", id: "$n", title: "equivalent edited", body: "changed" },
          { op: "link", source: "$n", target: peer.id, type: "relates_to" },
          { op: "unlink", source: "$n", target: peer.id, type: "relates_to" },
          { op: "delete", id: "$n" },
        ],
      });
      expect(batch.items).toHaveLength(5);
      const created = batch.items[0] as Thing;
      expect(resultFields(created)).toEqual(resultFields(single));
      expect(created).toMatchObject({ title: payload.title, status: "open" });
      const updated = await client.tool<Thing>("update", {
        id: single.id,
        title: "equivalent edited",
        body: "changed",
        ...options,
      });
      expect(resultFields(batch.items[1] as Thing)).toEqual(resultFields(updated));
      expect(batch.items[1]).toMatchObject({ id: created.id, title: "equivalent edited" });
      for (const [index, tool] of [
        [2, "link"],
        [3, "unlink"],
      ] as const) {
        const edge = await client.tool<Edge>(tool, {
          source: single.id,
          target: peer.id,
          type: "relates_to",
          ...options,
        });
        expect(edge).toMatchObject({
          source_id: single.id,
          target_id: peer.id,
          type: "relates_to",
        });
        expect(batch.items[index]).toMatchObject({
          source_id: created.id,
          target_id: peer.id,
          type: edge.type,
        });
      }
      const deleted = await client.tool<Thing>("delete", { id: single.id, ...options });
      expect(resultFields(batch.items[4] as Thing)).toEqual(resultFields(deleted));
    },
  );

  test("link and unlink persist independently of the results they return", async () => {
    const { items } = await client.tool<{ items: OpResult[] }>("apply", {
      ops: [
        { op: "new", ref: "$a", title: "persisted batch source", type: "note" },
        { op: "new", ref: "$b", title: "persisted batch target", type: "note" },
        { op: "link", source: "$a", target: "$b", type: "relates_to" },
      ],
    });
    expect(items).toHaveLength(3);
    const a = items[0] as Thing;
    const b = items[1] as Thing;
    const expected = { source_id: a.id, target_id: b.id, type: "relates_to" };
    expect(items[2]).toMatchObject(expected);
    const [linkedA, linkedB] = await shown([a.id, b.id], "id,edges");
    expect(linkedA.edges?.outgoing?.relates_to).toEqual([expect.objectContaining({ id: b.id })]);
    expect(linkedB.edges?.incoming?.relates_to).toEqual([expect.objectContaining({ id: a.id })]);
    const unlinked = await client.tool<{ items: Edge[] }>("apply", {
      ops: [{ op: "unlink", source: a.id, target: b.id, type: "relates_to" }],
    });
    expect(unlinked.items).toEqual([expect.objectContaining(expected)]);
    for (const thing of await shown([a.id, b.id], "id,edges")) expect(thing.edges).toBeUndefined();
  });

  test("a later runtime failure rolls back new, update, link, unlink and delete together", async () => {
    const a = await note("rollback existing a");
    const b = await note("rollback existing b");
    const doomed = await note("rollback existing deleted op");
    const missing = await note("rollback missing target");
    await client.tool("delete", { id: missing.id });
    await client.tool("link", { source: a.id, target: b.id, type: "relates_to" });
    const fields = "id,title,status,type,body,properties,edges";
    const before = await shown([a.id, b.id, doomed.id], fields);
    const allBefore = await client.tool("list", { fields: "id" });
    await refuses(
      {
        ops: [
          { op: "new", ref: "$new", title: "rollback new must not survive", type: "note" },
          { op: "update", id: a.id, title: "rollback changed", body: "must not survive" },
          { op: "link", source: "$new", target: a.id, type: "blocks" },
          { op: "unlink", source: a.id, target: b.id, type: "relates_to" },
          { op: "delete", id: doomed.id },
          { op: "delete", id: missing.id },
        ],
      },
      "not_found",
    );
    expect(await shown([a.id, b.id, doomed.id], fields)).toEqual(before);
    expect(await client.tool("list", { fields: "id" })).toEqual(allBefore);
  });

  test.each([
    {
      name: "forward ref",
      ops: [
        { op: "update", id: "$later", title: "not yet declared" },
        { op: "new", ref: "$later", title: "forward declaration" },
      ],
    },
    {
      name: "undeclared ref",
      ops: [
        { op: "new", title: "undeclared rollback" },
        { op: "delete", id: "$missing" },
      ],
    },
    {
      name: "duplicate ref",
      ops: [
        { op: "new", ref: "$same", title: "first declaration" },
        { op: "new", ref: "$same", title: "second declaration" },
      ],
    },
    {
      name: "invalid ref declaration",
      ops: [{ op: "new", ref: "not-a-ref", title: "invalid declaration" }],
    },
    { name: "unknown op", ops: [{ op: "unsupported-op", title: "invalid operation" }] },
    { name: "invalid type", ops: [{ op: "new", title: "invalid type", type: "unsupported-type" }] },
    { name: "empty batch", ops: [] },
  ])("refuses $name without persisting any new things", async ({ ops }) => {
    const before = await client.tool("list", { fields: "id" });
    await refuses({ ops }, "validation");
    expect(await client.tool("list", { fields: "id" })).toEqual(before);
  });

  test("invalid fields refuses the batch before a write", async () => {
    const before = await client.tool("list", { fields: "id" });
    await refuses(
      { fields: "unsupported_field", ops: [{ op: "new", title: "invalid projection" }] },
      "validation",
    );
    expect(await client.tool("list", { fields: "id" })).toEqual(before);
  });

  test.each(["cancel", "delete"] as const)(
    "%s reports and persists the same cascade effects as the singular tool",
    async (operation) => {
      const parent = await client.tool<Thing>("new", {
        title: "cascade equivalent parent",
        type: "plan",
      });
      const child = await note("cascade equivalent child");
      await client.tool("link", { source: child.id, target: parent.id, type: "child_of" });
      await client.tool("update", { id: child.id, type: "task" });
      const cancel = { status: "canceled", message: "drop subtree" };
      const single =
        operation === "delete"
          ? await client.tool<Thing>("delete", { id: parent.id })
          : await client.tool<Thing>("update", { id: parent.id, ...cancel });
      const { items } = await client.tool<{ items: OpResult[] }>("apply", {
        ops: [
          { op: "new", ref: "$p", title: parent.title, type: "plan" },
          { op: "new", ref: "$c", title: child.title, type: "task" },
          { op: "link", source: "$c", target: "$p", type: "child_of" },
          operation === "delete"
            ? { op: "delete", id: "$p" }
            : { op: "update", id: "$p", ...cancel },
        ],
      });
      expect(items).toHaveLength(4);
      const batchChild = items[1] as Thing;
      const result = items[3] as Thing;
      expect(resultFields(result)).toEqual(resultFields(single));
      expect(result.effects).toEqual([
        expect.objectContaining({
          relation: "cascaded_descendant",
          record: expect.objectContaining({ id: batchChild.id, title: child.title }),
        }),
      ]);
      if (operation === "cancel") {
        for (const id of [child.id, batchChild.id])
          expect((await shown([id]))[0].status).toBe("canceled");
      } else {
        for (const id of [child.id, batchChild.id]) {
          const missing = await client.callTool("show", { ids: [id] });
          expect(missing.isError).toBe(true);
          expect(missing.errors).toEqual([expect.objectContaining({ code: "not_found" })]);
        }
      }
    },
  );
});
