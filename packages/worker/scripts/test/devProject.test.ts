import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const freePort = async () => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no test port");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
};

it.each(["package config", "scratch config"])("serves on loopback with the %s", async (mode) => {
  const scratch = await mkdtemp(join(tmpdir(), "things-dev-config-"));
  const worker = fileURLToPath(new URL("../../", import.meta.url));
  const cf = fileURLToPath(new URL("../../../../node_modules/.bin/cf", import.meta.url));
  const port = await freePort();
  // HOME is scratch too: there's no account login available to this server.
  const env = {
    PATH: process.env["PATH"],
    HOME: scratch,
    THINGS_DEV_AI: mode === "scratch config" ? "1" : "0",
  };
  let child: ReturnType<typeof spawn> | undefined;
  let closed: Promise<void> | undefined;
  let ended = false;
  let logs = "";
  try {
    await promisify(execFile)(
      process.execPath,
      [
        join(worker, "scripts/devProject.ts"),
        scratch,
        "--inspector-port",
        String(await freePort()),
        "THINGS_DEV_EMAIL=local@example.com",
      ],
      { env },
    );
    if (mode === "package config") {
      // Exercise the same local wrapper as worker-dev, without its user's files.
      await writeFile(
        join(scratch, "cloudflare.config.ts"),
        `export { default } from ${JSON.stringify(join(worker, "cloudflare.config.ts"))};\n`,
      );
    }
    child = spawn(cf, ["dev", "--mode", "dev", "--port", String(port)], {
      cwd: scratch,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    closed = new Promise((resolve) =>
      child!.once("close", () => {
        ended = true;
        resolve();
      }),
    );
    const log = (chunk: Buffer) => {
      logs = (logs + chunk.toString()).slice(-16384);
    };
    child.stdout!.on("data", log);
    child.stderr!.on("data", log);
    const origin = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 60000;
    for (;;) {
      if (ended || Date.now() > deadline) throw new Error(`scratch cf dev wasn't ready:\n${logs}`);
      try {
        if ((await fetch(`${origin}/_/health`)).ok) break;
      } catch {
        /* Not listening yet. */
      }
      await delay(100);
    }
    const response = await fetch(`${origin}/_/me`);
    expect(response.status, logs).toBe(200);
    expect(await response.json()).toMatchObject({ user: "local@example.com" });
    expect(logs).not.toContain("env.AI");
  } finally {
    const signal = (name: NodeJS.Signals) => {
      if (child?.pid && !ended) {
        try {
          process.kill(-child.pid, name);
        } catch {
          /* Already gone. */
        }
      }
    };
    signal("SIGTERM");
    const timer = setTimeout(() => signal("SIGKILL"), 6000);
    try {
      await closed;
    } finally {
      clearTimeout(timer);
      await rm(scratch, { recursive: true, force: true });
    }
  }
});
