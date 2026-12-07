// Transfers between the local test Worker and scratch SQLite files.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createClient } from "./client.js";
import { exampleHost } from "./example.js";
import { startServer, rotta, type TestServer } from "./launcher.js";
import { tableRows } from "./rows.js";

interface Thing {
  id: number;
  title: string;
}

describe("push and pull", { timeout: 60_000 }, () => {
  let local: string;
  let remote: TestServer;
  let origin: string;
  const scratch: string[] = [];
  /** Alpha's thing ids on the local store. */
  let ids: number[];

  const database = (store: string, project: string) => join(store, "projects", `${project}.db`);
  const show = async (server: TestServer, project: string, of: number[]) =>
    (await createClient(server.url, project).tool<{ items: Thing[] }>("show", { ids: of })).items;
  const titles = async (server: TestServer, project: string) =>
    (
      await createClient(server.url, project).tool<{ items: Thing[] }>("list", {
        fields: ["id", "title"],
      })
    ).items.map((thing) => thing.title);
  // JSON, which the tests read, whoever runs them.
  const run = (args: string[]) => rotta(["--json", ...args], local);
  const scratchStore = async () => {
    const dir = await mkdtemp(join(tmpdir(), "rotta-transfer-store-"));
    scratch.push(dir);
    return dir;
  };
  const printed = (stdout: string) => JSON.parse(stdout) as Record<string, unknown>;

  beforeAll(async () => {
    remote = await startServer({ project: "fixture" });
    local = await scratchStore();
    origin = new URL(remote.url).origin;

    // Things, an edge, comments, a goal with its history, a claim and a
    // deleted comment, written by more than one actor.
    const claude = createClient(remote.url, "fixture", { "X-Rotta-Session": "session-1" });
    const pi = createClient(remote.url, "fixture", {
      "X-Rotta-Host": "laptop",
      "X-Rotta-Model": "anthropic/claude-opus-5",
    });
    const piInfo = { name: "pi", version: "push-pull" };
    const plan = await claude.tool<Thing>("create", {
      title: "a plan",
      body: "what it is for",
      goals: [{ outcome: "it works", verification: "run it" }],
    });
    const task = await pi.tool<Thing>(
      "create",
      { title: "a task", type: "task", parent: plan.id, tags: ["first"] },
      piInfo,
    );
    const note = await claude.tool<Thing>("create", { title: "a note", properties: { k: "v" } });
    await pi.tool("link", { source: note.id, target: task.id, type: "relates_to" }, piInfo);
    await claude.tool("approve_goals", { id: plan.id });
    await pi.tool("add_comment", { id: task.id, body: "kept" }, piInfo);
    const dropped = await claude.tool<{ id: number }>("add_comment", {
      id: task.id,
      body: "deleted",
    });
    await claude.tool("delete_comment", { id: dropped.id });
    await pi.tool("claim", { ids: [task.id] }, piInfo);
    ids = [plan.id, task.id, note.id];
    const pulled = await run(["pull", "fixture", origin, "--as", "alpha", "--dir", local]);
    expect(pulled.code, pulled.stderr).toBe(0);
  });
  afterAll(async () => {
    await remote?.stop();
    await Promise.all(scratch.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  test("a pushed project reads the same on the hosted server, and pulls into another store row for row", async () => {
    const pushed = await run(["push", "alpha", origin, "--dir", local]);
    expect(pushed.code, pushed.stderr).toBe(0);
    expect(printed(pushed.stdout)).toMatchObject({ project: "alpha", server: origin });
    expect(await show(remote, "alpha", ids)).toEqual(await show(remote, "fixture", ids));

    const other = await scratchStore();
    const pulled = await run(["pull", "alpha", origin, "--dir", other]);
    expect(pulled.code, pulled.stderr).toBe(0);
    expect(printed(pulled.stdout)).toMatchObject({ project: "alpha", created: true });
    const rows = tableRows(database(local, "alpha"));
    expect(Object.keys(rows)).toEqual(expect.arrayContaining(["things", "comments", "stamps"]));
    expect(tableRows(database(other, "alpha"))).toEqual(rows);
  });

  test("a destination that has other things is refused and left as it was", async () => {
    await createClient(remote.url, "beta").tool("create_project", { project: "beta" });
    await createClient(remote.url, "beta").tool("create", { title: "beta's own" });
    const before = await titles(remote, "beta");

    const pushed = await run(["push", "alpha", origin, "--as", "beta", "--dir", local]);
    expect(pushed.code).toBe(1);
    expect(pushed.stderr).toContain("already has things");
    expect(await titles(remote, "beta")).toEqual(before);

    const rows = tableRows(database(local, "alpha"));
    const pulled = await run(["pull", "beta", origin, "--as", "alpha", "--dir", local]);
    expect(pulled.code).toBe(1);
    expect(pulled.stderr).toContain("already has things");
    expect(tableRows(database(local, "alpha"))).toEqual(rows);
  });

  test("push --replace makes the hosted project the local one's copy, and the file it saved puts the old rows back", async () => {
    const project = "replace-target";
    await createClient(remote.url, project).tool("create_project", { project });
    await createClient(remote.url, project).tool("create", { title: "replace target’s own" });
    const before = await titles(remote, project);
    const pushed = await run([
      "push",
      "alpha",
      origin,
      "--as",
      project,
      "--replace",
      "--dir",
      local,
    ]);
    expect(pushed.code, pushed.stderr).toBe(0);
    const saved = printed(pushed.stdout)["saved"] as string;
    expect(saved).toContain(join(local, "backups", "@hosted", project));
    expect(await show(remote, project, ids)).toEqual(await show(remote, "fixture", ids));

    const restored = await run([
      "push",
      project,
      origin,
      "--snapshot",
      saved,
      "--replace",
      "--dir",
      local,
    ]);
    expect(restored.code, restored.stderr).toBe(0);
    expect(await titles(remote, project)).toEqual(before);
  });

  test("pull --replace makes the local project the hosted one's copy, backing it up first", async () => {
    const project = "pull-source";
    await createClient(remote.url, project).tool("create_project", { project });
    await createClient(remote.url, project).tool("create", {
      title: "written on the hosted server",
    });
    const before = tableRows(database(local, "alpha"));

    const pulled = await run([
      "pull",
      project,
      origin,
      "--as",
      "alpha",
      "--replace",
      "--dir",
      local,
    ]);
    expect(pulled.code, pulled.stderr).toBe(0);
    const source = await scratchStore();
    const copied = await run(["pull", project, origin, "--dir", source]);
    expect(copied.code, copied.stderr).toBe(0);
    const expected = tableRows(database(source, project));
    expect(expected["things"]).toEqual([
      expect.objectContaining({ title: "written on the hosted server" }),
    ]);
    expect(tableRows(database(local, "alpha"))).toEqual(expected);
    expect(tableRows(printed(pulled.stdout)["saved"] as string)).toEqual(before);
  });

  test("a project pulled and pushed back with --replace is unchanged", async () => {
    const before = await show(remote, "fixture", ids);
    const store = await scratchStore();
    const pulled = await rotta(["pull", "fixture", origin, "--dir", store], store);
    expect(pulled.code, pulled.stderr).toBe(0);
    const rows = tableRows(database(store, "fixture"));

    const pushed = await rotta(["push", "fixture", origin, "--replace", "--dir", store], store);
    expect(pushed.code, pushed.stderr).toBe(0);
    expect(await show(remote, "fixture", ids)).toEqual(before);
    const again = await scratchStore();
    const repulled = await rotta(["pull", "fixture", origin, "--dir", again], again);
    expect(repulled.code, repulled.stderr).toBe(0);
    expect(tableRows(database(again, "fixture"))).toEqual(rows);
  });

  // The packed CLI is the one a user installs, with no checkout around it:
  // its bin runs the compiled binary, which needs no Node on PATH.
  test.runIf(exampleHost)(
    "the packed CLI reports its release version and needs --dir",
    async () => {
      const { version } = JSON.parse(
        await readFile(new URL("../../packages/cli/package.json", import.meta.url), "utf8"),
      ) as { version: string };
      const printedVersion = await rotta(["--version"], local, { PATH: "/usr/bin:/bin" });
      expect(printedVersion.code, printedVersion.stderr).toBe(0);
      expect(printedVersion.stdout.trim()).toBe(`rotta ${version}`);

      const store = await scratchStore();
      for (const command of ["pull", "push"]) {
        const result = await rotta([command, "fixture", origin], store);
        expect(result.code, command).not.toBe(0);
        expect(result.stderr, command).toContain("--dir");
      }
    },
  );

  // A server off loopback loads the sign-in module. Sign-in reaches the
  // server before opening a browser, so a host that never resolves stops it
  // there.
  test.runIf(exampleHost)("the packed CLI loads sign-in for a hosted server", async () => {
    const store = await scratchStore();
    const result = await rotta(["pull", "fixture", "https://rotta.invalid", "--dir", store], store);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("sign in to https://rotta.invalid: the server didn't answer");
  });
});
