import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  createClient,
  HTTPError,
  post,
  projectHeaders,
  protocolVersion,
  type MCPClient,
} from "./client.js";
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

/** The projects that have a database, as listed by the Worker. */
async function projectsWithDatabases(): Promise<string[]> {
  const response = await fetch(new URL("/_/projects", server.url));
  const { projects } = (await response.json()) as { projects: { project: string }[] };
  return projects.map(({ project }) => project).sort();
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
  test("a request naming no project lists every tool and serves prime, projects and create_project", async () => {
    const before = await projectsWithDatabases();
    const none = createClient(server.url, undefined);
    const text = await instructions(undefined);
    expect(projectLine(text)).toMatch(/^none\./);
    expect(text).toContain("rotta identify");
    const listed = await none.request<{ tools: { name: string }[] }>("tools/list");
    const listedHere = await client.request<{ tools: { name: string }[] }>("tools/list");
    expect(listed.tools.map((tool) => tool.name).sort()).toEqual(
      listedHere.tools.map((tool) => tool.name).sort(),
    );
    expect(await none.tool<string>("prime", { topic: "planning" })).toContain("PLANNING");
    const projects = await none.tool<{ items: { name: string; aliases: string[] }[] }>("projects");
    expect(projects.items.map((project) => project.name).sort()).toEqual(before);

    const refused = await none.callTool("list");
    expect(refused.refusal).toMatchObject({ code: "no_project" });
    expect(refused.refusal?.message).toContain("rotta identify");
    // The server reads a call's project from the header; the relay sends the argument as one.
    const argument = await none.callTool("list", { project: server.project });
    expect(argument.refusal).toMatchObject({ code: "no_project" });
    expect(argument.refusal?.message).toContain("X-Rotta-Project");
    expect(await projectsWithDatabases()).toEqual(before);
  });

  test("a project the server lacks is refused with the existing ones, and only create_project creates it", async () => {
    const project = "scratch/fresh";
    const fresh = createClient(server.url, project);
    const before = await projectsWithDatabases();

    expect(projectLine(await instructions(project))).toBe(`${project} (unknown)`);
    for (const [name, args] of [
      ["list", {}],
      ["ready", { token: "claim_11w0m3hdxr3s87bx371hdyyn1g" }],
      ["create", { title: "a typo's first write" }],
      ["apply", { ops: [{ op: "create", title: "nor in a batch" }] }],
    ] as const) {
      const refused = await fresh.callTool(name, args);
      expect(refused.refusal, name).toMatchObject({
        code: "unknown_project",
        project,
        existing: before,
      });
      expect(refused.refusal?.message, name).toContain("create_project");
    }
    expect(await projectsWithDatabases()).toEqual(before);

    expect(await fresh.tool("create_project", { project })).toEqual({ project, created: true });
    expect(await projectsWithDatabases()).toEqual([...before, project].sort());
    expect(projectLine(await instructions(project))).toBe(project);
    expect(await fresh.tool("list")).toEqual({ items: [] });
    const created = await fresh.tool<Record<string, unknown>>("create", {
      title: "in the fresh project",
    });
    expect(created).not.toHaveProperty("created_project");
    // Creating it again, by another case, changes nothing.
    expect(await client.tool("create_project", { project: "SCRATCH/FRESH" })).toEqual({
      project,
      created: false,
    });
    const listed = await fresh.tool<{ items: { title: string }[] }>("list");
    expect(listed.items.map((thing) => thing.title)).toEqual(["in the fresh project"]);
    const original = await client.tool<{ items: { title: string }[] }>("list");
    expect(original.items.some((thing) => thing.title === "in the fresh project")).toBe(false);
  });

  test("a project argument must name the request's project", async () => {
    const [, other] = server.projects as [string, string, string];
    const named = await client.tool<{ id: number }>("create", {
      title: "named by argument",
      project: server.project,
    });
    expect(
      await client.tool("show", { ids: [named.id], fields: ["title"], project: server.project }),
    ).toEqual({ items: [{ title: "named by argument" }] });
    const refused = await client.callTool("create", { title: "elsewhere", project: other });
    expect(refused.refusal).toMatchObject({ code: "validation" });
    expect(refused.refusal?.message).toMatch(/^project: .*X-Rotta-Project/);
    const elsewhere = await createClient(server.url, other).tool<{ items: unknown[] }>("list");
    expect(elsewhere.items).toEqual([]);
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
    const before = await projectsWithDatabases();
    const response = await post(
      server.url,
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      projectHeaders(project),
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { code: string; error: string };
    expect(body.code).toBe("validation");
    expect(body.error).toContain(project);
    expect(await projectsWithDatabases()).toEqual(before);
  });

  test("a GET names a project without creating it", async () => {
    const before = await projectsWithDatabases();
    const response = await fetch(server.url, {
      headers: { Accept: "text/event-stream", ...projectHeaders("browsed") },
      signal: AbortSignal.timeout(10_000),
    });
    await response.text();
    expect(response.status).toBe(405);
    expect(await projectsWithDatabases()).toEqual(before);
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
