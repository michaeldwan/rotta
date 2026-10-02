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
  return client.tool<Thing>("create", { title, type: "note" });
}
async function refuses(args: Record<string, unknown>, code: string) {
  const result = await client.callTool("apply", args);
  expect(result.isError).toBe(true);
  expect(result.refusal).toMatchObject({ code });
}
async function shown(ids: ID[], fields?: string[]): Promise<Thing[]> {
  return (
    await client.tool<{ items: Thing[] }>("show", {
      ids,
      ...(fields === undefined ? {} : { fields }),
    })
  ).items;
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
      ops: [
        { op: "create", ref: "$a", title: "batch a", type: "note", body: "initial" },
        { op: "create", ref: "$b", title: "batch b", type: "note" },
        { op: "update", id: "$a", title: "batch a edited", body: "edited" },
        { op: "link", source: "$a", target: "$b", type: "relates_to" },
        { op: "unlink", source: "$a", target: "$b", type: "relates_to" },
        { op: "delete", id: "$b" },
      ],
    });
    expect(items).toHaveLength(6);
    const a = items[0] as Thing;
    const b = items[1] as Thing;
    expect(a).toMatchObject({ title: "batch a", status: "open", type: "note" });
    expect(b).toMatchObject({ title: "batch b", status: "open", type: "note" });
    expect(items[2]).toMatchObject({ id: a.id, title: "batch a edited" });
    for (const edge of items.slice(3, 5)) {
      expect(edge).toMatchObject({ source_id: a.id, target_id: b.id, type: "relates_to" });
    }
    expect(items[5]).toMatchObject({ id: b.id, title: "batch b" });
    expect((await shown([a.id], ["id", "title", "body", "edges"]))[0]).toMatchObject({
      id: a.id,
      title: "batch a edited",
      body: "edited",
    });
    const survivor = (
      await client.tool<{ items: { edges?: unknown }[] }>("show", {
        ids: [a.id],
        fields: ["edges"],
      })
    ).items[0];
    expect(survivor.edges).toBeUndefined();
    const missing = await client.callTool("show", { ids: [b.id] });
    expect(missing.isError).toBe(true);
    expect(missing.refusal).toMatchObject({ code: "not_found" });
  });

  test("matches singular calls for every op kind", async () => {
    {
      const options = {};
      const payload = {
        title: "equivalent note",
        type: "note",
        body: "authored body",
        properties: { tag: "value" },
      };
      const single = await client.tool<Thing>("create", { ...payload, ...options });
      const peer = await note("equivalence peer");
      const batch = await client.tool<{ items: OpResult[] }>("apply", {
        ...options,
        ops: [
          { op: "create", ref: "$n", ...payload },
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
    }
  });

  test("every write tool runs as an op, and a $ref stands in any thing-id field", async () => {
    const { items } = await client.tool<{ items: Record<string, unknown>[] }>("apply", {
      ops: [
        { op: "create", ref: "$home", title: "every op home", type: "plan" },
        {
          op: "create",
          ref: "$plan",
          title: "every op plan",
          parent: "$home",
          goals: [{ outcome: "every op outcome", verification: "every op check" }],
        },
        { op: "create", ref: "$step", title: "every op step", type: "task", parent: "$plan" },
        { op: "create", ref: "$aside", title: "every op aside" },
        { op: "update", id: "$aside", body: "edited" },
        { op: "link", source: "$aside", target: "$step", type: "relates_to" },
        { op: "unlink", source: "$aside", target: "$step", type: "relates_to" },
        { op: "move", id: "$aside", parent: "$step" },
        { op: "add_goal", id: "$plan", outcome: "second outcome", verification: "second check" },
        { op: "edit_goal", id: "$plan", goal: 2, outcome: "second outcome, edited" },
        { op: "remove_goal", id: "$plan", goal: 2 },
        { op: "approve_goals", id: "$plan" },
        { op: "reject_goal", id: "$plan", goal: 1, reason: "too vague" },
        { op: "approve_goals", id: "$plan", goals: [1] },
        { op: "add_comment", id: "$step", body: "every op comment" },
        { op: "close", id: "$aside", status: "canceled", message: "not needed" },
        { op: "reopen", id: "$aside", message: "needed after all" },
        { op: "close", id: "$step", status: "done", message: "finished" },
        { op: "mark_goal_unmet", id: "$plan", goal: 1, evidence: "not yet" },
        { op: "mark_goal_achieved", id: "$plan", goal: 1, evidence: "checked" },
        {
          op: "close",
          id: "$plan",
          status: "done",
          message: "shipped",
          reparent_notes_to: "$home",
        },
      ],
    });
    expect(items).toHaveLength(21);
    const [home, plan, step, aside] = items;
    const comment = items[14]!;
    expect(comment).toMatchObject({ thing_id: step!.id, body: "every op comment" });
    expect(items.at(-1)).toMatchObject({ id: plan!.id, status: "done" });
    const deleted = await client.tool<{ items: Record<string, unknown>[] }>("apply", {
      ops: [{ op: "delete_comment", id: comment.id }],
    });
    expect(deleted.items[0]).toMatchObject({ id: comment.id, thing_id: step!.id });
    const [shownPlan, shownStep, shownAside] = await shown(
      [plan!.id as ID, step!.id as ID, aside!.id as ID],
      ["id", "status", "goals", "edges"],
    );
    expect(shownPlan.status).toBe("done");
    expect(shownStep.status).toBe("done");
    expect(shownAside).toMatchObject({ status: "open" });
    expect(shownAside.edges?.outgoing?.child_of).toEqual([
      expect.objectContaining({ id: home!.id }),
    ]);
  });

  test("link and unlink persist independently of the results they return", async () => {
    const { items } = await client.tool<{ items: OpResult[] }>("apply", {
      ops: [
        { op: "create", ref: "$a", title: "persisted batch source", type: "note" },
        { op: "create", ref: "$b", title: "persisted batch target", type: "note" },
        { op: "link", source: "$a", target: "$b", type: "relates_to" },
      ],
    });
    expect(items).toHaveLength(3);
    const a = items[0] as Thing;
    const b = items[1] as Thing;
    const expected = { source_id: a.id, target_id: b.id, type: "relates_to" };
    expect(items[2]).toMatchObject(expected);
    const [linkedA, linkedB] = await shown([a.id, b.id], ["id", "edges"]);
    expect(linkedA.edges?.outgoing?.relates_to).toEqual([expect.objectContaining({ id: b.id })]);
    expect(linkedB.edges?.incoming?.relates_to).toEqual([expect.objectContaining({ id: a.id })]);
    const unlinked = await client.tool<{ items: Edge[] }>("apply", {
      ops: [{ op: "unlink", source: a.id, target: b.id, type: "relates_to" }],
    });
    expect(unlinked.items).toEqual([expect.objectContaining(expected)]);
    for (const thing of await shown([a.id, b.id], ["id", "edges"]))
      expect(thing.edges).toBeUndefined();
  });

  test("a later runtime failure rolls back new, update, link, unlink and delete together", async () => {
    const a = await note("rollback existing a");
    const b = await note("rollback existing b");
    const doomed = await note("rollback existing deleted op");
    const missing = await note("rollback missing target");
    await client.tool("delete", { id: missing.id });
    await client.tool("link", { source: a.id, target: b.id, type: "relates_to" });
    const fields = ["id", "title", "status", "type", "body", "properties", "edges"];
    const before = await shown([a.id, b.id, doomed.id], fields);
    const allBefore = await client.tool("list", { fields: ["id"] });
    const refused = await client.callTool("apply", {
      ops: [
        { op: "create", ref: "$new", title: "rollback new must not survive", type: "note" },
        { op: "update", id: a.id, title: "rollback changed", body: "must not survive" },
        { op: "link", source: "$new", target: a.id, type: "blocks" },
        { op: "unlink", source: a.id, target: b.id, type: "relates_to" },
        { op: "delete", id: doomed.id },
        { op: "delete", id: missing.id },
      ],
    });
    expect(refused.isError).toBe(true);
    expect(refused.refusal).toMatchObject({
      code: "not_found",
      op_index: 5,
      op: "delete",
      id: missing.id,
    });
    const searched = await client.tool<{ items: Thing[] }>("list", {
      filter: { search: "rollback new must not survive", status: ["open", "done", "canceled"] },
    });
    expect(searched.items).toEqual([]);
    expect(await shown([a.id, b.id, doomed.id], fields)).toEqual(before);
    expect(await client.tool("list", { fields: ["id"] })).toEqual(allBefore);
  });

  test("a bad op is refused with its index and only its own problems", async () => {
    const thing = await note("bad op target");
    const refused = await client.callTool("apply", {
      ops: [
        { op: "create", title: "bad op survivor must not persist" },
        { op: "close", id: thing.id, status: "finished" },
      ],
    });
    expect(refused.isError).toBe(true);
    expect(refused.refusal).toMatchObject({ code: "validation", op_index: 1, op: "close" });
    const problems = (refused.refusal as unknown as { problems: { path: string }[] }).problems;
    expect(problems.map((problem) => problem.path).sort()).toEqual([
      "ops[1].message",
      "ops[1].status",
    ]);
    const searched = await client.tool<{ items: Thing[] }>("list", {
      filter: { search: "bad op survivor", status: ["open", "done", "canceled"] },
    });
    expect(searched.items).toEqual([]);
  });

  test.each([
    {
      name: "forward ref",
      ops: [
        { op: "update", id: "$later", title: "not yet declared" },
        { op: "create", ref: "$later", title: "forward declaration" },
      ],
    },
    {
      name: "undeclared ref",
      ops: [
        { op: "create", title: "undeclared rollback" },
        { op: "delete", id: "$missing" },
      ],
    },
    {
      name: "duplicate ref",
      ops: [
        { op: "create", ref: "$same", title: "first declaration" },
        { op: "create", ref: "$same", title: "second declaration" },
      ],
    },
    {
      name: "invalid ref declaration",
      ops: [{ op: "create", ref: "not-a-ref", title: "invalid declaration" }],
    },
    { name: "unknown op", ops: [{ op: "unsupported-op", title: "invalid operation" }] },
    {
      name: "invalid type",
      ops: [{ op: "create", title: "invalid type", type: "unsupported-type" }],
    },
    { name: "empty batch", ops: [] },
  ])("refuses $name without persisting any new things", async ({ ops }) => {
    const before = await client.tool("list", { fields: ["id"] });
    await refuses({ ops }, "validation");
    expect(await client.tool("list", { fields: ["id"] })).toEqual(before);
  });

  test("apply takes no fields: a batch naming them is refused before a write", async () => {
    const before = await client.tool("list", { fields: ["id"] });
    await refuses(
      { fields: ["unsupported_field"], ops: [{ op: "create", title: "invalid projection" }] },
      "validation",
    );
    expect(await client.tool("list", { fields: ["id"] })).toEqual(before);
  });

  test.each(["cancel", "delete"] as const)(
    "%s reports and persists the same cascade effects as the singular tool",
    async (operation) => {
      const parent = await client.tool<Thing>("create", {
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
          : await client.tool<Thing>("close", { id: parent.id, ...cancel });
      const { items } = await client.tool<{ items: OpResult[] }>("apply", {
        ops: [
          { op: "create", ref: "$p", title: parent.title, type: "plan" },
          { op: "create", ref: "$c", title: child.title, type: "task" },
          { op: "link", source: "$c", target: "$p", type: "child_of" },
          operation === "delete"
            ? { op: "delete", id: "$p" }
            : { op: "close", id: "$p", ...cancel },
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
          expect(missing.refusal).toMatchObject({ code: "not_found" });
        }
      }
    },
  );
});
