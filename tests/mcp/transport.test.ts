import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  createClient,
  HTTPError,
  post,
  projectHeaders,
  protocolVersion,
  type MCPClient,
} from "./client.js";
import { exampleHost } from "./example.js";
import { hosted } from "./hosted.js";
import { startServer, type TestServer } from "./launcher.js";

let server: TestServer;
let client: MCPClient;
beforeAll(async () => {
  server = await startServer({ otherProjects: ["other", "team/app"] });
  client = createClient(server.url, server.project);
  expect(await client.tool("list")).toEqual({ items: [] });
});
afterAll(async () => {
  await server?.stop();
});

// The database files in the store, which a project has once it exists. A
// hosted store has no files: its projects with a database are those the
// dashboard lists, named here as their files would be.
async function databases(): Promise<string[]> {
  if (hosted) {
    const response = await fetch(new URL("/_/projects", server.url));
    const { projects } = (await response.json()) as { projects: { project: string }[] };
    return projects.map(({ project }) => `${project.replaceAll("/", "+")}.db`).sort();
  }
  const names = await readdir(join(server.store, "projects"));
  return names.filter((name) => name.endsWith(".db")).sort();
}

async function instructions(project: string | undefined): Promise<string> {
  const discovery = await createClient(server.url, project).request<{ instructions: string }>(
    "server/discover",
  );
  return discovery.instructions;
}

function projectLine(text: string): string | undefined {
  return text
    .split("\n")
    .find((line) => line.trimStart().startsWith("project:"))
    ?.split(":")
    .slice(1)
    .join(":")
    .trim();
}

describe("MCP routing and write guards", () => {
  if (exampleHost !== undefined) {
    test("the linked host serves the built dashboard", async () => {
      const page = await fetch(new URL(`/${server.project}/`, server.url));
      expect(page.status).toBe(200);
      const script = (await page.text()).match(/src="([^"]+\.js)"/)?.[1];
      expect(script).toBeDefined();
      const asset = await fetch(new URL(script!, server.url));
      expect(asset.status).toBe(200);
      expect(asset.headers.get("content-type")).toContain("javascript");
      await asset.body?.cancel();
    });
  }

  test("a request naming no project gets only prime, which says to set THINGS_PROJECT", async () => {
    const before = await databases();
    const none = createClient(server.url, undefined);
    expect(await instructions(undefined)).toContain("THINGS_PROJECT");
    const { tools } = await none.request<{ tools: { name: string }[] }>("tools/list");
    expect(tools.map((tool) => tool.name)).toEqual(["prime"]);
    const primed = await none.tool<string>("prime", { topic: "planning" });
    expect(primed).toContain("THINGS_PROJECT");
    expect(await databases()).toEqual(before);
  });

  test("a new project reads as empty and is created by its first write, which says so", async () => {
    const project = "scratch/fresh";
    const fresh = createClient(server.url, project);
    const before = await databases();

    expect(projectLine(await instructions(project))).toMatch(/^scratch\/fresh \(new\b/);
    expect(await fresh.tool("list")).toEqual({ items: [] });
    expect(await fresh.tool("ready")).toEqual({ items: [] });
    // A token makes ready renew claims, but it still creates no project.
    expect(await fresh.tool("ready", { token: "claim_11w0m3hdxr3s87bx371hdyyn1g" })).toEqual({
      items: [],
    });
    const missing = await fresh.callTool("show", { ids: [1] });
    expect(missing.refusal).toMatchObject({ code: "not_found" });
    const refused = await fresh.callTool("update", { id: 1, title: "nothing to update" });
    expect(refused.isError).toBe(true);
    expect(await databases()).toEqual(before);

    const created = await fresh.tool<{ id: number; created_project?: string }>("create", {
      title: "in the fresh project",
    });
    expect(created.created_project).toBe(project);
    expect(await databases()).toEqual([...before, "scratch+fresh.db"].sort());
    const second = await fresh.tool<{ created_project?: string }>("create", { title: "second" });
    expect(second).not.toHaveProperty("created_project");

    expect(projectLine(await instructions(project))).toBe(project);
    const listed = await fresh.tool<{ items: { title: string }[] }>("list");
    expect(listed.items.map((thing) => thing.title).sort()).toEqual(
      ["in the fresh project", "second"].sort(),
    );
    const original = await client.tool<{ items: { title: string }[] }>("list");
    expect(original.items.some((thing) => thing.title === "in the fresh project")).toBe(false);
  });

  test("a slash-named project serves its own things", async () => {
    const [, other, app] = server.projects as [string, string, string];
    expect(projectLine(await instructions(app))).toBe(app);
    await createClient(server.url, app).tool("create", { title: "in team/app" });
    const listed = await createClient(server.url, app).tool<{ items: { title: string }[] }>("list");
    expect(listed.items.map((thing) => thing.title)).toEqual(["in team/app"]);
    const elsewhere = await createClient(server.url, other).tool<{ items: unknown[] }>("list");
    expect(elsewhere.items).toEqual([]);
  });

  test.each([
    ["the reserved name", "_"],
    ["a name with a space", "two words"],
    ["a name with an empty segment", "a//b"],
  ])("%s is a 400 naming the rule and creates no project", async (_label, project) => {
    const before = await databases();
    const response = await post(
      server.url,
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      projectHeaders(project),
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { code: string; error: string };
    expect(body.code).toBe("validation");
    expect(body.error).toContain(project);
    expect(await databases()).toEqual(before);
  });

  test("a GET names a project without creating it", async () => {
    const before = await databases();
    const response = await fetch(server.url, {
      headers: { Accept: "text/event-stream", ...projectHeaders("browsed") },
      signal: AbortSignal.timeout(10_000),
    });
    await response.text();
    expect(response.status).toBe(405);
    expect(await databases()).toEqual(before);
  });

  const refusedWrites: {
    label: string;
    headers: Record<string, string>;
    status: number;
    code: string;
  }[] = [
    {
      label: "cross-site fetch",
      headers: { Origin: "https://untrusted.example", "Sec-Fetch-Site": "cross-site" },
      status: 403,
      code: "cross_origin",
    },
    {
      label: "Origin-only browser",
      headers: { Origin: "https://untrusted.example" },
      status: 403,
      code: "cross_origin",
    },
    {
      label: "non-JSON body",
      headers: { "Content-Type": "text/plain" },
      status: 415,
      code: "unsupported_media_type",
    },
  ];
  test.each(refusedWrites)(
    "$label write is refused without creating a thing",
    async ({ label, headers, status, code }) => {
      const title = `MCP refused transport ${label}`;
      const response = await post(
        server.url,
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "create",
            arguments: { title },
            _meta: {
              "io.modelcontextprotocol/protocolVersion": protocolVersion,
              "io.modelcontextprotocol/clientInfo": { name: "pi", version: "guard-suite" },
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        },
        {
          ...projectHeaders(server.project),
          "MCP-Protocol-Version": protocolVersion,
          "Mcp-Method": "tools/call",
          "Mcp-Name": "create",
          ...headers,
        },
      );
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ code });
      const listed = await client.tool<{ items: { title: string }[] }>("list");
      expect(listed.items.some((thing) => thing.title === title)).toBe(false);
    },
  );

  test("transport errors remain distinct from tool errors", async () => {
    await expect(createClient(server.url, "_").callTool("list")).rejects.toBeInstanceOf(HTTPError);
  });
});
