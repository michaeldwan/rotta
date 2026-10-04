// What a compiled things does beyond serving MCP, run only against the one
// THINGS_TEST_SERVER names: the dashboard it carries, backups on bun's SQLite,
// and service install naming its own path.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createClient } from "./client.js";
import { compiled, startServer, type TestServer } from "./launcher.js";

/** Runs the compiled things with `args` in `cwd`, without the caller's THINGS_ settings. */
function things(args: string[], cwd: string, env: Record<string, string> = {}) {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("THINGS_")),
  );
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
    execFile(compiled!, args, { cwd, env: { ...inherited, ...env } }, (error, stdout, stderr) =>
      resolve({ code: error ? Number(error.code ?? 1) : 0, stdout, stderr }),
    ),
  );
}

describe.skipIf(compiled === undefined)("a compiled things", () => {
  let server: TestServer;
  const scratch: string[] = [];
  beforeAll(async () => {
    server = await startServer();
    await createClient(server.url, server.project).tool("create", { title: "backed up" });
  });
  afterAll(async () => {
    await server?.stop();
    await Promise.all(scratch.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  test("serves the dashboard it carries", async () => {
    const page = await fetch(new URL(`/${server.project}/`, server.url));
    expect(page.status).toBe(200);
    const script = (await page.text()).match(/src="([^"]+\.js)"/)?.[1];
    expect(script).toBeDefined();
    const asset = await fetch(new URL(script!, server.url));
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toContain("javascript");
  });

  test("creates, lists and prunes backups", async () => {
    const created = await things(
      ["backup", "create", server.project, "--dir", server.store],
      server.store,
    );
    expect(created.code, created.stderr).toBe(0);
    const backup = JSON.parse(created.stdout.trim().split("\n")[0]!) as { path: string };
    expect(existsSync(backup.path)).toBe(true);

    const listed = await things(
      ["backup", "list", server.project, "--dir", server.store],
      server.store,
    );
    expect(listed.code, listed.stderr).toBe(0);
    expect(listed.stdout).toContain(backup.path);

    const pruned = await things(
      ["backup", "prune", server.project, "--dir", server.store],
      server.store,
    );
    expect(pruned.code, pruned.stderr).toBe(0);
    expect(existsSync(backup.path)).toBe(true);
  });

  // A production build, such as a release, installs the LaunchAgent; a
  // development build refuses. A fake launchctl stands in for launchd.
  test.skipIf(process.platform !== "darwin")(
    "installs a service that runs it, or refuses as a development build",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "things-service-home-"));
      scratch.push(home);
      const fake = join(home, "launchctl");
      await writeFile(fake, '#!/bin/sh\n[ "$1" = print ] && exit 113\nexit 0\n');
      await chmod(fake, 0o755);
      const env = { HOME: home, PATH: `${home}:${process.env["PATH"] ?? ""}` };

      const result = await things(["service", "install", "--dir", server.store], home, env);
      if (result.code !== 0) {
        expect(result.stderr).toContain("runs in development, so it manages no service");
        return;
      }
      const plist = await readFile(
        join(home, "Library", "LaunchAgents", "dev.things.serve.plist"),
        "utf8",
      );
      expect(plist).toContain(`<string>${compiled}</string>`);
    },
  );
});
