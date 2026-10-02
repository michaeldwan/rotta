import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createClient, type MCPClient } from "./client.js";
import { startServer, type TestServer } from "./launcher.js";

type ID = string | number;
type EdgeType = "child_of" | "blocks" | "duplicate_of" | "supersedes" | "relates_to";
interface Thing {
  id: ID;
  edges?: {
    incoming?: Partial<Record<EdgeType, { id: ID }[]>>;
    outgoing?: Partial<Record<EdgeType, { id: ID }[]>>;
  };
}
interface Edge {
  source_id: ID;
  target_id: ID;
  type: EdgeType;
}
const edgeTypes: EdgeType[] = ["child_of", "blocks", "duplicate_of", "supersedes", "relates_to"];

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
  return client.tool<Thing>("create", { title, type: "note" });
}
async function show(id: ID): Promise<Thing> {
  const { items } = await client.tool<{ items: Thing[] }>("show", {
    ids: [id],
    fields: ["id", "edges"],
  });
  expect(items).toHaveLength(1);
  return items[0];
}
async function refuses(tool: string, args: Record<string, unknown>, code: string) {
  const result = await client.callTool(tool, args);
  expect(result.isError).toBe(true);
  expect(result.refusal).toMatchObject({ code });
}

describe("link and unlink", () => {
  test.each(edgeTypes)(
    "%s persists in both directions, refuses duplicates, unlinks and can be linked again",
    async (type) => {
      const source = await note(`${type} source`);
      const target = await note(`${type} target`);
      const args = { source: source.id, target: target.id, type };
      const expected = { source_id: source.id, target_id: target.id, type };
      expect(await client.tool<Edge>("link", args)).toMatchObject(expected);
      expect((await show(source.id)).edges?.outgoing?.[type]).toEqual([
        expect.objectContaining({ id: target.id }),
      ]);
      expect((await show(target.id)).edges?.incoming?.[type]).toEqual([
        expect.objectContaining({ id: source.id }),
      ]);

      await refuses("link", args, "duplicate_edge");
      expect((await show(source.id)).edges?.outgoing?.[type]).toHaveLength(1);
      expect(await client.tool<Edge>("unlink", args)).toMatchObject(expected);
      expect((await show(source.id)).edges?.outgoing?.[type] ?? []).toEqual([]);
      expect((await show(target.id)).edges?.incoming?.[type] ?? []).toEqual([]);
      await refuses("unlink", args, "not_found");
      expect(await client.tool<Edge>("link", args)).toMatchObject(expected);
      await client.tool("unlink", args);
    },
  );

  test.each(edgeTypes)(
    "%s refuses self-links and missing source or target on both tools",
    async (type) => {
      const live = await note(`${type} live endpoint`);
      const deleted = await note(`${type} deleted endpoint`);
      await client.tool("delete", { id: deleted.id });
      await refuses("link", { source: live.id, target: live.id, type }, "validation");
      // DeleteEdge looks up an edge rather than applying CreateEdge's self-edge check.
      await refuses("unlink", { source: live.id, target: live.id, type }, "not_found");
      for (const tool of ["link", "unlink"]) {
        await refuses(tool, { source: deleted.id, target: live.id, type }, "not_found");
        await refuses(tool, { source: live.id, target: deleted.id, type }, "not_found");
      }
      expect((await show(live.id)).edges).toBeUndefined();
    },
  );

  test.each(["child_of", "blocks"] as const)(
    "%s refuses direct and transitive cycles without saving the rejected edge",
    async (type) => {
      const a = await note(`${type} cycle a`);
      const b = await note(`${type} cycle b`);
      const c = await note(`${type} cycle c`);
      await client.tool("link", { source: a.id, target: b.id, type });
      await refuses("link", { source: b.id, target: a.id, type }, "cycle");
      await client.tool("link", { source: b.id, target: c.id, type });
      await refuses("link", { source: c.id, target: a.id, type }, "cycle");
      expect((await show(c.id)).edges?.outgoing?.[type] ?? []).toEqual([]);
      await client.tool("unlink", { source: b.id, target: c.id, type });
      expect(await client.tool<Edge>("link", { source: c.id, target: a.id, type })).toMatchObject({
        source_id: c.id,
        target_id: a.id,
        type,
      });
    },
  );

  test.each(["duplicate_of", "supersedes", "relates_to"] as const)(
    "%s allows reverse edges",
    async (type) => {
      const a = await note(`${type} reverse a`);
      const b = await note(`${type} reverse b`);
      await client.tool("link", { source: a.id, target: b.id, type });
      expect(await client.tool<Edge>("link", { source: b.id, target: a.id, type })).toMatchObject({
        source_id: b.id,
        target_id: a.id,
        type,
      });
      expect((await show(a.id)).edges?.incoming?.[type]).toEqual([
        expect.objectContaining({ id: b.id }),
      ]);
      expect((await show(a.id)).edges?.outgoing?.[type]).toEqual([
        expect.objectContaining({ id: b.id }),
      ]);
    },
  );

  test.each(["link", "unlink"])("%s validates edge types and endpoints", async (tool) => {
    const a = await note(`${tool} validation a`);
    const b = await note(`${tool} validation b`);
    for (const args of [
      { source: a.id, target: b.id, type: "unsupported-edge" },
      { source: a.id, target: b.id },
      { source: null, target: b.id, type: "relates_to" },
      { source: a.id, target: null, type: "relates_to" },
    ]) {
      await refuses(tool, args, "validation");
    }
  });

  test("unlink cannot strand a live task, but can remove one of two qualifying parents", async () => {
    const { items } = await client.tool<{ items: Thing[] }>("apply", {
      ops: [
        { op: "create", ref: "$p", title: "first task parent", type: "plan" },
        { op: "create", ref: "$t", title: "task needing a parent", type: "task" },
        { op: "link", source: "$t", target: "$p", type: "child_of" },
      ],
    });
    const parent = items[0];
    const task = items[1];
    const args = { source: task.id, target: parent.id, type: "child_of" };
    await refuses("unlink", args, "task_parent_required");
    expect((await show(task.id)).edges?.outgoing?.child_of).toEqual([
      expect.objectContaining({ id: parent.id }),
    ]);
    const second = await client.tool<Thing>("create", {
      title: "second task parent",
      type: "plan",
    });
    await client.tool("link", { source: task.id, target: second.id, type: "child_of" });
    await client.tool("unlink", args);
    expect((await show(task.id)).edges?.outgoing?.child_of).toEqual([
      expect.objectContaining({ id: second.id }),
    ]);
  });
});
