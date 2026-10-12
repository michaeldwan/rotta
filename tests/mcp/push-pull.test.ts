// `things push` and `things pull` between a local store and the Cloudflare
// host. They need the Worker under cf dev, so they run with the hosted suite
// only; the CLI and the local server are the compiled things when
// THINGS_TEST_SERVER names one, else the source.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createClient } from "./client.js";
import { hosted } from "./hosted.js";
import { startLocalServer, startServer, things, type TestServer } from "./launcher.js";
import { tableRows } from "./rows.js";

interface Thing {
  id: number;
  title: string;
}

describe.skipIf(!hosted)("push and pull", { timeout: 60_000 }, () => {
  /** `things serve` on the local store, which holds project alpha. */
  let local: TestServer;
  /** The Worker, which starts with the empty project beta. */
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
  const run = (args: string[]) => things(args, local.store);
  const printed = (stdout: string) => JSON.parse(stdout) as Record<string, unknown>;

  beforeAll(async () => {
    [local, remote] = await Promise.all([
      startLocalServer({ project: "alpha" }),
      startServer({ project: "beta" }),
    ]);
    origin = new URL(remote.url).origin;

    // Things, an edge, comments, a goal with its history, a claim and a
    // deleted comment, written by more than one actor.
    const claude = createClient(local.url, "alpha", { "X-Things-Session": "session-1" });
    const pi = createClient(local.url, "alpha", {
      "X-Things-Host": "laptop",
      "X-Things-Model": "anthropic/claude-opus-5",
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
  });
  afterAll(async () => {
    await Promise.all([local?.stop(), remote?.stop()]);
    await Promise.all(scratch.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  test("a pushed project reads the same on the hosted server, and pulls into another store row for row", async () => {
    const pushed = await run(["push", "alpha", origin, "--dir", local.store]);
    expect(pushed.code, pushed.stderr).toBe(0);
    expect(printed(pushed.stdout)).toMatchObject({ project: "alpha", server: origin });
    expect(await show(remote, "alpha", ids)).toEqual(await show(local, "alpha", ids));

    const other = await mkdtemp(join(tmpdir(), "things-pull-store-"));
    scratch.push(other);
    const pulled = await run(["pull", "alpha", origin, "--dir", other]);
    expect(pulled.code, pulled.stderr).toBe(0);
    expect(printed(pulled.stdout)).toMatchObject({ project: "alpha", created: true });
    const rows = tableRows(database(local.store, "alpha"));
    expect(Object.keys(rows)).toEqual(expect.arrayContaining(["things", "comments", "stamps"]));
    expect(tableRows(database(other, "alpha"))).toEqual(rows);
  });

  test("a destination that has other things is refused and left as it was", async () => {
    await createClient(remote.url, "beta").tool("create", { title: "beta's own" });
    const before = await titles(remote, "beta");

    const pushed = await run(["push", "alpha", origin, "--as", "beta", "--dir", local.store]);
    expect(pushed.code).toBe(1);
    expect(pushed.stderr).toContain("already has things");
    expect(await titles(remote, "beta")).toEqual(before);

    const rows = tableRows(database(local.store, "alpha"));
    const pulled = await run(["pull", "beta", origin, "--as", "alpha", "--dir", local.store]);
    expect(pulled.code).toBe(1);
    expect(pulled.stderr).toContain("already has things");
    expect(tableRows(database(local.store, "alpha"))).toEqual(rows);
  });

  test("push --replace makes the hosted project the local one's copy, and the file it saved puts the old rows back", async () => {
    const before = await titles(remote, "beta");
    const pushed = await run([
      "push",
      "alpha",
      origin,
      "--as",
      "beta",
      "--replace",
      "--dir",
      local.store,
    ]);
    expect(pushed.code, pushed.stderr).toBe(0);
    const saved = printed(pushed.stdout)["saved"] as string;
    expect(saved).toContain(join(local.store, "backups", "@hosted", "beta"));
    expect(await show(remote, "beta", ids)).toEqual(await show(local, "alpha", ids));

    const restored = await run([
      "push",
      "beta",
      origin,
      "--snapshot",
      saved,
      "--replace",
      "--dir",
      local.store,
    ]);
    expect(restored.code, restored.stderr).toBe(0);
    expect(await titles(remote, "beta")).toEqual(before);
  });

  test("pull --replace makes the local project the hosted one's copy while its server runs, backing it up first", async () => {
    await createClient(remote.url, "alpha").tool("create", {
      title: "written on the hosted server",
    });
    await createClient(local.url, "alpha").tool("create", { title: "written locally" });
    const before = tableRows(database(local.store, "alpha"));

    const pulled = await run(["pull", "alpha", origin, "--replace", "--dir", local.store]);
    expect(pulled.code, pulled.stderr).toBe(0);
    const hostedTitles = await titles(remote, "alpha");
    expect(hostedTitles).toContain("written on the hosted server");
    // The server that had the project open answers with the new rows.
    expect(await titles(local, "alpha")).toEqual(hostedTitles);
    expect(tableRows(printed(pulled.stdout)["saved"] as string)).toEqual(before);
  });
});
