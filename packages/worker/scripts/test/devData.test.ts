// The dev data generator against a scratch Worker under cf dev: it writes
// through the current MCP tools, so a tool change that breaks it fails here
// rather than in the next `mise run web-dev`.
import { expect, it } from "vitest";
import { client, generate, projects } from "../devData.ts";
import { withScratchWorker } from "./scratchWorker.ts";

type Items = { items: Array<Record<string, unknown>> };
const tool = async (origin: string, project: string, name: string, args: object) =>
  (await client(origin, project, { client: "dev-data-test" })(name, { ...args })) as Items;

it("generates every dev project with goals in each state and a live claim", async () => {
  await withScratchWorker({ vars: ["THINGS_DEV_EMAIL=dev@example.com"] }, async ({ origin }) => {
    await generate(origin, { size: "small", seed: 1 });

    const all = { filter: { status: ["open", "done", "canceled"] }, fields: ["id", "title"] };
    for (const project of projects) {
      expect((await tool(origin, project, "list", all)).items.length, project).toBeGreaterThan(0);
    }
    const things = await tool(origin, "things", "list", {
      ...all,
      fields: ["id", "title", "frontier", "claim"],
    });
    expect(new Set(things.items.map((thing) => thing["frontier"]))).toEqual(
      new Set(["ready", "blocked", "reviewable", "open", "done", "canceled"]),
    );
    expect(things.items.filter((thing) => thing["claim"] !== undefined)).toHaveLength(1);
    const review = things.items.find((thing) => thing["title"] === "Rework goal review")!;
    const [plan] = (
      await tool(origin, "things", "show", { ids: [review["id"]], fields: ["goals"] })
    ).items;
    const goals = plan!["goals"] as Array<{ state: string; verdict?: string }>;
    expect(new Set(goals.map((goal) => goal.verdict ?? "none"))).toEqual(
      new Set(["none", "approved", "rejected", "achieved", "unmet"]),
    );
  });
});
