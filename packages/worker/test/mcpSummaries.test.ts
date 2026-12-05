import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createProject, tool, toolResult } from "./helpers.ts";

const user = "summaries-reader@example.com";
const project = "mcp-summaries";

interface Row {
  id: number;
  summary?: string | null;
  children?: Row[];
}
interface Shown extends Row {
  edges?: { outgoing?: { child_of?: Row[] } };
  goals?: Array<{ outcome: string }>;
}
interface ShowResult {
  items: Shown[];
  ancestors?: Row[];
}

const call = <T>(name: string, args: unknown) =>
  tool(user, project, name, args).then(toolResult<T>);

beforeAll(() => createProject(user, project));
/**
 * A plan with a body, which queues it for a summary. The Worker's tests bind
 * the AI stub, which answers no title with "[fail]" in it, so the pass the
 * write schedules saves nothing: the only summaries are those `saveSummary`
 * writes.
 */
const plan = async (title: string, body: string) => {
  const result = await call<Shown>("create", {
    title: `${title} [fail]`,
    type: "plan",
    body,
    goals: [{ outcome: "work complete", verification: "check work" }],
  });
  await call("approve_goals", { id: result.id });
  return show(result.id);
};
const task = (title: string, parent: number) =>
  call<Row>("create", { title, type: "task", parent });
const showMany = (ids: number[], extra: Record<string, unknown> = {}) =>
  call<ShowResult>("show", { ids, ...extra });
const show = async (id: number) => (await showMany([id])).items[0]!;

/** Saves a summary of the thing's current contents, as a generator would. */
const saveSummary = (id: number, text: string) =>
  runInDurableObject(env.Project.getByName(project), (_instance, state) => {
    state.storage.sql.exec(
      `INSERT INTO summaries (thing_id, text, source_digest, generated_by, generated_at)
       SELECT id, ?, content_digest, 'test', ? FROM things WHERE id = ?`,
      text,
      Date.now(),
      id,
    );
  });

describe("summaries", () => {
  it("ancestors, edge entries, and list, tree and ready rows carry a summary while it is current, else null", async () => {
    const top = await plan("summarized top plan", "Top plan context");
    const child = await task("summarized child task", top.id);
    await saveSummary(top.id, "The top plan in brief");

    const shown = await showMany([child.id]);
    expect(shown.ancestors![0]!.summary).toBe("The top plan in brief");
    expect(shown.items[0]!.edges!.outgoing!.child_of).toEqual([
      expect.objectContaining({ id: top.id, summary: "The top plan in brief" }),
    ]);
    const listed = await call<{ items: Row[] }>("list", {
      filter: { search: "summarized" },
    });
    expect(listed.items.map((item) => [item.id, item.summary])).toEqual([
      [top.id, "The top plan in brief"],
      [child.id, null],
    ]);
    const tree = await call<{ items: Row[] }>("tree", { ids: [top.id] });
    expect(tree.items[0]!.summary).toBe("The top plan in brief");
    expect(tree.items[0]!.children![0]!.summary).toBeNull();
    await saveSummary(child.id, "The child task in brief");
    const ready = await call<{ items: Row[] }>("ready", { targets: [top.id] });
    expect(ready.items.map((item) => [item.id, item.summary])).toEqual([
      [child.id, "The child task in brief"],
    ]);

    await call("update", { id: top.id, body: "Top plan context, revised" });
    expect((await showMany([child.id])).ancestors![0]!.summary).toBeNull();
  });

  it("the thing itself comes in full, with its own summary only when named", async () => {
    const top = await plan("self-summarized plan", "Own context");
    await task("self-summarized child", top.id);
    await saveSummary(top.id, "Own context in brief");
    expect(await show(top.id)).not.toHaveProperty("summary");
    const fields = ["body", "goals", "summary"];
    const shown = (await showMany([top.id], { fields })).items[0]!;
    expect(shown).toMatchObject({
      body: "Own context",
      goals: [expect.objectContaining({ outcome: top.goals![0]!.outcome })],
      summary: "Own context in brief",
    });

    await call("update", { id: top.id, body: "Own context, revised" });
    const narrowed = await showMany([top.id], { fields: ["id", "summary"] });
    expect(narrowed).toEqual({ items: [{ id: top.id, summary: null }] });
  });
});
