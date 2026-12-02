// The Worker in workerd: who a request is from, how a project comes to exist
// and which project a name reaches. Requests go through the Worker's own
// fetch handler with the identity Cloudflare Access would supply.
import { Directory } from "@things/core";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { beforeAll, describe, expect, it } from "vitest";

import {
  changesOf,
  listed,
  listedWhole,
  onDirectory,
  openChanges,
  request,
  storedTables,
  tool,
  toolResult,
} from "./helpers.ts";

const alex = "alex@example.com";
const robin = "robin@example.com";

beforeAll(async () => {
  await toolResult(await tool(alex, "things", "create", { title: "first" }));
});

describe("authentication", () => {
  it("answers health without credentials and rejects signed-out requests", async () => {
    expect((await request("GET", "/_/health", undefined)).status).toBe(200);
    for (const path of ["/", "/_/projects", "/things/", "/mcp"]) {
      expect((await request("GET", path, undefined)).status).toBe(401);
    }
  });

  it("records the normalized Access email and registers it once", async () => {
    const users = () =>
      onDirectory(
        Effect.flatMap(SqlClient, (sql) => sql<{ name: string }>`SELECT name FROM users`),
      ).then((rows) => rows.map((row) => row.name));
    expect(await users()).not.toContain(robin);
    const me = await request("GET", "/_/me", " Robin@Example.com ");
    expect(await me.json()).toEqual({ user: robin });
    expect((await users()).filter((name) => name === robin)).toEqual([robin]);
    await request("GET", "/_/me", robin);
    expect((await users()).filter((name) => name === robin)).toEqual([robin]);
  });
});

describe("projects", () => {
  it("creates a project by its first write, which says so, and not by a read or a refused write", async () => {
    const auth = alex;
    expect(await toolResult(await tool(auth, "fresh", "list", {}))).toEqual({ items: [] });
    const refused = await tool(auth, "fresh", "update", { id: 1, title: "nothing to update" });
    expect(((await refused.json()) as { result: { isError: boolean } }).result.isError).toBe(true);
    expect((await listed(alex)).map((entry) => entry.project)).not.toContain("fresh");
    expect(await storedTables("fresh")).toEqual([]);
    expect((await request("GET", "/fresh/", alex)).status).toBe(404);

    const created = await toolResult<{ id: number; created_project?: string }>(
      await tool(auth, "fresh", "create", { title: "in the fresh project" }),
    );
    expect(created).toMatchObject({ id: 1, created_project: "fresh" });
    const second = await toolResult(await tool(auth, "fresh", "create", { title: "second" }));
    expect(second).not.toHaveProperty("created_project");
    expect(await listed(alex)).toContainEqual({ project: "fresh", aliases: [] });
    expect((await request("GET", "/fresh/", alex)).status).toBe(200);
  });

  it("lists each project's counts and last change, read from its own object", async () => {
    await toolResult(
      await tool(alex, "counted", "create", { title: "a goalless plan", type: "plan" }),
    );
    await toolResult(await tool(alex, "counted", "create", { title: "an inbox note" }));
    const entry = (await listedWhole(alex)).find((project) => project.project === "counted");
    expect(entry?.counts).toEqual({ needs_you: 1, claimed: 0, ready: 0, inbox: 1 });
    expect(entry?.updated_at).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
    const list = await request("GET", "/counted/-/api/things", alex);
    expect(list.status, await list.clone().text()).toBe(200);
    const { things } = (await list.json()) as {
      things: Array<{ title: string; frontier: string }>;
    };
    expect(things.map((thing) => [thing.title, thing.frontier])).toEqual([
      ["a goalless plan", "blocked"],
      ["an inbox note", "open"],
    ]);
  });

  it("serves a slash-named project at its path", async () => {
    await toolResult(await tool(alex, "team/app", "create", { title: "in app" }));
    const list = await request("GET", "/team/app/-/api/things", alex);
    expect(list.status, await list.clone().text()).toBe(200);
  });

  it("reaches a project by an alias or by its name in another case, by its own name", async () => {
    await onDirectory(
      Effect.andThen(Directory.registerProject("things"), Directory.addAlias("things", "t")),
    );
    const throughAlias = await toolResult<{ id: number; created_project?: string }>(
      await tool(alex, "T", "create", { title: "through the alias" }),
    );
    expect(throughAlias).not.toHaveProperty("created_project");
    const shown = await toolResult<{ items: Array<{ title: string }> }>(
      await tool(alex, "things", "show", {
        ids: [throughAlias.id],
        fields: ["title"],
      }),
    );
    expect(shown.items).toEqual([{ title: "through the alias" }]);
    expect(await listed(alex)).toContainEqual({ project: "things", aliases: ["t"] });

    const redirect = async (path: string) => {
      const response = await request("GET", path, alex);
      return { status: response.status, location: response.headers.get("location") };
    };
    expect(await redirect("/t/-/api/meta?x=y")).toEqual({
      status: 307,
      location: "/things/-/api/meta?x=y",
    });
    expect(await redirect("/THINGS/")).toEqual({ status: 307, location: "/things/" });
    expect((await request("GET", "/nothing/", alex)).status).toBe(404);
  });

  it("records each user's MCP writes as their own, on one project", async () => {
    const write = async (auth: string, title: string) => {
      const { id } = await toolResult<{ id: number }>(
        await tool(auth, "shared", "create", { title }),
      );
      const shown = await toolResult<{ items: Array<{ created_by: unknown }> }>(
        await tool(auth, "shared", "show", { ids: [id], fields: ["created_by"] }),
      );
      return shown.items[0]!.created_by;
    };
    // Alternating, on the project's one MCP server.
    expect(await write(alex, "Alex's")).toEqual({ user: alex, agent: "claude-code" });
    expect(await write(robin, "Robin's")).toEqual({ user: robin, agent: "claude-code" });
    expect(await write(alex, "Alex's again")).toEqual({ user: alex, agent: "claude-code" });
  });

  it("refuses a header that isn't a project name before looking it up", async () => {
    const response = await tool(alex, "two words", "list", {});
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "validation" });
  });

  it("refuses a cross-site write to the Worker's own routes", async () => {
    const response = await request(
      "POST",
      "/_/import",
      alex,
      { project: "csrf", snapshot: { migrations: [], tables: {} } },
      { "sec-fetch-site": "cross-site" },
    );
    expect(response.status).toBe(403);
  });
});

