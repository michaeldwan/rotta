import { Directory } from "@rotta/core";
import { describe, expect, it } from "vitest";
import { createProject, listed, mcp, onDirectory, request, tool, toolResult } from "./helpers.ts";

const user = "alias-reader@example.com";
const call = <T>(project: string, name: string, args: unknown) =>
  tool(user, project, name, args).then(toolResult<T>);
/** Starts a project with create_project, then writes its first thing. */
const start = async (project: string, title: string) => {
  await createProject(user, project);
  await call(project, "create", { title });
};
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

/** A list in a project the server lacks: its refusal. */
async function unknown(project: string): Promise<{ code: string }> {
  const response = await tool(user, project, "list", {});
  const { result } = (await response.json()) as {
    result: { isError?: boolean; content: Array<{ text: string }> };
  };
  expect(result.isError).toBe(true);
  return JSON.parse(result.content[0]!.text) as { code: string };
}

describe("project aliases", () => {
  it("an alias reaches its project, which answers by its own name", async () => {
    await start("aliased", "by name");
    await addAlias("aliased", "t");
    const before = await projectNames();

    expect(await projectLine("t")).toBe("aliased");
    await call("t", "create", { title: "through the alias" });
    expect(await titles("t")).toEqual(["by name", "through the alias"]);
    expect(await titles("aliased")).toEqual(["by name", "through the alias"]);
    expect(await projectNames()).toEqual(before);
  });

  it("an alias added or removed while the server runs is seen on the next request", async () => {
    await start("other", "in other");
    expect(await projectLine("later")).toBe("later (unknown)");
    expect((await unknown("later")).code).toBe("unknown_project");

    await addAlias("other", "later");
    expect(await projectLine("later")).toBe("other");
    expect(await titles("later")).toEqual(["in other"]);

    await onDirectory(Directory.removeAlias("later"));
    expect(await projectLine("later")).toBe("later (unknown)");
    expect((await unknown("later")).code).toBe("unknown_project");
  });

  it("a project's name or alias in another case reaches the project, by its own name", async () => {
    await start("canonical", "canonical");
    await addAlias("canonical", "oth");
    const before = await projectNames();
    for (const name of ["CANONICAL", "Canonical", "OTH"]) {
      expect(await projectLine(name), name).toBe("canonical");
    }
    await call("OTH", "create", { title: "in another case" });
    expect(await titles("CANONICAL")).toContain("in another case");
    expect(await titles("canonical")).toContain("in another case");
    expect(await projectNames()).toEqual(before);
  });

  it("the dashboard redirects an alias's paths, and a name in another case, to the project's own", async () => {
    await start("redirect-target", "dashboard target");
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

  it("the dashboard lists every project with its aliases, a new one once created", async () => {
    await start("listed-project", "listed target");
    await addAlias("listed-project", "listed");
    const before = await listed(user);
    expect(before).toContainEqual({
      project: "listed-project",
      aliases: expect.arrayContaining(["listed"]),
    });
    expect(before.map(({ project }) => project)).not.toContain("brand/new");

    await createProject(user, "brand/new");
    expect(await listed(user)).toContainEqual({ project: "brand/new", aliases: [] });
  });
});
