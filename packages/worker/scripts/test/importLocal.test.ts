import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { startHosted } from "../../../../tests/mcp/hosted.ts";
import { importFixture } from "./importFixture.ts";

const freePort = async () => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no test port");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
};

it("imports a read-only backup fixture through the CLI into scratch cf dev, without sign-in", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "things-import-local-"));
  let stop: (() => Promise<void>) | undefined;
  try {
    const backups = join(scratch, "backups", "fixture");
    await mkdir(backups, { recursive: true });
    const path = join(backups, "things-fixture.db");
    importFixture(path);
    const before = await readFile(path);
    const server = await startHosted(await freePort(), await freePort(), [], {}, (close) => {
      stop = close;
    });
    const origin = new URL(server.url).origin;
    const script = fileURLToPath(new URL("../import.ts", import.meta.url));
    const run = promisify(execFile);
    const { stdout, stderr } = await run(process.execPath, [
      script,
      path,
      origin,
      "scratch-import",
    ]);
    expect(JSON.parse(stdout)).toEqual({
      project: "scratch-import",
      imported: { counters: 1, actors: 1, things: 1, summaries: 1 },
    });
    expect(stderr).not.toContain("Sign in");
    expect(await readFile(path)).toEqual(before);
    const response = await fetch(`${origin}/scratch-import/-/api/things/7`);
    expect(response.status, await response.clone().text()).toBe(200);
    const detail = (await response.json()) as {
      title: string;
      summary: string;
      created_by: { user: string };
    };
    expect(detail).toMatchObject({
      title: "Import fixture",
      summary: "Fixture summary",
      created_by: { user: "fixture" },
    });
    // A second import must be refused, not overwrite the existing project.
    await expect(
      run(process.execPath, [script, path, origin, "scratch-import"]),
    ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("already has things") });
  } finally {
    await stop?.();
    await rm(scratch, { recursive: true, force: true });
  }
});
