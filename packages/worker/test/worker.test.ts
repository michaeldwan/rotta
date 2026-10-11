// The Worker in workerd: who a request is from, how a project comes to exist
// and which project a name reaches. Requests go through the Worker's own
// fetch handler (SELF), as they would from Cloudflare's edge.
import { Directory } from "@things/core";
import { runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { beforeAll, describe, expect, it } from "vitest";

import { devEmail } from "../src/auth.ts";
import {
  changesOf,
  listed,
  onDirectory,
  openChanges,
  origin,
  request,
  storedTables,
  tool,
  toolResult,
} from "./helpers.ts";

const md = { browser: "md@example.com" };
const ann = { browser: "ann@example.com" };

beforeAll(async () => {
  await toolResult(await tool(md, "things", "create", { title: "first" }));
});

describe("authentication", () => {
  it("answers health without credentials and redirects signed-out browsers", async () => {
    expect((await request("GET", "/_/health", undefined)).status).toBe(200);
    for (const path of ["/", "/_/projects", "/things/"]) {
      const response = await request("GET", path, undefined);
      expect(response.status).toBe(302);
      expect(new URL(response.headers.get("location")!).origin).toBe("https://github.com");
    }
    expect((await SELF.fetch(`${origin}/mcp`)).status).toBe(401);
  });

  it("names a signed-in person by their email, ignoring case, and registers them once", async () => {
    const users = () =>
      onDirectory(
        Effect.flatMap(SqlClient, (sql) => sql<{ name: string }>`SELECT name FROM users`),
      ).then((rows) => rows.map((row) => row.name));
    expect(await users()).not.toContain("ann");
    const me = await request("GET", "/_/me", { browser: "Ann@Example.com" });
    expect(await me.json()).toEqual({ user: "ann", email: "Ann@Example.com" });
    expect((await users()).filter((name) => name === "ann")).toEqual(["ann"]);
    await request("GET", "/_/me", ann);
    expect((await users()).filter((name) => name === "ann")).toEqual(["ann"]);
  });

  it("takes DEV_EMAIL on loopback only without a deployed GitHub client ID", () => {
    const local = { DEV_EMAIL: "dev@example.com" };
    expect(devEmail(new Request("http://127.0.0.1:8787/mcp"), local)).toBe("dev@example.com");
    expect(devEmail(new Request("http://localhost:8787/"), local)).toBe("dev@example.com");
    expect(devEmail(new Request("https://things.example/mcp"), local)).toBeUndefined();
    expect(
      devEmail(new Request("http://127.0.0.1:8787/mcp"), {
        ...local,
        GITHUB_CLIENT_ID: "deployed",
      }),
    ).toBeUndefined();
  });
});

describe("projects", () => {
  it("creates a project by its first write, which says so, and not by a read or a refused write", async () => {
    const auth = md;
    expect(await toolResult(await tool(auth, "fresh", "list", {}))).toEqual({ items: [] });
    const refused = await tool(auth, "fresh", "update", { id: 1, title: "nothing to update" });
    expect(((await refused.json()) as { result: { isError: boolean } }).result.isError).toBe(true);
    expect((await listed(md)).map((entry) => entry.project)).not.toContain("fresh");
    expect(await storedTables("fresh")).toEqual([]);
    expect((await request("GET", "/fresh/", md)).status).toBe(404);

    const created = await toolResult<{ id: number; created_project?: string }>(
      await tool(auth, "fresh", "create", { title: "in the fresh project" }),
    );
    expect(created).toMatchObject({ id: 1, created_project: "fresh" });
    const second = await toolResult(await tool(auth, "fresh", "create", { title: "second" }));
    expect(second).not.toHaveProperty("created_project");
    expect(await listed(md)).toContainEqual({ project: "fresh", aliases: [] });
    expect((await request("GET", "/fresh/", md)).status).toBe(200);
  });

  it("serves a slash-named project at its path", async () => {
    await toolResult(await tool(md, "team/app", "create", { title: "in app" }));
    const forest = await request("GET", "/team/app/-/api/forest", md);
    expect(forest.status, await forest.clone().text()).toBe(200);
  });

  it("reaches a project by an alias or by its name in another case, by its own name", async () => {
    await onDirectory(
      Effect.andThen(Directory.registerProject("things"), Directory.addAlias("things", "t")),
    );
    const throughAlias = await toolResult<{ id: number; created_project?: string }>(
      await tool(md, "T", "create", { title: "through the alias" }),
    );
    expect(throughAlias).not.toHaveProperty("created_project");
    const shown = await toolResult<{ items: Array<{ title: string }> }>(
      await tool(md, "things", "show", {
        ids: [throughAlias.id],
        fields: ["title"],
      }),
    );
    expect(shown.items).toEqual([{ title: "through the alias" }]);
    expect(await listed(md)).toContainEqual({ project: "things", aliases: ["t"] });

    const redirect = async (path: string) => {
      const response = await request("GET", path, md);
      return { status: response.status, location: response.headers.get("location") };
    };
    expect(await redirect("/t/-/api/meta?x=y")).toEqual({
      status: 307,
      location: "/things/-/api/meta?x=y",
    });
    expect(await redirect("/THINGS/")).toEqual({ status: 307, location: "/things/" });
    expect((await request("GET", "/nothing/", md)).status).toBe(404);
  });

  it("records each user's MCP writes as their own, on one project", async () => {
    const write = async (auth: typeof md, title: string) => {
      const { id } = await toolResult<{ id: number }>(
        await tool(auth, "shared", "create", { title }),
      );
      const shown = await toolResult<{ items: Array<{ created_by: unknown }> }>(
        await tool(auth, "shared", "show", { ids: [id], fields: ["created_by"] }),
      );
      return shown.items[0]!.created_by;
    };
    // Alternating, on the project's one MCP server.
    expect(await write(md, "md's")).toEqual({ user: "md", agent: "claude-code" });
    expect(await write(ann, "ann's")).toEqual({ user: "ann", agent: "claude-code" });
    expect(await write(md, "md's again")).toEqual({ user: "md", agent: "claude-code" });
  });

  it("refuses a header that isn't a project name before looking it up", async () => {
    const response = await tool(md, "two words", "list", {});
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "validation" });
  });

  it("refuses a cross-site write to the Worker's own routes", async () => {
    const response = await request(
      "POST",
      "/_/import",
      md,
      { project: "csrf", snapshot: { migrations: [], tables: {} } },
      { "sec-fetch-site": "cross-site" },
    );
    expect(response.status).toBe(403);
  });
});

