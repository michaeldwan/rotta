import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createClient, type MCPClient } from "./client.js";
import { startServer, type TestServer } from "./launcher.js";
import {
  createThing,
  goal,
  parent,
  refuse,
  showThing,
  stampGoal,
  type Comment,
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

describe("MCP update", () => {
  test("properties merge individual keys; null deletes a key; nested objects replace", async () => {
    const note = await createThing(client, "MCP merge properties", {
      properties: {
        keep: "unchanged",
        edit: "old",
        drop: "remove",
        nested: { old: true, shared: 1 },
      },
    });
    await client.tool("update", {
      id: note.id,
      properties: { edit: "new", drop: null, add: ["one", 2], nested: { shared: 2 } },
    });
    const properties = (await showThing(client, note.id)).properties!;
    expect(properties).toMatchObject({
      keep: "unchanged",
      edit: "new",
      add: ["one", 2],
      nested: { shared: 2 },
    });
    expect(properties).not.toHaveProperty("drop");
    expect(properties.nested).toEqual({ shared: 2 });
    await client.tool("update", { id: note.id, properties: { absent: null } });
    expect((await showThing(client, note.id)).properties).toEqual(properties);
  });
});

describe("MCP goal tools", () => {
  test("edit_goal edits one goal, add_goal appends, and the others keep their stamps", async () => {
    const plan = await createThing(client, "MCP merge goals", {
      goals: [goal, { outcome: "sibling outcome", verification: "sibling verification" }],
    });
    const [first, sibling] = plan.goals!;
    await client.tool("approve_goals", { id: plan.id });
    const stamped = (await showThing(client, plan.id)).goals!;
    await client.tool("edit_goal", { id: plan.id, goal: first.id, outcome: "edited outcome" });
    const added = await client.tool<Thing>("add_goal", {
      id: plan.id,
      outcome: "appended outcome",
      verification: "appended verification",
    });
    expect(added.goals!.map((g) => g.outcome)).toEqual([
      "edited outcome",
      "sibling outcome",
      "appended outcome",
    ]);
    const edited = (await showThing(client, plan.id)).goals!;
    expect(edited[0]).toMatchObject({ id: first.id, outcome: "edited outcome", state: "declared" });
    expect(edited[1]).toEqual(stamped[1]);
    expect(edited[1].id).toBe(sibling.id);
    expect(edited[2]).toMatchObject({ position: 3, state: "declared" });
  });

  test("a reorder keeps stamps; adding at a position and removing keep positions contiguous", async () => {
    const plan = await createThing(client, "MCP merge goal ordering", {
      goals: [
        { outcome: "first", verification: "check first" },
        { outcome: "second", verification: "check second" },
        { outcome: "third", verification: "check third" },
      ],
    });
    const [firstGoal, , third] = plan.goals!;
    await stampGoal(client, plan.id, third.id, "achieved");
    await client.tool("edit_goal", { id: plan.id, goal: third.id, position: 1 });
    let goals = (await showThing(client, plan.id)).goals!;
    expect(goals.map((g) => [g.outcome, g.position, g.state])).toEqual([
      ["third", 1, "achieved"],
      ["first", 2, "declared"],
      ["second", 3, "declared"],
    ]);
    await client.tool("apply", {
      ops: [
        { op: "add_goal", id: plan.id, outcome: "inserted", verification: "check", position: 2 },
        { op: "remove_goal", id: plan.id, goal: firstGoal.id },
      ],
    });
    goals = (await showThing(client, plan.id)).goals!;
    expect(goals.map((g) => [g.outcome, g.position])).toEqual([
      ["third", 1],
      ["inserted", 2],
      ["second", 3],
    ]);
  });

  test("a goal tool naming a goal the plan doesn't have, or a removed one, is refused", async () => {
    const plan = await createThing(client, "MCP merge refused goals", {
      goals: [goal, { outcome: "second", verification: "check second" }],
    });
    const id = plan.goals![1].id;
    const before = await showThing(client, plan.id);
    for (const [tool, args] of [
      ["edit_goal", { goal: 99, outcome: "unknown" }],
      ["edit_goal", { goal: id }],
      ["edit_goal", { goal: id, position: 9 }],
      ["remove_goal", { goal: 99 }],
      ["approve_goals", { goals: [id, id] }],
      ["mark_goal_achieved", { goal: 99, evidence: "unknown" }],
    ] as const) {
      await refuse(client, tool, { id: plan.id, ...args });
      expect(await showThing(client, plan.id)).toEqual(before);
    }
    await client.tool("remove_goal", { id: plan.id, goal: id });
    const removed = await showThing(client, plan.id);
    await refuse(client, "edit_goal", { id: plan.id, goal: id, outcome: "deleted goal" });
    expect(await showThing(client, plan.id)).toEqual(removed);
  });
});

describe("MCP comment tools", () => {
  test("delete_comment removes one comment, and removal stops search matches", async () => {
    const note = await createThing(client, "MCP merge comment home");
    const first = await client.tool<Comment>("add_comment", {
      id: note.id,
      body: "removedcommenttoken first",
    });
    const second = await client.tool<Comment>("add_comment", {
      id: note.id,
      body: "removedcommenttoken second",
    });
    const keep = await client.tool<Comment>("add_comment", {
      id: note.id,
      body: "remaining context",
    });
    const deleted = await client.tool<Comment>("delete_comment", { id: first.id });
    expect(deleted).toMatchObject({ id: first.id, thing_id: note.id, body: first.body });
    await client.tool("delete_comment", { id: second.id });
    expect((await showThing(client, note.id)).comments).toEqual([
      expect.objectContaining({ id: keep.id, body: keep.body }),
    ]);
    expect(await client.tool("list", { filter: { search: "removedcommenttoken" } })).toEqual({
      items: [],
    });
    await refuse(client, "delete_comment", { id: first.id }, "not_found");
  });

  test("delete_comment takes only a comment id, and a refused apply keeps the comment", async () => {
    const note = await createThing(client, "MCP merge comment refusal home");
    const owned = await client.tool<Comment>("add_comment", { id: note.id, body: "owned" });
    const before = await showThing(client, note.id);
    for (const args of [{ id: String(owned.id) }, { id: owned.id, thing: note.id }, {}]) {
      await refuse(client, "delete_comment", args);
    }
    await refuse(
      client,
      "apply",
      {
        ops: [
          { op: "delete_comment", id: owned.id },
          { op: "delete_comment", id: owned.id },
        ],
      },
      "not_found",
    );
    expect(await showThing(client, note.id)).toEqual(before);
  });
});

describe("MCP type changes", () => {
  test("goals require a plan: add them after promoting, remove them all to demote", async () => {
    const note = await createThing(client, "MCP type promoted note");
    await refuse(client, "add_goal", { id: note.id, ...goal }, "goals_require_plan");
    expect((await showThing(client, note.id)).type).toBe("note");
    await client.tool("apply", {
      ops: [
        { op: "update", id: note.id, type: "plan" },
        { op: "add_goal", id: note.id, ...goal },
      ],
    });
    const promoted = await showThing(client, note.id);
    expect(promoted).toMatchObject({ id: note.id, type: "plan" });
    await refuse(client, "update", { id: note.id, type: "note" }, "goals_require_plan");
    await client.tool("apply", {
      ops: [
        { op: "remove_goal", id: note.id, goal: promoted.goals![0].id },
        { op: "update", id: note.id, type: "note" },
      ],
    });
    const demoted = await showThing(client, note.id);
    expect(demoted.type).toBe("note");
    expect(demoted.goals ?? []).toEqual([]);
  });

  test("task retyping requires a live task or plan parent and cannot strand nested tasks", async () => {
    const plan = await createThing(client, "MCP type parent", { type: "plan" });
    const step = await createThing(client, "MCP type step");
    await refuse(client, "update", { id: step.id, type: "task" }, "task_parent_required");
    const nonwork = await createThing(client, "MCP type note parent");
    await parent(client, step.id, nonwork.id);
    await refuse(client, "update", { id: step.id, type: "task" }, "task_parent_required");
    await client.tool("apply", {
      ops: [
        { op: "update", id: step.id, type: "task" },
        { op: "move", id: step.id, parent: plan.id },
      ],
    });
    const nested = await createThing(client, "MCP type nested step", {
      type: "task",
      parent: step.id,
    });
    await refuse(client, "update", { id: step.id, type: "note" }, "task_parent_required");
    await refuse(client, "add_goal", { id: step.id, ...goal }, "goals_require_plan");
    expect((await showThing(client, step.id)).type).toBe("task");
    await client.tool("update", { id: nested.id, type: "note" });
    await client.tool("update", { id: step.id, type: "note" });
    expect((await showThing(client, step.id)).type).toBe("note");
  });
});
