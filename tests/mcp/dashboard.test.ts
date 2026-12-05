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
import { startServer, testOwner, type TestServer } from "./launcher.js";

// The dashboard's list (api/things), a thing's detail and the per-project
// counts at /_/projects, read beside MCP on the same project: each says what
// show and list say. Its writes, checked with MCP show: each lands as its tool
// does, as agent web and the store's person.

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

/** A dashboard write: its status and JSON body. */
const post = async <T = Record<string, unknown>>(path: string, body: unknown) => {
  const response = await fetch(new URL(`/${server.project}/-/api/${path}`, server.url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  return { status: response.status, json: (await response.json()) as T };
};

/** A dashboard write expected to land. */
const posted = async <T = Record<string, unknown>>(path: string, body: unknown) => {
  const { status, json } = await post<T>(path, body);
  expect(status, JSON.stringify(json)).toBe(200);
  return json;
};

const web = { user: testOwner, agent: "web" };

/** A thing as show returns it, with who last wrote it and each goal's stamp. */
const shown = (id: ID) =>
  show(client, id) as Promise<
    Thing & {
      created_by?: unknown;
      updated_by?: unknown;
      goals?: (NonNullable<Thing["goals"]>[number] & { stamp_actor?: unknown })[];
    }
  >;

const parentsOf = async (id: ID) =>
  ((await show(client, id)).edges?.outgoing?.child_of ?? []).map((edge) => edge.id);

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
      reviewable: open.items.filter(
        (thing) => thing.type === "plan" && thing.frontier === "reviewable",
      ).length,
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

describe("the dashboard's writes", () => {
  test("each write lands as its tool does, recorded as web", async () => {
    const work = await plan(client, "work", "approved");
    const [a, b, c] = await Promise.all(["a", "b", "c"].map((title) => note(client, title)));

    await posted("move", {
      things: [
        { id: a!.id, from: "open" },
        { id: b!.id, from: "open" },
      ],
      parent: work.id,
    });
    for (const thing of [a!, b!]) {
      expect(await parentsOf(thing.id)).toEqual([work.id]);
      expect((await shown(thing.id)).updated_by).toEqual(web);
    }

    await posted("make-task", { things: [{ id: c!.id, from: "open" }], parent: work.id });
    const made = await shown(c!.id);
    expect(made.type).toBe("task");
    expect(made.updated_by).toEqual(web);

    const { items } = await posted<{ items: Thing[] }>("close", {
      things: [{ id: b!.id, from: "open" }],
      status: "canceled",
      message: "not now",
    });
    expect(items[0]!.status).toBe("canceled");
    expect((await shown(b!.id)).updated_by).toEqual(web);

    await posted("reopen", { things: [{ id: b!.id, from: "canceled" }] });
    expect((await shown(b!.id)).status).toBe("open");

    const declared = await plan(client, "declared");
    await posted(`things/${declared.id}/approve`, { from: "open" });
    const approved = (await shown(declared.id)).goals![0]!;
    expect(approved.state).toBe("approved");
    expect(approved.stamp_actor).toEqual(web);

    const comment = await posted<{ body: string; created_by: unknown }>(
      `things/${a!.id}/comments`,
      { body: "from the browser" },
    );
    expect(comment.created_by).toEqual(web);
    const comments = (await shown(a!.id)).comments!;
    expect(comments.at(-1)).toMatchObject({ body: "from the browser", created_by: web });

    const created = await posted<Thing>("things", {
      title: "captured",
      body: "a thought",
      subtype: "idea",
    });
    const captured = await shown(created.id);
    expect(captured).toMatchObject({ type: "note", subtype: "idea", body: "a thought" });
    expect(captured.created_by).toEqual(web);

    const claimed = await client.tool<{ items: { token: string }[] }>("claim", {
      ids: [work.id],
    });
    expect(claimed.items[0]!.token).toBeTruthy();
    expect((await shown(work.id)).claimed).toBe(true);
    const released = await posted<{ released?: unknown }>(`things/${work.id}/release`, {});
    expect(released.released).toBeDefined();
    const after = await shown(work.id);
    expect(after.claimed).not.toBe(true);
    expect(after.updated_by).toEqual(web);
    expect(after.comments!.at(-1)!.created_by).toEqual(web);
  });

  test("closing a plan sends its open notes to the inbox", async () => {
    const work = await plan(client, "closing", "approved");
    const step = await task(client, "step", work.id);
    const top = await note(client, "top", work.id);
    const deep = await note(client, "deep", step.id);
    await close(client, step.id);
    await stamp(client, await shown(work.id), "achieved");

    await posted("close", {
      things: [{ id: work.id, from: "open" }],
      status: "done",
      message: "shipped",
    });
    expect((await shown(work.id)).status).toBe("done");
    expect(await parentsOf(top.id)).toEqual([]);
    expect(await parentsOf(deep.id)).toEqual([]);
    expect((await shown(top.id)).status).toBe("open");
  });

  test("a refused batch changes nothing, and refusals are typed", async () => {
    const notes = await Promise.all(["x", "y", "z"].map((title) => note(client, title)));
    const seen = notes.map((thing) => ({ id: thing.id, from: "open" }));

    const missing = await post<{ code: string; error: string }>("close", {
      things: [...seen, { id: 999_999, from: "open" }],
      status: "canceled",
      message: "triage",
    });
    expect(missing.status).toBe(404);
    expect(missing.json.code).toBe("not_found");
    for (const thing of notes) expect((await shown(thing.id)).status).toBe("open");

    await close(client, notes[0]!.id, "canceled");
    const stale = await post<{ code: string; detail: unknown }>("close", {
      things: seen,
      status: "canceled",
      message: "triage",
    });
    expect(stale.status).toBe(409);
    expect(stale.json).toMatchObject({
      code: "conflict",
      detail: { expected: "open", current: "canceled", thing_id: notes[0]!.id },
    });
    expect((await shown(notes[1]!.id)).status).toBe("open");

    const unfinished = await plan(client, "unfinished", "approved");
    const refused = await post<{ code: string; error: string; detail: unknown }>("close", {
      things: [{ id: unfinished.id, from: "open" }],
      status: "done",
      message: "done",
    });
    const tool = await client.callTool("close", {
      id: unfinished.id,
      status: "done",
      message: "done",
    });
    expect(refused.status).toBe(409);
    expect(refused.json.code).toBe(tool.refusal!.code);
    expect(refused.json.error).toBe(tool.refusal!.message);
    expect(refused.json.detail).toMatchObject({ thing_id: unfinished.id });

    const extra = await post<{ code: string }>(`things/${notes[1]!.id}/release`, { token: "x" });
    expect(extra.status).toBe(400);
    expect(extra.json.code).toBe("validation");
  });
});