describe("the dashboard", () => {
  it("records a close as the signed-in person, and moves the data version", async () => {
    const version = async () =>
      (
        (await (await request("GET", "/things/-/api/version", alex)).json()) as {
          data_version: number;
        }
      ).data_version;
    const thing = await toolResult<{ id: number }>(
      await tool(alex, "things", "create", { title: "dashboard target" }),
    );
    const before = await version();
    const response = await request("POST", "/things/-/api/close", alex, {
      things: [{ id: thing.id, from: "open" }],
      status: "canceled",
      message: "not needed",
    });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({
      items: [{ status: "canceled", updated_by: { user: alex } }],
    });
    expect(await version()).not.toBe(before);
  });

  it("records the signed-in person, even when the client supplies a user header", async () => {
    const thing = await toolResult<{ id: number }>(
      await tool(
        alex,
        "things",
        "create",
        { title: "provenance" },
        {
          "x-things-user": robin,
        },
      ),
    );
    const shown = await toolResult<{ items: Array<{ created_by: unknown }> }>(
      await tool(alex, "things", "show", {
        ids: [thing.id],
        fields: ["created_by"],
      }),
    );
    expect(shown.items[0]!.created_by).toEqual({ user: alex, agent: "claude-code" });
    const response = await request(
      "POST",
      "/things/-/api/close",
      alex,
      { things: [{ id: thing.id, from: "open" }], status: "canceled", message: "forged" },
      { "x-things-user": robin },
    );
    expect(await response.json()).toMatchObject({ items: [{ updated_by: { user: alex } }] });
  });

  it("serves a browser's load of /mcp as the page of a project named mcp", async () => {
    await toolResult(await tool(alex, "mcp", "create", { title: "in mcp" }));
    const page = await request("GET", "/mcp", alex, undefined, {
      accept: "text/html,application/xhtml+xml,*/*;q=0.8",
    });
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
  });

  it("serves the shell and the project's list", async () => {
    const shell = await request("GET", "/things/", alex);
    expect(shell.status).toBe(200);
    expect(shell.headers.get("content-type")).toContain("text/html");
    const list = await request("GET", "/things/-/api/things", alex);
    expect(list.status).toBe(200);
  });
});

describe("the dashboard's changes", () => {
  it("tells the page to follow them over a WebSocket", async () => {
    const meta = await request("GET", "/things/-/api/meta", alex);
    expect(await meta.json()).toMatchObject({ changes: "socket" });
  });

  it("sends the data version on connecting, and again after each write", async () => {
    const changes = changesOf(await openChanges("things", alex));
    const first = await changes.next();
    const thing = await toolResult<{ id: number }>(
      await tool(robin, "things", "create", { title: "pushed" }),
    );
    const second = await changes.next();
    expect(second).toBeGreaterThan(first);
    const closed = await request("POST", "/things/-/api/close", alex, {
      things: [{ id: thing.id, from: "open" }],
      status: "canceled",
      message: "seen",
    });
    expect(closed.status).toBe(200);
    expect(await changes.next()).toBeGreaterThan(second);
    changes.socket.close(1000);
  });

  it("sends every open page each write", async () => {
    const pages = [
      changesOf(await openChanges("things", alex)),
      changesOf(await openChanges("things", robin)),
    ];
    const [a, b] = await Promise.all(pages.map((page) => page.next()));
    await toolResult(await tool(alex, "things", "create", { title: "to both" }));
    expect(await pages[0]!.next()).toBeGreaterThan(a!);
    expect(await pages[1]!.next()).toBeGreaterThan(b!);
    for (const page of pages) page.socket.close(1000);
  });

  it("closes its end when a page closes the socket, and stops sending to it", async () => {
    await toolResult(await tool(alex, "closing", "create", { title: "first" }));
    // The code the object closes with: the page's, or 1000 when the page gave
    // none, since the 1005 it receives then can't be sent.
    const closing = async (code?: number) => {
      const changes = changesOf(await openChanges("closing", alex));
      await changes.next();
      const closed = new Promise<number>((resolve) =>
        changes.socket.addEventListener("close", (event) => resolve(event.code)),
      );
      changes.socket.close(code);
      return closed;
    };
    expect(await closing(4000)).toBe(4000);
    expect(await closing()).toBe(1000);
    const open = await runInDurableObject(env.Project.getByName("closing"), (_instance, state) =>
      state.getWebSockets(),
    );
    expect(open).toHaveLength(0);
  });

  it("refuses a request that isn't signed in, isn't an upgrade, or comes from another site", async () => {
    expect((await openChanges("things", undefined)).status).toBe(401);
    expect((await request("GET", "/things/-/api/changes", alex)).status).toBe(426);
    const crossSite = await openChanges("things", alex, { origin: "https://elsewhere.example" });
    expect(crossSite.status).toBe(403);
    expect(await crossSite.json()).toMatchObject({ code: "cross_origin" });
    const fetchedCrossSite = await openChanges("things", alex, { "sec-fetch-site": "cross-site" });
    expect(fetchedCrossSite.status).toBe(403);
  });
});
