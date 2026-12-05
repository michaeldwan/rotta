// The Worker in workerd: who a request is from, how a project comes to exist
// and which project a name reaches. Requests go through the Worker's own
// fetch handler with the identity Cloudflare Access would supply.
import { Directory } from "@rotta/core";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { beforeAll, describe, expect, it } from "vitest";

import worker from "../src/worker.ts";
import {
  accessContext,
  changesOf,
  createProject,
  listed,
  listedWhole,
  onDirectory,
  openChanges,
  origin,
  request,
  storedTables,
  tool,
  toolResult,
} from "./helpers.ts";

const alex = "alex@example.com";
const robin = "robin@example.com";

beforeAll(async () => {
  for (const project of [
    "things",
    "counted",
    "team/app",
    "shared",
    "mcp",
    "closing",
    "dashboard-routes",
  ]) {
    await createProject(alex, project);
  }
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
  it("refuses a project the directory lacks, and creates one only by create_project", async () => {
    const auth = alex;
    for (const [name, args] of [
      ["list", {}],
      ["create", { title: "in the fresh project" }],
    ] as const) {
      const response = await tool(auth, "fresh", name, args);
      const { result } = (await response.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(result.isError, name).toBe(true);
      expect(JSON.parse(result.content[0]!.text), name).toMatchObject({
        code: "unknown_project",
        project: "fresh",
        existing: expect.arrayContaining(["things"]),
      });
    }
    expect((await listed(alex)).map((entry) => entry.project)).not.toContain("fresh");
    expect(await storedTables("fresh")).toEqual([]);
    expect((await request("GET", "/fresh/", alex)).status).toBe(404);

    // From a project's own object, as from a request naming none.
    expect(
      await toolResult(await tool(auth, "things", "create_project", { project: "fresh" })),
    ).toEqual({ project: "fresh", created: true });
    expect(await createProject(auth, "FRESH")).toEqual({ project: "fresh", created: false });
    expect(await storedTables("fresh")).not.toEqual([]);
    expect(await listed(alex)).toContainEqual({ project: "fresh", aliases: [] });
    expect((await request("GET", "/fresh/", alex)).status).toBe(200);
    expect(await toolResult(await tool(auth, "fresh", "list", {}))).toEqual({ items: [] });
    const created = await toolResult<{ id: number }>(
      await tool(auth, "fresh", "create", { title: "in the fresh project", project: "fresh" }),
    );
    expect(created).toMatchObject({ id: 1 });
  });

  it("lists each project's counts and last change, read from its own object", async () => {
    await toolResult(
      await tool(alex, "counted", "create", { title: "a goalless plan", type: "plan" }),
    );
    await toolResult(await tool(alex, "counted", "create", { title: "an inbox note" }));
    const entry = (await listedWhole(alex)).find((project) => project.project === "counted");
    expect(entry?.counts).toEqual({
      needs_you: 1,
      reviewable: 0,
      claimed: 0,
      ready: 0,
      inbox: 1,
    });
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
    const throughAlias = await toolResult<{ id: number }>(
      await tool(alex, "T", "create", { title: "through the alias" }),
    );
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
          "x-rotta-user": robin,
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
      { "x-rotta-user": robin },
    );
    expect(await response.json()).toMatchObject({ items: [{ updated_by: { user: alex } }] });
  });

  it("refuses a close it can't read, and leaves the thing open", async () => {
    const { id } = await toolResult<{ id: number }>(
      await tool(alex, "things", "create", { title: "refused closes" }),
    );
    const closing = { things: [{ id, from: "open" }], status: "done", message: "done" };
    const post = (body: string, headers: Record<string, string> = {}) =>
      worker.fetch(
        new Request(`${origin}/things/-/api/close`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body,
        }),
        env,
        accessContext(async () => ({ email: alex })),
      );
    for (const [body, status, code] of [
      [JSON.stringify({ ...closing, message: undefined }), 400, "validation"],
      [JSON.stringify({ ...closing, scope: "x" }), 400, "validation"],
      ["{", 400, "invalid_json"],
      [JSON.stringify({ ...closing, message: "x".repeat(100_000) }), 413, "too_large"],
    ] as const) {
      const response = await post(body);
      expect(response.status, body.slice(0, 80)).toBe(status);
      expect(await response.json(), body.slice(0, 80)).toMatchObject({ code });
    }
    const crossSite = await post(JSON.stringify(closing), { "sec-fetch-site": "cross-site" });
    expect(crossSite.status).toBe(403);
    const shown = await toolResult<{ items: Array<{ status: string }> }>(
      await tool(alex, "things", "show", { ids: [id], fields: ["status"] }),
    );
    expect(shown.items[0]!.status).toBe("open");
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

describe("dashboard routes", () => {
  const project = "dashboard-routes";
  const call = <T>(name: string, args: unknown) =>
    tool(alex, project, name, args).then(toolResult<T>);
  const get = (path: string) => request("GET", path, alex);

  it("finds things by search and reports missing ids and routes", async () => {
    const { id } = await call<{ id: number }>("create", { title: "the only compass" });
    const path = `/${project}/-/api`;
    const found = await get(`${path}/search?q=compass`);
    expect(found.status).toBe(200);
    expect(await found.json()).toMatchObject({ items: [{ id }], has_more: false });

    for (const missing of [
      `${path}/things/${id + 1}`,
      `${path}/nope`,
      `${path}/forest`,
      `${path}/things/${id}/x`,
      `${path}/things/${id}/status`,
      `/${project}/-/api`,
      `/${project}/-/<id>/x`,
      `/${project}/%2D/api/things`,
      "/not-a-project/-/api/things",
      "/-/api/things",
      "/_/nope",
    ]) {
      const response = await get(missing);
      expect(response.status, missing).toBe(404);
      expect(await response.json(), missing).toMatchObject({ code: "not_found" });
    }
    expect((await get(`/${project}/%ZZ/`)).status).toBe(404);
    expect((await request("POST", `${path}/version`, alex, {})).status).toBe(404);
  });

  it("redirects a legacy id or its unique prefix and preserves the query", async () => {
    const note = await call<{ id: number }>("create", {
      title: "legacy note",
      properties: { thing_oid: "pj3633mwv8gj2kq1" },
    });
    await call("create", { title: "other note", properties: { thing_oid: "pj36zzzzzzzzzzzz" } });
    for (const legacy of ["pj3633mwv8gj2kq1", "pj3633mw", "PJ3633MW"]) {
      const response = await get(`/${project}/-/${legacy}?tag=x`);
      expect(response.status, legacy).toBe(301);
      expect(response.headers.get("location"), legacy).toBe(`/${project}/-/${note.id}?tag=x`);
    }
    for (const legacy of ["d5yv1mna58ew178n", "pj36"]) {
      expect((await get(`/${project}/-/${legacy}`)).status, legacy).toBe(200);
    }
    const ambiguous = await get(`/${project}/-/api/things/pj36`);
    expect(ambiguous.status).toBe(400);
    expect(await ambiguous.json()).toMatchObject({ code: "ambiguous_prefix" });
    expect(await (await get(`/${project}/-/api/things/pj3633mw`)).json()).toMatchObject({
      id: note.id,
    });
  });

  it("reports its version and, taking no periodic backups, none at /_/status", async () => {
    const response = await get("/_/status");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const status = (await response.json()) as { version: unknown; backups: unknown };
    expect(typeof status.version).toBe("string");
    expect(status.backups).toEqual([]);
  });

  it("serves the dashboard script and refuses unknown or invalid asset paths", async () => {
    const page = await get("/");
    const script = (await page.text()).match(/src="([^"]+\.js)"/)?.[1];
    expect(script).toBeDefined();
    const asset = await get(script!);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toContain("javascript");
    await asset.body?.cancel();
    for (const path of ["/_/assets/missing.js", "/_/assets/..%2F..%2Fconfig.json"]) {
      expect((await get(path)).status).toBe(404);
    }
  });
});
