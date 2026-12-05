import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { type Actor, createClient, post, projectHeaders, type MCPClient } from "./client.js";
import { agentActor, startServer, testOwner, type TestServer } from "./launcher.js";

interface Discovery {
  instructions: string;
  supportedVersions: string[];
  resultType: string;
  cacheScope: string;
}

interface Schema {
  type?: string;
  properties?: Record<string, Schema>;
  required?: string[];
}

interface Tool {
  name: string;
  title: string;
  inputSchema: Schema;
  outputSchema?: Schema;
  annotations: { readOnlyHint: boolean; destructiveHint?: boolean };
}

interface Thing {
  id: string | number;
  title: string;
  created_by?: Actor;
  updated_by?: Actor;
}

let server: TestServer;
let client: MCPClient;
beforeAll(async () => {
  server = await startServer({ otherProjects: ["other"] });
  client = createClient(server.url, server.project);
  expect(await client.tool("list")).toEqual({ items: [] });
});
afterAll(async () => {
  await server?.stop();
});

// A POST to the server in the suite's project.
function send(body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return post(server.url, body, { ...projectHeaders(server.project), ...headers });
}

describe("MCP protocols", () => {
  test("2026-07-28 discovery carries the project, and no owner, for each requesting agent", async () => {
    for (const clientInfo of [
      { name: "claude-code", version: "suite-a" },
      { name: "pi", version: "suite-b" },
    ]) {
      const discovery = await client.request<Discovery>("server/discover", {}, clientInfo);
      expect(discovery.resultType).toBe("complete");
      expect(discovery.supportedVersions).toEqual(["2026-07-28", "2025-11-25"]);
      expect(discovery.cacheScope).toBe("private");
      const line = (label: string) =>
        discovery.instructions.split("\n").find((line) => line.trimStart().startsWith(`${label}:`));
      expect(line("project")?.split(":").slice(1).join(":").trim()).toBe(server.project);
      expect(line("owner")).toBeUndefined();
    }
  });

  test("tools/list names exactly the agent tools", async () => {
    const result = await client.request<{ tools: { name: string }[] }>("tools/list");
    expect(result.tools.map((tool) => tool.name).sort()).toEqual(
      [
        "show",
        "list",
        "tree",
        "ready",
        "prime",
        "create",
        "update",
        "close",
        "reopen",
        "move",
        "delete",
        "link",
        "unlink",
        "add_goal",
        "edit_goal",
        "remove_goal",
        "approve_goals",
        "reject_goal",
        "mark_goal_achieved",
        "mark_goal_unmet",
        "add_comment",
        "delete_comment",
        "claim",
        "release",
        "apply",
        "projects",
        "create_project",
      ].sort(),
    );
  });

  test("no input takes fields as a string, or a thing id as a string other than an apply $name", async () => {
    const { tools } = await client.request<{ tools: Tool[] }>("tools/list");
    const idKeys = new Set([
      "ids",
      "id",
      "targets",
      "source",
      "target",
      "parent",
      "reparent_notes_to",
    ]);
    const found: string[] = [];
    // Every schema node under a thing-id or fields key that admits a string.
    const walk = (node: unknown, path: string[], under: string | undefined) => {
      if (Array.isArray(node)) return node.forEach((item) => walk(item, path, under));
      if (typeof node !== "object" || node === null) return;
      const schema = node as Record<string, unknown>;
      const types = Array.isArray(schema.type) ? schema.type : [schema.type];
      const isRef = typeof schema.pattern === "string" && schema.pattern.startsWith("^\\$");
      if (under !== undefined && types.includes("string") && !isRef) {
        // fields lists names: its items are strings, the value itself isn't.
        if (!(under === "fields" && path.at(-1) === "items")) found.push(path.join("."));
      }
      for (const [key, value] of Object.entries(schema)) {
        if (key === "properties" && typeof value === "object" && value !== null) {
          for (const [name, child] of Object.entries(value)) {
            const tracked = idKeys.has(name) || name === "fields" ? name : undefined;
            walk(child, [...path, name], tracked ?? (name === "properties" ? undefined : under));
          }
        } else {
          walk(value, [...path, key], under);
        }
      }
    };
    for (const tool of tools) {
      walk(tool.inputSchema, [tool.name], undefined);
      const fields = tool.inputSchema.properties?.fields as Record<string, unknown> | undefined;
      if (fields !== undefined) expect(fields.type, tool.name).toBe("array");
    }
    expect(found).toEqual([]);
  });

  test("tools publish usable input and output schemas, titles and mutation annotations", async () => {
    const inputs: Record<string, { properties: string[]; required: string[] }> = {
      show: { properties: ["ids", "fields", "project"], required: ["ids"] },
      list: { properties: ["filter", "fields", "project"], required: [] },
      tree: { properties: ["ids", "depth", "fields", "project"], required: ["ids"] },
      ready: {
        properties: ["targets", "include_claimed", "fields", "token", "project"],
        required: [],
      },
      create: {
        properties: [
          "title",
          "body",
          "type",
          "subtype",
          "tags",
          "properties",
          "goals",
          "parent",
          "token",
          "project",
        ],
        required: ["title"],
      },
      update: {
        properties: [
          "id",
          "title",
          "body",
          "type",
          "subtype",
          "tags",
          "properties",
          "token",
          "project",
        ],
        required: ["id"],
      },
      close: {
        properties: ["id", "status", "message", "reparent_notes_to", "token", "project"],
        required: ["id", "status", "message"],
      },
      reopen: { properties: ["id", "message", "token", "project"], required: ["id"] },
      move: { properties: ["id", "parent", "token", "project"], required: ["id", "parent"] },
      delete: { properties: ["id", "token", "project"], required: ["id"] },
      link: {
        properties: ["source", "target", "type", "token", "project"],
        required: ["source", "target", "type"],
      },
      unlink: {
        properties: ["source", "target", "type", "token", "project"],
        required: ["source", "target", "type"],
      },
      add_goal: {
        properties: ["id", "outcome", "verification", "position", "token", "project"],
        required: ["id", "outcome", "verification"],
      },
      edit_goal: {
        properties: ["id", "goal", "outcome", "verification", "position", "token", "project"],
        required: ["id", "goal"],
      },
      remove_goal: { properties: ["id", "goal", "token", "project"], required: ["id", "goal"] },
      approve_goals: {
        properties: ["id", "goals", "reason", "token", "project"],
        required: ["id"],
      },
      reject_goal: {
        properties: ["id", "goal", "reason", "token", "project"],
        required: ["id", "goal", "reason"],
      },
      mark_goal_achieved: {
        properties: ["id", "goal", "evidence", "token", "project"],
        required: ["id", "goal", "evidence"],
      },
      mark_goal_unmet: {
        properties: ["id", "goal", "evidence", "token", "project"],
        required: ["id", "goal", "evidence"],
      },
      add_comment: { properties: ["id", "title", "body", "token", "project"], required: ["id"] },
      delete_comment: { properties: ["id", "token", "project"], required: ["id"] },
      apply: { properties: ["ops", "token", "project"], required: ["ops"] },
      claim: { properties: ["ids", "token", "project"], required: ["ids"] },
      release: { properties: ["ids", "token", "project"], required: ["ids"] },
      prime: { properties: ["topic"], required: ["topic"] },
      projects: { properties: [], required: [] },
      create_project: { properties: ["project"], required: ["project"] },
    };
    const readOnly = new Set(["show", "list", "tree", "prime", "projects"]);
    const destructive = new Set(["delete", "delete_comment", "remove_goal", "apply"]);
    const wrapped = new Set([
      "show",
      "list",
      "tree",
      "ready",
      "apply",
      "claim",
      "release",
      "projects",
    ]);
    const { tools } = await client.request<{ tools: Tool[] }>("tools/list");
    expect(tools.map((tool) => tool.name).sort()).toEqual(Object.keys(inputs).sort());
    for (const tool of tools) {
      expect(tool.title.trim(), tool.name).not.toBe("");
      expect(tool.annotations.readOnlyHint, tool.name).toBe(readOnly.has(tool.name));
      if (!readOnly.has(tool.name)) {
        expect(tool.annotations.destructiveHint, tool.name).toBe(destructive.has(tool.name));
      }
      expect(tool.inputSchema.type, tool.name).toBe("object");
      expect(Object.keys(tool.inputSchema.properties ?? {}).sort(), tool.name).toEqual(
        [...inputs[tool.name].properties].sort(),
      );
      expect([...(tool.inputSchema.required ?? [])].sort(), tool.name).toEqual(
        [...inputs[tool.name].required].sort(),
      );
      if (tool.name === "prime") continue;
      expect(tool.outputSchema?.type, tool.name).toBe("object");
      const properties = tool.outputSchema?.properties ?? {};
      if (wrapped.has(tool.name)) {
        expect(tool.outputSchema?.required, tool.name).toContain("items");
        expect(properties.items?.type, tool.name).toBe("array");
      } else {
        expect(properties, tool.name).not.toHaveProperty("items");
        expect(Object.keys(properties), tool.name).toEqual(
          expect.arrayContaining(
            tool.name === "link" || tool.name === "unlink"
              ? ["source_id", "target_id", "type"]
              : tool.name.endsWith("_comment")
                ? ["id", "thing_id", "body"]
                : tool.name === "create_project"
                  ? ["project", "created"]
                  : ["id"],
          ),
        );
      }
    }
  });

  test("stateless tool calls need no handshake and parse output and tool errors", async () => {
    const a = { name: "claude-code", version: "caller-a" };
    const b = { name: "pi", version: "caller-b" };
    const created = await client.write<Thing>("create", { title: "MCP protocol round trip" }, a);
    expect(created.created_by).toEqual(agentActor(a.name));
    const updated = await client.callTool<Thing>(
      "update",
      { id: created.id, title: "MCP protocol edited" },
      b,
    );
    expect(updated.isError).toBe(false);
    expect(updated.data?.title).toBe("MCP protocol edited");
    expect(JSON.parse(updated.text)).toEqual(updated.data);
    expect(updated.refusal).toBeUndefined();

    const refusal = await client.callTool("update", { id: created.id, status: "done" });
    expect(refusal.isError).toBe(true);
    expect(refusal.data).toBeUndefined();
    expect(refusal.refusal).toMatchObject({ code: "validation" });
    const shown = await client.tool<{ items: Thing[] }>("show", { ids: [created.id] });
    expect(shown.items[0].title).toBe("MCP protocol edited");
    expect(shown.items[0].updated_by).toEqual(agentActor(b.name));
    const topic = await client.tool<string>("prime", { topic: "reference" });
    expect(typeof topic).toBe("string");
    expect(topic.length).toBeGreaterThan(0);
  });

  test("2025-11-25 initialize opens a session that accepts a tool call", async () => {
    const clientInfo = { name: "pi", version: "legacy-suite" };
    const initialized = await send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo },
    });
    expect(initialized.status).toBe(200);
    const init = (await initialized.json()) as {
      error?: unknown;
      result: { protocolVersion: string; instructions: string };
    };
    expect(init.error).toBeUndefined();
    expect(init.result.protocolVersion).toBe("2025-11-25");
    const session = initialized.headers.get("Mcp-Session-Id");
    expect(session).toBeTruthy();
    const headers = { "MCP-Protocol-Version": "2025-11-25", "Mcp-Session-Id": session! };
    try {
      const notification = await send(
        { jsonrpc: "2.0", method: "notifications/initialized" },
        headers,
      );
      expect(notification.status).toBe(202);
      await notification.text();
      const discovery = await client.request<Discovery>("server/discover", {}, clientInfo);
      expect(init.result.instructions).toBe(discovery.instructions);
      const called = await send(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "create", arguments: { title: "MCP legacy round trip" } },
        },
        headers,
      );
      expect(called.status).toBe(200);
      const call = (await called.json()) as {
        error?: unknown;
        result: { isError?: boolean; content: { text: string }[] };
      };
      expect(call.error).toBeUndefined();
      expect(call.result.isError ?? false).toBe(false);
      const thing = JSON.parse(call.result.content[0].text) as Thing;
      expect(thing.title).toBe("MCP legacy round trip");
      const shown = await client.tool<{ items: Thing[] }>("show", { ids: [thing.id] });
      expect(shown.items[0].title).toBe(thing.title);
      expect(shown.items[0].created_by).toEqual(agentActor(clientInfo.name));
    } finally {
      const deleted = await fetch(server.url, {
        method: "DELETE",
        headers: { ...projectHeaders(server.project), ...headers },
        signal: AbortSignal.timeout(10_000),
      });
      // The server doesn't let a client end its session, which 2025-11-25 allows.
      expect(deleted.status).toBe(405);
      await deleted.text();
    }
  });

  test("unsupported protocol versions and a sessionless request without a version header are refused", async () => {
    const list = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/list", params: {} });
    const status = async (response: Response) => {
      await response.text();
      return response.status;
    };

    // An initialize naming another version is answered with 2025-11-25, so
    // the client sees the server doesn't speak it.
    const initialized = await send({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "old", version: "1" },
      },
    });
    expect(initialized.status).toBe(200);
    const init = (await initialized.json()) as { result: { protocolVersion: string } };
    expect(init.result.protocolVersion).toBe("2025-11-25");

    const unsupported = await send(
      { ...list(1), params: { _meta: meta("2027-01-01") } },
      { "MCP-Protocol-Version": "2027-01-01", "Mcp-Method": "tools/list" },
    );
    expect(unsupported.status).toBe(400);
    const refusal = (await unsupported.json()) as {
      error: { code: number; message: string; data: unknown };
    };
    expect(refusal.error.code).toBe(-32022);
    expect(refusal.error.message).toContain("2027-01-01");
    expect(refusal.error.data).toEqual({
      supported: ["2026-07-28", "2025-11-25"],
      requested: "2027-01-01",
    });

    expect(await status(await send(list(2))), "no version header").toBe(400);
    const session = await initializeLegacy({ name: "pi", version: "refusals" });
    // A session's request without the header is read as the version its
    // initialize negotiated, as the spec allows.
    expect(
      await status(await send(list(3), { "Mcp-Session-Id": session })),
      "a session without the version header",
    ).toBe(200);
    expect(
      await status(
        await send(list(4), {
          "MCP-Protocol-Version": "2025-06-18",
          "Mcp-Session-Id": session,
        }),
      ),
      "a session naming another version",
    ).toBe(400);
    expect(
      await status(await send(list(5), { "MCP-Protocol-Version": "2025-11-25" })),
      "2025-11-25 without a session",
    ).toBe(400);
    expect(
      await status(
        await send(list(6), {
          "MCP-Protocol-Version": "2025-11-25",
          "Mcp-Session-Id": "no-such-session",
        }),
      ),
      "a session this server never opened",
    ).toBe(404);

    // 2026-07-28 needs headers that match the request and its _meta.
    const mismatched = async (
      body: Record<string, unknown>,
      headers: Record<string, string>,
    ): Promise<number> => {
      const response = await send(body, {
        "MCP-Protocol-Version": "2026-07-28",
        ...headers,
      });
      expect(response.status).toBe(400);
      return ((await response.json()) as { error: { code: number } }).error.code;
    };
    const call = {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "list", arguments: {}, _meta: meta("2026-07-28") },
    };
    expect(await mismatched(call, { "Mcp-Method": "tools/call" }), "no Mcp-Name").toBe(-32020);
    expect(await mismatched({ ...list(8), params: { _meta: meta("2026-07-28") } }, {})).toBe(
      -32020,
    );
    expect(
      await mismatched(
        { ...list(9), params: { _meta: meta("2025-11-25") } },
        {
          "Mcp-Method": "tools/list",
        },
      ),
      "_meta naming another version than the header",
    ).toBe(-32020);
    expect(await mismatched(list(10), { "Mcp-Method": "tools/list" }), "no _meta").toBe(-32602);
  });

  test("a 2025-11-25 session belongs to the project that opened it", async () => {
    const session = await initializeLegacy({ name: "pi", version: "per-project" });
    const headers = { "MCP-Protocol-Version": "2025-11-25", "Mcp-Session-Id": session };
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
    const elsewhere = await send(list, { ...headers, ...projectHeaders(server.projects[1]) });
    await elsewhere.text();
    expect(elsewhere.status).toBe(404);
    const here = await send(list, headers);
    await here.text();
    expect(here.status).toBe(200);
  });

  test("a call without clientInfo is recorded as the store owner, with no agent", async () => {
    const { "io.modelcontextprotocol/clientInfo": _, ...withoutClient } = meta("2026-07-28");
    const response = await send(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "create",
          arguments: { title: "from no client" },
          _meta: withoutClient,
        },
      },
      { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": "create" },
    );
    expect(response.status).toBe(200);
    const { result } = (await response.json()) as { result: { structuredContent: Thing } };
    const shown = await client.tool<{ items: Thing[] }>("show", {
      ids: [result.structuredContent.id],
    });
    expect(shown.items[0].created_by).toEqual({ user: testOwner });
    expect(shown.items[0].updated_by).toEqual({ user: testOwner });
  });
});

// The _meta a 2026-07-28 request carries, naming the version it speaks.
function meta(version: string) {
  return {
    "io.modelcontextprotocol/protocolVersion": version,
    "io.modelcontextprotocol/clientInfo": { name: "protocol-suite", version: "1" },
    "io.modelcontextprotocol/clientCapabilities": {},
  };
}

// Opens a 2025-11-25 session as a client does: initialize, then the
// initialized notification on the session it returned.
async function initializeLegacy(clientInfo: { name: string; version: string }): Promise<string> {
  const initialized = await send({
    jsonrpc: "2.0",
    id: 0,
    method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo },
  });
  expect(initialized.status).toBe(200);
  await initialized.text();
  const session = initialized.headers.get("Mcp-Session-Id");
  expect(session).toBeTruthy();
  const notified = await send(
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { "MCP-Protocol-Version": "2025-11-25", "Mcp-Session-Id": session! },
  );
  await notified.text();
  expect(notified.status).toBe(202);
  return session!;
}
