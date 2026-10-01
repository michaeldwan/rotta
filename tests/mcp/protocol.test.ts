import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createClient, post, type MCPClient } from "./client.js";
import { startServer, type TestServer } from "./launcher.js";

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
  created_by: string;
  updated_by: string;
}

let server: TestServer;
let client: MCPClient;
beforeAll(async () => {
  server = await startServer({ otherProjects: ["other"] });
  client = createClient(server.url);
  expect(await client.tool("list")).toEqual({ items: [] });
});
afterAll(async () => {
  await server?.stop();
});

describe("MCP protocols", () => {
  test("2026-07-28 discovery carries owner and project for each requesting agent", async () => {
    for (const clientInfo of [
      { name: "claude-code", version: "suite-a" },
      { name: "pi", version: "suite-b" },
    ]) {
      const discovery = await client.request<Discovery>("server/discover", {}, clientInfo);
      expect(discovery.resultType).toBe("complete");
      expect(discovery.supportedVersions).toEqual(["2026-07-28", "2025-11-25"]);
      expect(discovery.cacheScope).toBe("private");
      for (const [label, value] of Object.entries({
        owner: server.owner,
        project: server.project,
      })) {
        const line = discovery.instructions
          .split("\n")
          .find((line) => line.trimStart().startsWith(`${label}:`));
        expect(line?.split(":").slice(1).join(":").trim()).toBe(value);
      }
    }
  });

  test("tools/list names exactly the 14 agent tools", async () => {
    const result = await client.request<{ tools: { name: string }[] }>("tools/list");
    expect(result.tools.map((tool) => tool.name).sort()).toEqual(
      [
        "show",
        "list",
        "tree",
        "ready",
        "new",
        "comment",
        "update",
        "link",
        "unlink",
        "delete",
        "apply",
        "claim",
        "release",
        "prime",
      ].sort(),
    );
  });

  test("tools publish usable input and output schemas, titles and mutation annotations", async () => {
    const inputs: Record<string, { properties: string[]; required: string[] }> = {
      new: {
        properties: [
          "title",
          "body",
          "type",
          "status",
          "subtype",
          "tags",
          "properties",
          "goals",
          "message",
          "fields",
        ],
        required: ["title"],
      },
      comment: { properties: ["id", "title", "body", "fields"], required: ["id"] },
      show: { properties: ["ids", "fields"], required: ["ids"] },
      list: { properties: ["filter", "fields"], required: [] },
      tree: { properties: ["ids", "depth", "fields"], required: ["ids"] },
      ready: { properties: ["targets", "include_claimed", "fields"], required: [] },
      update: {
        properties: [
          "id",
          "title",
          "body",
          "type",
          "status",
          "subtype",
          "tags",
          "properties",
          "goals",
          "comments",
          "message",
          "reparent_to",
          "reparent_notes_to",
          "fields",
        ],
        required: ["id"],
      },
      link: {
        properties: ["source", "target", "type", "fields"],
        required: ["source", "target", "type"],
      },
      unlink: {
        properties: ["source", "target", "type", "fields"],
        required: ["source", "target", "type"],
      },
      delete: { properties: ["id", "fields"], required: ["id"] },
      apply: { properties: ["ops", "fields"], required: ["ops"] },
      claim: { properties: ["ids", "token"], required: ["ids"] },
      release: { properties: ["ids", "token"], required: ["ids"] },
      prime: { properties: ["topic"], required: ["topic"] },
    };
    const readOnly = new Set(["show", "list", "tree", "ready", "prime"]);
    const destructive = new Set(["delete", "apply"]);
    const wrapped = new Set(["show", "list", "tree", "ready", "apply", "claim", "release"]);
    const { tools } = await client.request<{ tools: Tool[] }>("tools/list");
    expect(tools.map((tool) => tool.name).sort()).toEqual(Object.keys(inputs).sort());
    for (const tool of tools) {
      expect(tool.title.trim(), tool.name).not.toBe("");
      expect(tool.annotations.readOnlyHint, tool.name).toBe(readOnly.has(tool.name));
      if (!readOnly.has(tool.name)) {
        expect(tool.annotations.destructiveHint, tool.name).toBe(destructive.has(tool.name));
      }
      expect(tool.inputSchema.type, tool.name).toBe("object");
      expect(Object.keys(tool.inputSchema.properties ?? {}), tool.name).toEqual(
        expect.arrayContaining(inputs[tool.name].properties),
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
              : ["id"],
          ),
        );
      }
    }
  });

  test("stateless tool calls need no handshake and parse output and tool errors", async () => {
    const a = { name: "claude-code", version: "caller-a" };
    const b = { name: "pi", version: "caller-b" };
    const created = await client.tool<Thing>(
      "new",
      { title: "MCP protocol round trip", fields: "all" },
      a,
    );
    expect(created.created_by).toBe(`${a.name}/${a.version}`);
    const updated = await client.callTool<Thing>(
      "update",
      { id: created.id, title: "MCP protocol edited", fields: "all" },
      b,
    );
    expect(updated.isError).toBe(false);
    expect(updated.data?.updated_by).toBe(`${b.name}/${b.version}`);
    expect(JSON.parse(updated.text)).toEqual(updated.data);
    expect(updated.errors).toEqual([]);

    const refusal = await client.callTool("update", { id: created.id, status: "done" });
    expect(refusal.isError).toBe(true);
    expect(refusal.data).toBeUndefined();
    expect(refusal.errors).toEqual([expect.objectContaining({ code: "validation" })]);
    const shown = await client.tool<{ items: Thing[] }>("show", { ids: [created.id] });
    expect(shown.items[0].title).toBe("MCP protocol edited");
    const topic = await client.tool<string>("prime", { topic: "reference" });
    expect(typeof topic).toBe("string");
    expect(topic.length).toBeGreaterThan(0);
  });

  test("2025-11-25 initialize opens a session that accepts a tool call", async () => {
    const clientInfo = { name: "pi", version: "legacy-suite" };
    const initialized = await post(server.url, {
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
      const notification = await post(
        server.url,
        { jsonrpc: "2.0", method: "notifications/initialized" },
        headers,
      );
      expect(notification.status).toBe(202);
      await notification.text();
      const discovery = await client.request<Discovery>("server/discover", {}, clientInfo);
      expect(init.result.instructions).toBe(discovery.instructions);
      const called = await post(
        server.url,
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "new", arguments: { title: "MCP legacy round trip", fields: "all" } },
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
      expect(thing.created_by).toBe(`${clientInfo.name}/${clientInfo.version}`);
      const shown = await client.tool<{ items: Thing[] }>("show", { ids: [thing.id] });
      expect(shown.items[0].title).toBe(thing.title);
    } finally {
      const deleted = await fetch(server.url, {
        method: "DELETE",
        headers,
        signal: AbortSignal.timeout(10_000),
      });
      // The server doesn't let a client end its session, which 2025-11-25 allows.
      expect(deleted.status).toBe(405);
      await deleted.text();
    }
  });

  test("unsupported protocol versions and a missing version header are refused", async () => {
    const list = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/list", params: {} });
    const status = async (response: Response) => {
      await response.text();
      return response.status;
    };

    // An initialize naming another version is answered with 2025-11-25, so
    // the client sees the server doesn't speak it.
    const initialized = await post(server.url, {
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

    const unsupported = await post(
      server.url,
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

    expect(await status(await post(server.url, list(2))), "no version header").toBe(400);
    const session = await initializeLegacy({ name: "pi", version: "refusals" });
    expect(
      await status(await post(server.url, list(3), { "Mcp-Session-Id": session })),
      "a session without the version header",
    ).toBe(400);
    expect(
      await status(
        await post(server.url, list(4), {
          "MCP-Protocol-Version": "2025-06-18",
          "Mcp-Session-Id": session,
        }),
      ),
      "a session naming another version",
    ).toBe(400);
    expect(
      await status(await post(server.url, list(5), { "MCP-Protocol-Version": "2025-11-25" })),
      "2025-11-25 without a session",
    ).toBe(400);
    expect(
      await status(
        await post(server.url, list(6), {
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
      const response = await post(server.url, body, {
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
    const other = server.url.replace(`/${server.project}/mcp`, "/other/mcp");
    expect(other).not.toBe(server.url);

    const elsewhere = await post(other, list, headers);
    await elsewhere.text();
    expect(elsewhere.status).toBe(404);
    const here = await post(server.url, list, headers);
    await here.text();
    expect(here.status).toBe(200);
  });

  test("a call without clientInfo is recorded as unknown", async () => {
    const { "io.modelcontextprotocol/clientInfo": _, ...withoutClient } = meta("2026-07-28");
    const response = await post(
      server.url,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "new",
          arguments: { title: "from no client", fields: "all" },
          _meta: withoutClient,
        },
      },
      { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": "new" },
    );
    expect(response.status).toBe(200);
    const { result } = (await response.json()) as { result: { structuredContent: Thing } };
    expect(result.structuredContent.created_by).toBe("unknown");
    expect(result.structuredContent.updated_by).toBe("unknown");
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
  const initialized = await post(server.url, {
    jsonrpc: "2.0",
    id: 0,
    method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo },
  });
  expect(initialized.status).toBe(200);
  await initialized.text();
  const session = initialized.headers.get("Mcp-Session-Id");
  expect(session).toBeTruthy();
  const notified = await post(
    server.url,
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { "MCP-Protocol-Version": "2025-11-25", "Mcp-Session-Id": session! },
  );
  await notified.text();
  expect(notified.status).toBe(202);
  return session!;
}