describe("the dashboard", () => {
  it("records a status change as the signed-in person, and moves the data version", async () => {
    const version = async () =>
      (
        (await (await request("GET", "/things/-/api/version", md)).json()) as {
          data_version: number;
        }
      ).data_version;
    const thing = await toolResult<{ id: number }>(
      await tool(md, "things", "create", { title: "dashboard target" }),
    );
    const before = await version();
    const response = await request("POST", `/things/-/api/things/${thing.id}/status`, md, {
      from: "open",
      status: "canceled",
      message: "not needed",
    });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({ status: "canceled", updated_by: { user: "md" } });
    expect(await version()).not.toBe(before);
  });

  it("records the signed-in person, not a user header the client sent", async () => {
    const thing = await toolResult<{ id: number }>(
      await tool(
        md,
        "things",
        "create",
        { title: "provenance" },
        {
          "x-things-user": "ann",
        },
      ),
    );
    const shown = await toolResult<{ items: Array<{ created_by: unknown }> }>(
      await tool(md, "things", "show", {
        ids: [thing.id],
        fields: ["created_by"],
      }),
    );
    expect(shown.items[0]!.created_by).toEqual({ user: "md", agent: "claude-code" });
    const response = await request(
      "POST",
      `/things/-/api/things/${thing.id}/status`,
      md,
      { from: "open", status: "canceled", message: "forged" },
      { "x-things-user": "ann" },
    );
    expect(await response.json()).toMatchObject({ updated_by: { user: "md" } });
  });

  it("serves the shell and the project's forest", async () => {
    const shell = await request("GET", "/things/", md);
    expect(shell.status).toBe(200);
    expect(shell.headers.get("content-type")).toContain("text/html");
    const forest = await request("GET", "/things/-/api/forest", md);
    expect(forest.status).toBe(200);
  });
});

describe("the dashboard's changes", () => {
  it("tells the page to follow them over a WebSocket", async () => {
    const meta = await request("GET", "/things/-/api/meta", md);
    expect(await meta.json()).toMatchObject({ changes: "socket" });
  });

  it("sends the data version on connecting, and again after each write", async () => {
    const changes = changesOf(await openChanges("things", md));
    const first = await changes.next();
    const thing = await toolResult<{ id: number }>(
      await tool(ann, "things", "create", { title: "pushed" }),
    );
    const second = await changes.next();
    expect(second).toBeGreaterThan(first);
    const status = await request("POST", `/things/-/api/things/${thing.id}/status`, md, {
      from: "open",
      status: "canceled",
      message: "seen",
    });
    expect(status.status).toBe(200);
    expect(await changes.next()).toBeGreaterThan(second);
    changes.socket.close(1000);
  });

  it("sends every open page each write", async () => {
    const pages = [
      changesOf(await openChanges("things", md)),
      changesOf(await openChanges("things", ann)),
    ];
    const [a, b] = await Promise.all(pages.map((page) => page.next()));
    await toolResult(await tool(md, "things", "create", { title: "to both" }));
    expect(await pages[0]!.next()).toBeGreaterThan(a!);
    expect(await pages[1]!.next()).toBeGreaterThan(b!);
    for (const page of pages) page.socket.close(1000);
  });

  it("closes its end when a page closes the socket, and stops sending to it", async () => {
    await toolResult(await tool(md, "closing", "create", { title: "first" }));
    // The code the object closes with: the page's, or 1000 when the page gave
    // none, since the 1005 it receives then can't be sent.
    const closing = async (code?: number) => {
      const changes = changesOf(await openChanges("closing", md));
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
    expect((await request("GET", "/things/-/api/changes", md)).status).toBe(426);
    const crossSite = await openChanges("things", md, { origin: "https://elsewhere.example" });
    expect(crossSite.status).toBe(403);
    expect(await crossSite.json()).toMatchObject({ code: "cross_origin" });
    const fetchedCrossSite = await openChanges("things", md, { "sec-fetch-site": "cross-site" });
    expect(fetchedCrossSite.status).toBe(403);
  });
});
