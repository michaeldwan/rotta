import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createClient, type MCPClient } from "./client.js";
import { startServer, type TestServer } from "./launcher.js";
import {
  close,
  expectFrontier,
  expectIDs,
  expectRefusal,
  link,
  plan,
  ready,
  show,
  stamp,
  type Goal,
  type Items,
  type Thing,
  type Verdict,
} from "./frontier-fixtures.js";
import { stampGoal } from "./lifecycle-fixtures.js";

let server: TestServer;
let client: MCPClient;
beforeAll(async () => {
  server = await startServer();
  client = createClient(server.url, server.project);
});
afterAll(async () => {
  await server?.stop();
});

describe("goal states and stamps", () => {
  test("declared → approved → rejected → approved → achieved → unmet, with stamp descriptions", async () => {
    const root = await plan(client, "goal progression");
    const goalID = root.goals![0].id;
    expect(root.goals![0]).toMatchObject({
      state: "declared",
      outcome: "goal progression shipped",
      verification: "goal progression check passes",
    });
    const progression: [Verdict, Goal["state"], Thing["frontier"]][] = [
      ["approved", "approved", "ready"],
      ["rejected", "declared", "blocked"],
      ["approved", "approved", "ready"],
      ["achieved", "achieved", "reviewable"],
      ["unmet", "approved", "ready"],
    ];
    for (const [index, [verdict, state, frontier]] of progression.entries()) {
      const description = `check ${index}: ${verdict}\nEvidence with "quotes".`;
      await stamp(client, root, verdict, description);
      const shown = await show(client, root.id);
      expect(shown.goals![0]).toMatchObject({ id: goalID, state, verdict, description });
      expectFrontier(
        shown,
        frontier,
        frontier === "blocked" ? [{ thing_id: goalID, type: "goal_unapproved" }] : [],
      );
      expectIDs(await ready(client, [root.id]), frontier === "ready" ? [root.id] : []);
    }
  });

  test.each(["outcome", "verification"] as const)(
    "editing %s returns only that goal to declared",
    async (field) => {
      const root = await client.write<Thing>("create", {
        title: `edit ${field}`,
        type: "plan",
        goals: [
          { outcome: "first", verification: "first check" },
          { outcome: "second", verification: "second check" },
        ],
      });
      const [first, second] = root.goals!;
      for (const goal of root.goals!) await stampGoal(client, root.id, goal.id, "achieved");
      const before = await show(client, root.id);
      await client.tool("edit_goal", { id: root.id, goal: first.id, [field]: `changed ${field}` });
      const after = await show(client, root.id);
      expect(after.goals![0]).toMatchObject({
        id: first.id,
        state: "declared",
        [field]: `changed ${field}`,
      });
      expect(after.goals![1]).toEqual(before.goals![1]);
      expectFrontier(after, "blocked", [{ thing_id: first.id, type: "goal_unapproved" }]);
      expect(after.goals![1].id).toBe(second.id);
      expectIDs(await ready(client, [root.id]), []);
    },
  );

  test("unmet cannot grant approval to unstamped, rejected, or edited goals", async () => {
    for (const prior of ["none", "rejected", "edited"] as const) {
      const root = await plan(client, `unmet after ${prior}`);
      if (prior === "rejected") await stamp(client, root, "rejected");
      if (prior === "edited") {
        await stamp(client, root, "approved");
        await client.tool("edit_goal", {
          id: root.id,
          goal: root.goals![0].id,
          outcome: "new unapproved outcome",
        });
      }
      await stamp(client, root, "unmet", "verification failed");
      const shown = await show(client, root.id);
      expect(shown.goals![0]).toMatchObject({
        state: "declared",
        verdict: "unmet",
        description: "verification failed",
      });
      expectFrontier(shown, "blocked", [{ thing_id: root.goals![0].id, type: "goal_unapproved" }]);
    }
  });

  test("unmet reopens a done plan, preserves approval, and leaves a canceled plan canceled", async () => {
    for (const status of ["done", "canceled"] as const) {
      const root = await plan(client, `unmet terminal ${status}`, "achieved");
      await close(client, root.id, status);
      await stamp(client, root, "unmet", "regression observed");
      const shown = await show(client, root.id);
      expect(shown.status).toBe(status === "done" ? "open" : "canceled");
      expect(shown.goals![0]).toMatchObject({
        state: "approved",
        verdict: "unmet",
        description: "regression observed",
      });
      expectFrontier(shown, status === "done" ? "ready" : "canceled");
    }
  });

  test("every goal must be approved; an added goal leaves the others, and an apply can approve an edit's new text", async () => {
    const root = await plan(client, "merge goals", "approved");
    const original = (await show(client, root.id)).goals![0];
    await client.tool("add_goal", {
      id: root.id,
      outcome: "additional outcome",
      verification: "additional check",
    });
    let shown = await show(client, root.id);
    expect(shown.goals).toHaveLength(2);
    expect(shown.goals![0]).toEqual(original);
    const appended = shown.goals![1];
    expect(appended).toMatchObject({ position: 2, state: "declared" });
    expectFrontier(shown, "blocked", [{ thing_id: appended.id, type: "goal_unapproved" }]);
    await client.tool("apply", {
      ops: [
        { op: "edit_goal", id: root.id, goal: appended.id, outcome: "edited in apply" },
        { op: "approve_goals", id: root.id, reason: "approved the edited goal" },
      ],
    });
    shown = await show(client, root.id);
    expect(shown.goals![0]).toEqual(original);
    expect(shown.goals![1]).toMatchObject({
      id: appended.id,
      outcome: "edited in apply",
      state: "approved",
      description: "approved the edited goal",
    });
    expectFrontier(shown, "ready");
    await expectRefusal(client, "edit_goal", { id: root.id, goal: appended.id }, "validation");
    expect((await show(client, root.id)).goals).toEqual(shown.goals);
  });

  test("approve_goals with no goal named approves them all; reject, achieved and unmet each require their reason", async () => {
    const root = await client.write<Thing>("create", {
      title: "approve every goal",
      goals: [
        { outcome: "first", verification: "first check" },
        { outcome: "second", verification: "second check" },
      ],
    });
    const approved = await client.tool<Thing>("approve_goals", { id: root.id });
    expect(approved.goals!.map((goal) => goal.state)).toEqual(["approved", "approved"]);
    expectFrontier(await show(client, root.id), "ready");
    const goal = root.goals![0].id;
    for (const [tool, args] of [
      ["reject_goal", { goal }],
      ["reject_goal", { goal, reason: " " }],
      ["mark_goal_achieved", { goal }],
      ["mark_goal_unmet", { goal, evidence: "" }],
      ["mark_goal_achieved", { goal, evidence: "ran", verdict: "achieved" }],
    ] as const) {
      await expectRefusal(client, tool, { id: root.id, ...args }, "validation");
    }
    const goalless = await client.write<Thing>("create", {
      title: "nothing to approve",
      type: "plan",
    });
    await expectRefusal(client, "approve_goals", { id: goalless.id }, "validation");
  });

  test("approve_goals with no goal named skips goals already approved or rejected and unedited, and says so", async () => {
    const root = await client.write<Thing>("create", {
      title: "approve what awaits approval",
      goals: [
        { outcome: "first", verification: "first check" },
        { outcome: "second", verification: "second check" },
        { outcome: "third", verification: "third check" },
        { outcome: "fourth", verification: "fourth check" },
      ],
    });
    const [first, second, third, fourth] = root.goals!.map((goal) => goal.id);
    await client.tool("approve_goals", { id: root.id, goals: [first] });
    await client.tool("reject_goal", { id: root.id, goal: second, reason: "too vague" });
    await client.tool("reject_goal", { id: root.id, goal: third, reason: "wrong check" });
    await client.tool("edit_goal", { id: root.id, goal: third, verification: "the right check" });
    const approved = await client.tool<Thing>("approve_goals", { id: root.id });
    expect(approved.skipped).toEqual([
      { id: first, reason: "approved" },
      { id: second, reason: "rejected" },
    ]);
    expect(approved.goals!.map((goal) => [goal.id, goal.state])).toEqual([
      [first, "approved"],
      [second, "declared"],
      [third, "approved"],
      [fourth, "approved"],
    ]);
    // Naming the rejected goal approves it, and skips nothing.
    const named = await client.tool<Thing>("approve_goals", { id: root.id, goals: [second] });
    expect(named.skipped).toBeUndefined();
    expect(named.goals!.find((goal) => goal.id === second)!.state).toBe("approved");
  });

  test("positions are contiguous and goals render in show, list and tree", async () => {
    const parent = await plan(client, "goal rendering parent", "approved");
    const child = await client.write<Thing>("create", {
      title: "ordered goals",
      type: "plan",
      goals: [
        { outcome: "second", verification: "v2", position: 2 },
        { outcome: "first", verification: "v1", position: 1 },
      ],
    });
    await link(client, child.id, parent.id);
    const shown = await show(client, child.id);
    expect(shown.goals!.map((goal) => [goal.outcome, goal.position, goal.state])).toEqual([
      ["first", 1, "declared"],
      ["second", 2, "declared"],
    ]);
    const listed = await client.tool<Items<Thing>>("list", { fields: ["id", "goals"] });
    expect(listed.items.find((row) => row.id === child.id)?.goals).toEqual(shown.goals);
    const tree = await client.tool<Items<Thing>>("tree", {
      ids: [parent.id],
      fields: ["id", "goals"],
    });
    expect(tree.items[0].goals).toEqual(parent.goals);
    expect(tree.items[0].children?.find((row) => row.id === child.id)?.goals).toEqual(shown.goals);
    await client.tool("edit_goal", { id: child.id, goal: shown.goals![1].id, position: 1 });
    expect((await show(client, child.id)).goals!.map((goal) => [goal.id, goal.position])).toEqual([
      [shown.goals![1].id, 1],
      [shown.goals![0].id, 2],
    ]);
  });

  test("outcome and verification live in goals, not legacy top-level outcome or conditions", async () => {
    const root = await plan(client, "legacy goal fields");
    for (const field of ["outcome", "conditions"]) {
      await expectRefusal(
        client,
        "create",
        { title: `legacy ${field}`, [field]: "legacy prose" },
        "validation",
      );
      await expectRefusal(client, "update", { id: root.id, [field]: "legacy prose" }, "validation");
      const created = await client.write<{ id: Thing["id"]; properties: Record<string, string> }>(
        "create",
        {
          title: `property ${field}`,
          properties: { [field]: "allowed metadata" },
        },
      );
      expect(created.properties[field]).toBe("allowed metadata");
    }
    expect((await show(client, root.id)).goals).toEqual(root.goals);
  });
});
