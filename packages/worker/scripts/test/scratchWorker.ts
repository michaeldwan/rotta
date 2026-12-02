// A Worker under cf dev in a scratch directory made by devProject.ts, on a
// free loopback port, with no account login: HOME is the scratch directory.
import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const worker = fileURLToPath(new URL("../../", import.meta.url));
const cf = fileURLToPath(new URL("../../../../node_modules/.bin/cf", import.meta.url));

export const freePort = async () => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no test port");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
};

export interface ScratchWorker {
  /** e.g. http://127.0.0.1:<port> */
  readonly origin: string;
  /** The last 16 KiB of cf dev's output. */
  logs(): string;
}

/**
 * Runs `use` against a scratch Worker whose .dev.vars holds `vars`, then
 * stops it and removes the directory. `prepare` may change the scratch
 * project before cf dev starts.
 */
export const withScratchWorker = async (
  options: {
    readonly vars: ReadonlyArray<string>;
    readonly env?: Record<string, string>;
    readonly prepare?: (dir: string) => Promise<void>;
  },
  use: (worker: ScratchWorker) => Promise<void>,
): Promise<void> => {
  const scratch = await mkdtemp(join(tmpdir(), "things-scratch-worker-"));
  const port = await freePort();
  const env = { PATH: process.env["PATH"], HOME: scratch, ...options.env };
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
        ...options.vars,
      ],
      { env },
    );
    await options.prepare?.(scratch);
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
    await use({ origin, logs: () => logs });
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
};
