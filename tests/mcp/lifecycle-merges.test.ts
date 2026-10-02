import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createClient, type MCPClient } from "./client.js";
import { startServer, type TestServer } from "./launcher.js";
import {
  createThing,
  goal,
  parent,
  refuse,
  showThing,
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

describe("MCP update merges", () => {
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

  test("goals edit by id, append without id, and leave omitted siblings and stamps alone", async () => {
    const plan = await createThing(client, "MCP merge goals", {
      goals: [goal, { outcome: "sibling outcome", verification: "sibling verification" }],
    });
    const [first, sibling] = plan.goals!;
    await client.tool("update", {
      id: plan.id,
      goals: [first, sibling].map((g) => ({ id: g.id, stamp: { verdict: "approved" } })),
    });
    const stamped = (await showThing(client, plan.id)).goals!;
    await client.tool("update", {
      id: plan.id,
      goals: [
        { id: first.id, outcome: "revised outcome" },
        { outcome: "appended outcome", verification: "appended verification" },
      ],
    });
    const edited = (await showThing(client, plan.id)).goals!;
    expect(edited).toHaveLength(3);
    expect(edited[0]).toMatchObject({
      id: first.id,
      outcome: "revised outcome",
      verification: first.verification,
      state: "declared",
    });
    expect(edited[1]).toEqual(stamped[1]);
    expect(edited[2]).toMatchObject({
      outcome: "appended outcome",
      verification: "appended verification",
      state: "declared",
      position: 3,
    });
    await client.tool("update", { id: plan.id, goals: [] });
    expect((await showThing(client, plan.id)).goals).toEqual(edited);
    await client.tool("update", {
      id: plan.id,
      goals: [
        {
          id: first.id,
          verification: "revised verification",
          stamp: { verdict: "approved", description: "approved revision" },
        },
      ],
    });
    expect((await showThing(client, plan.id)).goals![0]).toMatchObject({
      id: first.id,
      verification: "revised verification",
      state: "approved",
    });
  });

  test("goal reorder preserves stamps; insertion and removal keep positions contiguous", async () => {
    const plan = await createThing(client, "MCP merge goal ordering", {
      goals: [
        goal,
        { outcome: "second", verification: "second check" },
        { outcome: "third", verification: "third check" },
      ],
    });
    const [first, second, third] = plan.goals!;
    await client.tool("update", {
      id: plan.id,
      goals: [{ id: third.id, stamp: { verdict: "achieved" } }],
    });
    await client.tool("update", { id: plan.id, goals: [{ id: third.id, position: 1 }] });
    let goals = (await showThing(client, plan.id)).goals!;
    expect(goals.map((g) => g.id)).toEqual([third.id, first.id, second.id]);
    expect(goals[0].state).toBe("achieved");
    expect(goals.map((g) => g.position)).toEqual([1, 2, 3]);
    await client.tool("update", {
      id: plan.id,
      goals: [
        { outcome: "inserted", verification: "inserted check", position: 2 },
        { id: first.id, remove: true },
      ],
    });
    goals = (await showThing(client, plan.id)).goals!;
    expect(goals.map((g) => g.outcome)).toEqual(["third", "inserted", "second"]);
    expect(goals.map((g) => g.position)).toEqual([1, 2, 3]);
    expect(goals[0].id).toBe(third.id);
    expect(goals[2].id).toBe(second.id);
  });

  test("invalid goal merges refuse the entire update, including preceding edits", async () => {
    const plan = await createThing(client, "MCP merge refused goals", {
      goals: [goal, { outcome: "second", verification: "check second" }],
    });
    const id = plan.goals![0].id;
    const before = await showThing(client, plan.id);
    for (const goals of [
      [{ id }],
      [
        { id, outcome: "first edit" },
        { id, verification: "duplicate id" },
      ],
      [{ id, remove: true, outcome: "contradictory edit" }],
      [{ id, position: 99 }],
      [{ id, verification: " " }],
      [{ ...goal, stamp: { verdict: "approved" } }],
      [{ outcome: "incomplete append" }],
    ]) {
      await refuse(client, "update", { id: plan.id, title: "should roll back", goals });
      expect(await showThing(client, plan.id)).toEqual(before);
    }
    await client.tool("update", { id: plan.id, goals: [{ id, remove: true }] });
    const removed = await showThing(client, plan.id);
    await refuse(client, "update", {
      id: plan.id,
      title: "must not land",
      goals: [{ id, outcome: "deleted goal" }],
    });
    expect(await showThing(client, plan.id)).toEqual(removed);
  });

  test("comments merge is remove-only; omission leaves others and removal stops search matches", async () => {
    const note = await createThing(client, "MCP merge comment home");
    const first = await client.tool<Comment>("comment", {
      id: note.id,
      body: "removedcommenttoken first",
    });
    const second = await client.tool<Comment>("comment", {
      id: note.id,
      body: "removedcommenttoken second",
    });
    const keep = await client.tool<Comment>("comment", { id: note.id, body: "remaining context" });
    await client.tool("update", { id: note.id, comments: [] });
    expect((await showThing(client, note.id)).comments).toHaveLength(3);
    await client.tool("update", {
      id: note.id,
      comments: [
        { id: first.id, remove: true },
        { id: second.id, remove: true },
      ],
    });
    expect((await showThing(client, note.id)).comments).toEqual([
      expect.objectContaining({ id: keep.id, body: keep.body }),
    ]);
    expect(await client.tool("list", { filter: { search: "removedcommenttoken" } })).toEqual({
      items: [],
    });
    await refuse(client, "update", { id: note.id, comments: [{ id: first.id, remove: true }] });
  });

  test("comment ownership, duplicate removals and editing are refused atomically", async () => {
    const note = await createThing(client, "MCP merge comment refusal home");
    const other = await createThing(client, "MCP merge other comment home");
    const owned = await client.tool<Comment>("comment", { id: note.id, body: "owned" });
    const foreign = await client.tool<Comment>("comment", { id: other.id, body: "foreign" });
    const before = await showThing(client, note.id);
    for (const comments of [
      [
        { id: owned.id, remove: true },
        { id: foreign.id, remove: true },
      ],
      [
        { id: owned.id, remove: true },
        { id: owned.id, remove: true },
      ],
      [{ id: owned.id }],
      [{ id: owned.id, remove: false }],
      [{ id: owned.id, remove: true, body: "edited" }],
      [{ body: "append attempt" }],
    ]) {
      await refuse(client, "update", { id: note.id, title: "must roll back", comments });
      expect(await showThing(client, note.id)).toEqual(before);
    }
  });
});

describe("MCP type changes", () => {
  test("goals require an explicit plan promotion; demotion requires removing every goal in the same update", async () => {
    const note = await createThing(client, "MCP type promoted note");
    await refuse(client, "update", { id: note.id, goals: [goal] }, "goals_require_plan");
    expect((await showThing(client, note.id)).type).toBe("note");
    const promoted = await client.tool<Thing>("update", {
      id: note.id,
      type: "plan",
      goals: [goal],
      fields: "all",
    });
    expect(promoted).toMatchObject({ id: note.id, type: "plan" });
    await refuse(client, "update", { id: note.id, type: "note" }, "goals_require_plan");
    await client.tool("update", {
      id: note.id,
      type: "note",
      goals: [{ id: promoted.goals![0].id, remove: true }],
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
    await client.tool("update", { id: step.id, type: "task", reparent_to: plan.id });
    const nested = await createThing(client, "MCP type nested step");
    await parent(client, nested.id, step.id);
    await client.tool("update", { id: nested.id, type: "task" });
    await refuse(client, "update", { id: step.id, type: "note" }, "task_parent_required");
    await refuse(client, "update", { id: step.id, goals: [goal] }, "goals_require_plan");
    expect((await showThing(client, step.id)).type).toBe("task");
    await client.tool("update", { id: nested.id, type: "note" });
    await client.tool("update", { id: step.id, type: "note" });
    expect((await showThing(client, step.id)).type).toBe("note");
  });
});
