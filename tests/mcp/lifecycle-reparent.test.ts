import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createClient, type MCPClient } from "./client.js";
import { startServer, type TestServer } from "./launcher.js";
import {
  createThing,
  goal,
  parent,
  parents,
  refuse,
  showThing,
  type Thing,
} from "./lifecycle-fixtures.js";

let server: TestServer;
let client: MCPClient;
beforeAll(async () => {
  server = await startServer();
  client = createClient(server.url, server.project);
});
afterAll(async () => {
  await server?.stop();
});

async function achievedPlan(title: string) {
  const plan = await createThing(client, title, { goals: [goal] });
  await client.tool("update", {
    id: plan.id,
    goals: [{ id: plan.goals![0].id, stamp: { verdict: "achieved" } }],
  });
  return plan;
}

describe("MCP reparent_to", () => {
  test("replaces every parent, reports removed parents, leaves descendants in place, and accepts null", async () => {
    const a = await createThing(client, "MCP reparent first parent", { type: "plan" });
    const b = await createThing(client, "MCP reparent second parent", { type: "plan" });
    const c = await createThing(client, "MCP reparent new parent", { type: "plan" });
    const note = await createThing(client, "MCP reparent observation");
    const descendant = await createThing(client, "MCP reparent nested observation");
    await parent(client, note.id, a.id);
    await parent(client, note.id, b.id);
    await parent(client, descendant.id, note.id);
    const moved = await client.tool<Thing>("update", {
      id: note.id,
      reparent_to: c.id,
      fields: "effects",
    });
    expect(moved.effects).toHaveLength(2);
    expect(new Set(moved.effects!.map((effect) => effect.record.id))).toEqual(
      new Set([a.id, b.id]),
    );
    expect(moved.effects!.every((effect) => effect.relation === "removed_parent")).toBe(true);
    expect(await parents(client, note.id)).toEqual([c.id]);
    expect(await parents(client, descendant.id)).toEqual([note.id]);
    await client.tool("update", { id: note.id, reparent_to: null });
    expect(await parents(client, note.id)).toEqual([]);
    expect(await parents(client, descendant.id)).toEqual([note.id]);
  });

  test("an existing destination keeps its edge provenance; notes may move to terminal non-plan destinations", async () => {
    const destination = await createThing(client, "MCP reparent retained destination");
    const note = await createThing(client, "MCP reparent unchanged edge");
    await parent(client, note.id, destination.id);
    const before = (await showThing(client, note.id)).edges;
    await client.tool(
      "update",
      { id: note.id, reparent_to: destination.id },
      { name: "pi", version: "reparent-editor" },
    );
    expect((await showThing(client, note.id)).edges).toEqual(before);
    const terminal = await createThing(client, "MCP reparent terminal destination", {
      status: "canceled",
      message: "dismissed",
    });
    await client.tool("update", { id: note.id, reparent_to: terminal.id });
    expect(await parents(client, note.id)).toEqual([terminal.id]);
  });

  test("task unparenting and moving under a note refuse atomically; retype and reparent judge final state", async () => {
    const plan = await createThing(client, "MCP reparent task parent", { type: "plan" });
    const step = await createThing(client, "MCP reparent step");
    const note = await createThing(client, "MCP reparent nonwork destination");
    await client.tool("update", { id: step.id, type: "task", reparent_to: plan.id });
    for (const destination of [null, note.id]) {
      await refuse(
        client,
        "update",
        { id: step.id, reparent_to: destination },
        "task_parent_required",
      );
      expect(await parents(client, step.id)).toEqual([plan.id]);
    }
    await client.tool("update", { id: step.id, type: "note", reparent_to: null });
    expect((await showThing(client, step.id)).type).toBe("note");
    expect(await parents(client, step.id)).toEqual([]);
  });
});

