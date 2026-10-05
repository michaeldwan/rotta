import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { createClient } from "./client.js";
import { hosted } from "./hosted.js";
import { addAlias, removeAlias, startServer, type TestServer } from "./launcher.js";

// A project's aliases, added to the store's directory beside the running
// server: each reaches its project over MCP and the dashboard, in any case,
// and they answer by the project's own name.

let server: TestServer;
beforeAll(async () => {
  server = await startServer({ otherProjects: ["other"] });
});
afterAll(async () => {
  await server?.stop();
});

async function databases(): Promise<string[]> {
  const names = await readdir(join(server.store, "projects"));
  return names.filter((name) => name.endsWith(".db")).sort();
}

async function projectLine(project: string): Promise<string | undefined> {
  const { instructions } = await createClient(server.url, project).request<{
    instructions: string;
  }>("server/discover");
  return instructions
    .split("\n")
    .find((line) => line.trimStart().startsWith("project:"))
    ?.split(":")
    .slice(1)
    .join(":")
    .trim();
}

async function titles(project: string): Promise<string[]> {
  const listed = await createClient(server.url, project).tool<{ items: { title: string }[] }>(
    "list",
  );
  return listed.items.map((thing) => thing.title).sort();
}

const dashboard = (path: string) =>
  fetch(new URL(path, server.url), { redirect: "manual", signal: AbortSignal.timeout(10_000) });

// Aliases are added to the store's directory.db, which a hosted store has
// none of; the hosted server has no way to add one yet.
describe.skipIf(hosted)("project aliases", () => {
  test("an alias reaches its project, which answers by its own name", async () => {
    addAlias(server, server.project, "t");
    const before = await databases();
    await createClient(server.url, server.project).tool("create", { title: "by name" });

    const alias = createClient(server.url, "t");
    expect(await projectLine("t")).toBe(server.project);
    const created = await alias.tool<{ created_project?: string }>("create", {
      title: "through the alias",
    });
    expect(created).not.toHaveProperty("created_project");
    expect(await titles("t")).toEqual(["by name", "through the alias"]);
    expect(await titles(server.project)).toEqual(["by name", "through the alias"]);
    expect(await databases()).toEqual(before);
  });

  test("an alias added or removed while the server runs is seen on the next request", async () => {
    await createClient(server.url, "other").tool("create", { title: "in other" });
    expect(await projectLine("later")).toMatch(/^later \(new\b/);
    expect(await titles("later")).toEqual([]);

    addAlias(server, "other", "later");
    expect(await projectLine("later")).toBe("other");
    expect(await titles("later")).toEqual(["in other"]);

    removeAlias(server, "later");
    expect(await projectLine("later")).toMatch(/^later \(new\b/);
    expect(await titles("later")).toEqual([]);
  });

  test("a project's name or alias in another case reaches the project, by its own name", async () => {
    addAlias(server, "other", "oth");
    const before = await databases();
    for (const name of ["OTHER", "Other", "OTH"]) {
      expect(await projectLine(name), name).toBe("other");
    }
    const created = await createClient(server.url, "OTH").tool<{ created_project?: string }>(
      "create",
      { title: "in another case" },
    );
    expect(created).not.toHaveProperty("created_project");
    expect(await titles("OTHER")).toContain("in another case");
    expect(await titles("other")).toContain("in another case");
    expect(await databases()).toEqual(before);
  });

  test("the dashboard redirects an alias's paths, and a name in another case, to the project's own", async () => {
    addAlias(server, "other", "o/ther");
    for (const [path, location] of [
      ["/o/ther/", "/other/"],
      ["/o/ther/-/1?x=y", "/other/-/1?x=y"],
      ["/o/ther/-/api/meta", "/other/-/api/meta"],
    ]) {
      const response = await dashboard(path);
      expect(response.status, path).toBe(307);
      expect(response.headers.get("location"), path).toBe(location);
    }
    const inCase = await dashboard("/OTHER/-/api/meta");
    expect(inCase.status).toBe(307);
    expect(inCase.headers.get("location")).toBe("/other/-/api/meta");
    const meta = (await (await dashboard("/other/-/api/meta")).json()) as { project: string };
    expect(meta.project).toBe("other");
  });

  test("the dashboard lists every project with its aliases, a new one from its first write", async () => {
    addAlias(server, "other", "listed");
    const listed = async () => {
      const response = await dashboard("/_/projects");
      const { projects } = (await response.json()) as {
        projects: { project: string; aliases: string[] }[];
      };
      return new Map(projects.map((project) => [project.project, project.aliases]));
    };
    const before = await listed();
    expect([...before.keys()]).toEqual(expect.arrayContaining([server.project, "other"]));
    expect(before.get("other")).toContain("listed");
    expect(before.has("brand/new")).toBe(false);

    await createClient(server.url, "brand/new").tool("create", { title: "first" });
    expect((await listed()).get("brand/new")).toEqual([]);
  });
});
