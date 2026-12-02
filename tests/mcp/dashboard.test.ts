import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createClient, type MCPClient } from "./client.js";
import {
  close,
  link,
  note,
  plan,
  show,
  stamp,
  task,
  type ID,
  type Thing,
} from "./frontier-fixtures.js";
import { startServer, type TestServer } from "./launcher.js";

// The dashboard's list (api/things), a thing's detail and the per-project
// counts at /_/projects, read beside MCP on the same project: each says what
// show and list say.

interface ListThing {
  id: ID;
  type: string;
  status: string;
  frontier: string;
  frontier_reasons?: { type: string; thing_id: ID }[];
  claim?: { claimed_by?: unknown; claimed_at: string; expires_at: string };
  parent_ids?: ID[];
  summary?: string;
  goals?: { declared: number; approved: number; achieved: number; unmet: number };
  edges?: {
    outgoing?: Record<string, ID[]>;
    incoming?: Record<string, ID[]>;
  };
}

let server: TestServer;
let client: MCPClient;
beforeAll(async () => {
  server = await startServer();
  client = createClient(server.url, server.project);
});
afterAll(async () => {
  await server?.stop();
});

const get = async <T>(path: string): Promise<{ text: string; json: T }> => {
  const response = await fetch(new URL(path, server.url), { signal: AbortSignal.timeout(10_000) });
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return { text, json: JSON.parse(text) as T };
};

const listed = async () =>
  get<{ things: ListThing[] }>(`/${server.project}/-/api/things`).then(({ text, json }) => ({
    text,
    byId: new Map(json.things.map((thing) => [thing.id, thing])),
  }));

const counts = async () => {
  const { json } = await get<{
    projects: { project: string; counts?: Record<string, number>; updated_at?: string }[];
  }>("/_/projects");
  return json.projects.find((entry) => entry.project === server.project);
};

describe("the dashboard's reads", () => {
  test("list, detail and counts match show and list", async () => {
    const work = await plan(client, "work", "approved");
    const first = await task(client, "first", work.id);
    const second = await task(client, "second", work.id);
    await link(client, second.id, first.id, "blocks");
    await link(client, first.id, second.id, "relates_to");
    const goalless = await client.write<Thing>("create", { title: "goalless", type: "plan" });
    const declared = await plan(client, "declared");
    const finished = await plan(client, "finished", "approved");
    const done = await task(client, "done", finished.id);
    await close(client, done.id);
    const reviewable = await stamp(client, finished, "achieved", "the check passed");
    expect(reviewable.frontier).toBe("reviewable");
    const inbox = await client.write<Thing>("create", {
      title: "inbox",
      body: "a body the list leaves out",
      properties: { source: "a property the list leaves out" },
    });
    await note(client, "under the plan", work.id);
    const claim = await client.tool<{ items: { token: string }[] }>("claim", { ids: [second.id] });

    const { text, byId } = await listed();
    for (const key of ['"body"', '"properties"', '"outcome"', '"verification"', '"comments"']) {
      expect(text).not.toContain(key);
    }
    const ids = [work, first, second, goalless, declared, finished, done, inbox].map((t) => t.id);
    for (const id of ids) {
      const shown = await show(client, id);
      const row = byId.get(id);
      expect(row, `thing ${id}`).toBeDefined();
      expect(row!.frontier, `thing ${id}`).toBe(shown.frontier);
      expect(row!.frontier_reasons ?? [], `thing ${id}`).toEqual(shown.frontier_reasons ?? []);
      expect(row!.claim, `thing ${id}`).toEqual(shown.claim);
      expect(row!.parent_ids, `thing ${id}`).toEqual(shown.parent_ids);
    }
    expect(byId.get(second.id)!.claim?.claimed_by).toEqual(
      (await show(client, second.id)).claim?.claimed_by,
    );
    expect(byId.get(second.id)!.edges).toEqual({
      outgoing: { blocks: [first.id] },
      incoming: { relates_to: [first.id] },
    });
    expect(byId.get(first.id)!.edges).toEqual({
      outgoing: { relates_to: [second.id] },
      incoming: { blocks: [second.id] },
    });
    expect(byId.get(finished.id)!.goals).toEqual({
      declared: 0,
      approved: 0,
      achieved: 1,
      unmet: 0,
    });
    expect(byId.get(declared.id)!.goals).toEqual({
      declared: 1,
      approved: 0,
      achieved: 0,
      unmet: 0,
    });
    expect(byId.get(goalless.id)!.goals).toBeUndefined();
    expect(byId.get(done.id)!.status).toBe("done");

    // A thing's detail carries each goal's recorded result as show does.
    const detail = (
      await get<Thing & { goals: Record<string, unknown>[] }>(
        `/${server.project}/-/api/things/${finished.id}`,
      )
    ).json;
    const shownGoal = (await show(client, finished.id)).goals![0] as unknown as Record<
      string,
      unknown
    >;
    expect(detail.goals[0]!.description).toBe("the check passed");
    for (const key of ["description", "stamp_actor", "stamped_at", "state", "outcome"]) {
      expect(detail.goals[0]![key], key).toEqual(shownGoal[key]);
    }

    // The project's counts are what list and ready say.
    const open = await client.tool<{ items: Thing[] }>("list", {
      fields: ["id", "type", "frontier", "frontier_reasons", "claimed"],
    });
    const needsYou = open.items.filter(
      (thing) =>
        thing.type === "plan" &&
        (thing.frontier === "reviewable" ||
          (thing.frontier_reasons ?? []).some(
            (reason) => reason.type === "goal_unapproved" || reason.type === "no_goals",
          )),
    );
    expect(needsYou.map((thing) => thing.id).toSorted()).toEqual(
      [goalless.id, declared.id, finished.id].toSorted(),
    );
    const inboxed = await client.tool<{ items: Thing[] }>("list", {
      filter: { type: ["note"], unparented: true },
    });
    const project = await counts();
    expect(project?.counts).toEqual({
      needs_you: needsYou.length,
      claimed: open.items.filter((thing) => thing.claimed === true).length,
      ready: open.items.filter((thing) => thing.frontier === "ready" && thing.claimed !== true)
        .length,
      inbox: inboxed.items.length,
    });
    expect(project?.counts?.claimed).toBe(1);
    expect(project?.updated_at).toBeDefined();

    await client.tool("release", { ids: [second.id], token: claim.items[0]!.token });
    expect((await counts())?.counts?.claimed).toBe(0);
    expect((await listed()).byId.get(second.id)!.claim).toBeUndefined();
  });
});