describe("MCP reparent_notes_to", () => {
  test("a foreign parent refuses the sweep; sibling-held notes retain the sibling while exclusive notes move to the target", async () => {
    const target = await createThing(client, "MCP sweep target", { goals: [goal] });
    const first = await achievedPlan("MCP sweep first member");
    const second = await achievedPlan("MCP sweep second member");
    const outside = await createThing(client, "MCP sweep unrelated plan", { type: "plan" });
    await parent(client, first.id, target.id);
    await parent(client, second.id, target.id);
    const shared = await createThing(client, "MCP sweep shared discovery");
    const foreign = await createThing(client, "MCP sweep externally held discovery");
    const nested = await createThing(client, "MCP sweep nested discovery");
    await parent(client, shared.id, first.id);
    await parent(client, shared.id, second.id);
    await parent(client, foreign.id, first.id);
    await parent(client, foreign.id, outside.id);
    await parent(client, nested.id, foreign.id);
    const failure = await refuse(
      client,
      "update",
      { id: first.id, status: "done", message: "accepted", reparent_notes_to: target.id },
      "foreign_note_parent",
    );
    expect(failure.detail).toMatchObject({ note_id: foreign.id, parent_id: outside.id });
    expect((await showThing(client, first.id)).status).toBe("open");
    expect(new Set(await parents(client, shared.id))).toEqual(new Set([first.id, second.id]));
    expect(new Set(await parents(client, foreign.id))).toEqual(new Set([first.id, outside.id]));
    await client.tool("unlink", { source: foreign.id, target: outside.id, type: "child_of" });
    const moved = await client.tool<Thing>("update", {
      id: first.id,
      status: "done",
      message: "accepted",
      reparent_notes_to: target.id,
      fields: "all",
    });
    expect(moved.status).toBe("done");
    expect(moved.effects).toEqual(
      expect.arrayContaining([
        {
          relation: "reparented_note",
          record: expect.objectContaining({ id: shared.id, removed_parents: [first.id] }),
        },
        {
          relation: "reparented_note",
          record: expect.objectContaining({
            id: foreign.id,
            removed_parents: [first.id],
            linked_to: target.id,
          }),
        },
      ]),
    );
    expect(await parents(client, shared.id)).toEqual([second.id]);
    expect(await parents(client, foreign.id)).toEqual([target.id]);
    expect(await parents(client, nested.id)).toEqual([foreign.id]);
    expect((await showThing(client, foreign.id)).status).toBe("open");
    await client.tool("update", {
      id: second.id,
      status: "done",
      message: "accepted",
      reparent_notes_to: target.id,
    });
    expect(await parents(client, shared.id)).toEqual([target.id]);
  });

  test("destination must be non-null, open, a plan, and an ancestor", async () => {
    const target = await createThing(client, "MCP sweep valid ancestor", { type: "plan" });
    const member = await achievedPlan("MCP sweep destination validation");
    const note = await createThing(client, "MCP sweep validation note");
    const noteAncestor = await createThing(client, "MCP sweep non-plan ancestor");
    const terminal = await createThing(client, "MCP sweep terminal ancestor", {
      type: "plan",
      status: "canceled",
      message: "abandoned",
    });
    const unrelated = await createThing(client, "MCP sweep non-ancestor", { type: "plan" });
    await parent(client, member.id, target.id);
    await parent(client, member.id, noteAncestor.id);
    await parent(client, member.id, terminal.id);
    await parent(client, note.id, member.id);
    for (const destination of [null, noteAncestor.id, terminal.id, unrelated.id]) {
      await refuse(client, "update", {
        id: member.id,
        status: "done",
        message: "accepted",
        reparent_notes_to: destination,
      });
      expect((await showThing(client, member.id)).status).toBe("open");
      expect(await parents(client, note.id)).toEqual([member.id]);
    }
  });

  test("a failed close rolls back note moves, and a note with open work below cannot be swept", async () => {
    const target = await createThing(client, "MCP sweep rollback target", { type: "plan" });
    const member = await createThing(client, "MCP sweep unachieved member", { goals: [goal] });
    const note = await createThing(client, "MCP sweep rollback observation");
    await parent(client, member.id, target.id);
    await parent(client, note.id, member.id);
    await refuse(
      client,
      "update",
      { id: member.id, status: "done", message: "premature", reparent_notes_to: target.id },
      "unachieved_goals",
    );
    expect(await parents(client, note.id)).toEqual([member.id]);
    expect((await showThing(client, member.id)).status).toBe("open");
    const work = await createThing(client, "MCP sweep open work under note", { type: "plan" });
    await parent(client, work.id, note.id);
    await client.tool("update", {
      id: member.id,
      goals: [{ id: member.goals![0].id, stamp: { verdict: "achieved" } }],
    });
    await refuse(client, "update", {
      id: member.id,
      status: "done",
      message: "premature",
      reparent_notes_to: target.id,
    });
    expect(await parents(client, note.id)).toEqual([member.id]);
    expect(await parents(client, work.id)).toEqual([note.id]);
    expect((await showThing(client, work.id)).status).toBe("open");
  });
});
