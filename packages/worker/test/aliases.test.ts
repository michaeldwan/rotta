import { Directory } from "@things/core";
import { describe, expect, it } from "vitest";
import { listed, mcp, onDirectory, request, tool, toolResult } from "./helpers.ts";

const user = "alias-reader@example.com";
const call = <T>(project: string, name: string, args: unknown) =>
  tool(user, project, name, args).then(toolResult<T>);
const addAlias = (project: string, alias: string) =>
  onDirectory(Directory.addAlias(project, alias));
const projectNames = async () => (await listed(user)).map(({ project }) => project);

async function projectLine(project: string): Promise<string | undefined> {
  const response = await mcp(user, project, "server/discover");
  expect(response.status).toBe(200);
  const { result } = (await response.json()) as { result: { instructions: string } };
  return result.instructions
    .split("\n")
    .find((line) => line.trimStart().startsWith("project:"))
    ?.trimStart()
    .slice("project:".length)
    .trim();
}

async function titles(project: string): Promise<string[]> {
  const { items } = await call<{ items: Array<{ title: string }> }>(project, "list", {});
  return items.map(({ title }) => title).sort();
}

const dashboard = (path: string) => request("GET", path, user);

describe("project aliases", () => {
  it("an alias reaches its project, which answers by its own name", async () => {
    await call("aliased", "create", { title: "by name" });
    await addAlias("aliased", "t");
    const before = await projectNames();

    expect(await projectLine("t")).toBe("aliased");
    const created = await call<{ created_project?: string }>("t", "create", {
      title: "through the alias",
    });
    expect(created).not.toHaveProperty("created_project");
    expect(await titles("t")).toEqual(["by name", "through the alias"]);
    expect(await titles("aliased")).toEqual(["by name", "through the alias"]);
    expect(await projectNames()).toEqual(before);
  });

  it("an alias added or removed while the server runs is seen on the next request", async () => {
    await call("other", "create", { title: "in other" });
    expect(await projectLine("later")).toMatch(/^later \(new\b/);
    expect(await titles("later")).toEqual([]);

    await addAlias("other", "later");
    expect(await projectLine("later")).toBe("other");
    expect(await titles("later")).toEqual(["in other"]);

    await onDirectory(Directory.removeAlias("later"));
    expect(await projectLine("later")).toMatch(/^later \(new\b/);
    expect(await titles("later")).toEqual([]);
  });

  it("a project's name or alias in another case reaches the project, by its own name", async () => {
    await call("canonical", "create", { title: "canonical" });
    await addAlias("canonical", "oth");
    const before = await projectNames();
    for (const name of ["CANONICAL", "Canonical", "OTH"]) {
      expect(await projectLine(name), name).toBe("canonical");
    }
    const created = await call<{ created_project?: string }>("OTH", "create", {
      title: "in another case",
    });
    expect(created).not.toHaveProperty("created_project");
    expect(await titles("CANONICAL")).toContain("in another case");
    expect(await titles("canonical")).toContain("in another case");
    expect(await projectNames()).toEqual(before);
  });

  it("the dashboard redirects an alias's paths, and a name in another case, to the project's own", async () => {
    await call("redirect-target", "create", { title: "dashboard target" });
    await addAlias("redirect-target", "o/ther");
    for (const [path, location] of [
      ["/o/ther/", "/redirect-target/"],
      ["/o/ther/-/1?x=y", "/redirect-target/-/1?x=y"],
      ["/o/ther/-/api/meta", "/redirect-target/-/api/meta"],
    ] as const) {
      const response = await dashboard(path);
      expect(response.status, path).toBe(307);
      expect(response.headers.get("location"), path).toBe(location);
    }
    const inCase = await dashboard("/REDIRECT-TARGET/-/api/meta");
    expect(inCase.status).toBe(307);
    expect(inCase.headers.get("location")).toBe("/redirect-target/-/api/meta");
    const meta = (await (await dashboard("/redirect-target/-/api/meta")).json()) as {
      project: string;
    };
    expect(meta.project).toBe("redirect-target");
  });

  it("the dashboard lists every project with its aliases, a new one from its first write", async () => {
    await call("listed-project", "create", { title: "listed target" });
    await addAlias("listed-project", "listed");
    const before = await listed(user);
    expect(before).toContainEqual({
      project: "listed-project",
      aliases: expect.arrayContaining(["listed"]),
    });
    expect(before.map(({ project }) => project)).not.toContain("brand/new");

    await call("brand/new", "create", { title: "first" });
    expect(await listed(user)).toContainEqual({ project: "brand/new", aliases: [] });
  });
});
