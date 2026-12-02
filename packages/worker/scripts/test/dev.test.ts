// dev.ts as its mise tasks run it, against a scratch cf project
// (THINGS_DEV_WORKER_DIR) on free ports: first-run .dev.vars, the state it
// will and won't touch, one run at a time, and recovery from a killed run.
import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";
import { freePort } from "./scratchWorker.ts";

const worker = fileURLToPath(new URL("../../", import.meta.url));
const devScript = join(worker, "scripts/dev.ts");

let scratch: string;
let env: Record<string, string | undefined>;
const started: number[] = [];

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "things-dev-loop-"));
  env = { PATH: process.env["PATH"], HOME: scratch, THINGS_DEV_WORKER_DIR: scratch };
  await promisify(execFile)(
    process.execPath,
    [join(worker, "scripts/devProject.ts"), scratch, "--inspector-port", String(await freePort())],
    { env },
  );
  // devProject writes an empty one; dev.ts writes its own when there's none.
  await rm(join(scratch, ".dev.vars"));
});

afterEach(async () => {
  // Stop whatever a test left: launchers, and the Worker groups they started.
  const record = join(scratch, ".wrangler/things-dev-server.json");
  const pids = [...started];
  try {
    const { worker: cfPid } = JSON.parse(readFileSync(record, "utf8")) as { worker?: number };
    if (cfPid !== undefined) pids.push(-cfPid);
  } catch {
    /* No record left. */
  }
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* Already gone. */
    }
  }
  started.length = 0;
  await rm(scratch, { recursive: true, force: true });
});

/** Runs dev.ts to completion. */
const run = (...args: string[]) =>
  new Promise<{ code: number | null; stderr: string }>((done) => {
    execFile(process.execPath, [devScript, ...args], { env }, (error, _stdout, stderr) =>
      done({ code: error === null ? 0 : ((error as { code?: number }).code ?? null), stderr }),
    );
  });

/** Starts a long-running dev.ts and waits for it to serve. */
const serve = async (...args: string[]) => {
  const child = spawn(process.execPath, [devScript, ...args], {
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  started.push(child.pid!);
  let stderr = "";
  child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const exited = new Promise<number | null>((done) => child.once("exit", (code) => done(code)));
  const deadline = Date.now() + 60_000;
  while (!stderr.includes("Worker on")) {
    if (child.exitCode !== null || Date.now() > deadline)
      throw new Error(`didn't serve:\n${stderr}`);
    await delay(100);
  }
  return { child, exited, stderr: () => stderr };
};

const answers = async (port: number) => {
  try {
    return (await fetch(`http://127.0.0.1:${port}/_/health`)).ok;
  } catch {
    return false;
  }
};

const marker = () => join(scratch, ".wrangler/state/things-dev-data.json");

it("writes .dev.vars, generates once, and leaves generated data alone", async () => {
  const first = await run("seed");
  expect(first.code, first.stderr).toBe(0);
  expect(await readFile(join(scratch, ".dev.vars"), "utf8")).toMatch(/^THINGS_DEV_EMAIL=\S/m);
  expect(JSON.parse(await readFile(marker(), "utf8"))).toMatchObject({ status: "generated" });

  const second = await run("seed");
  expect(second.code, second.stderr).toBe(0);
  expect(second.stderr).toContain("already generated");

  const generatedMarker = await readFile(marker(), "utf8");
  await writeFile(join(scratch, ".dev.vars"), "OTHER=1\n");
  const reset = await run("reset");
  expect(reset.code).toBe(1);
  expect(await readFile(marker(), "utf8")).toBe(generatedMarker);
});

it("refuses a .dev.vars without THINGS_DEV_EMAIL", async () => {
  await writeFile(join(scratch, ".dev.vars"), "OTHER=1\n");
  const result = await run("seed");
  expect(result.code).toBe(1);
  expect(existsSync(marker())).toBe(false);
});

it("never deletes state it didn't generate, and resumes no partial generation", async () => {
  const state = join(scratch, ".wrangler/state");
  await mkdir(join(state, "v3"), { recursive: true });
  await writeFile(join(state, "v3/kept"), "");
  const reset = await run("reset");
  expect(reset.code).toBe(1);
  expect(existsSync(join(state, "v3/kept"))).toBe(true);

  await writeFile(marker(), JSON.stringify({ status: "generating", size: "small", seed: 1 }));
  const partial = await serve("worker", "--port", String(await freePort())).catch(
    (error: Error) => error,
  );
  expect(partial).toBeInstanceOf(Error);
  expect(String(partial)).toContain("stopped partway");
});

it("serves one run at a time, replaces a killed run's Worker, and stops on Ctrl-C", async () => {
  const firstPort = await freePort();
  const first = await serve("worker", "--port", String(firstPort));

  // A second run, and a reset, refuse while the first serves.
  const second = await run("reset");
  expect(second.code).toBe(1);
  expect(second.stderr).toContain("another run");
  expect(await answers(firstPort)).toBe(true);

  // Killed outright, the first run leaves its Worker serving; the next run
  // stops it before starting its own.
  const record = join(scratch, ".wrangler/things-dev-server.json");
  const { worker: orphan } = JSON.parse(await readFile(record, "utf8")) as { worker: number };
  first.child.kill("SIGKILL");
  await first.exited;
  expect(await answers(firstPort)).toBe(true);
  const nextPort = await freePort();
  // Hold the orphan in place while the next launcher is trying to stop it.
  // A reset arriving during that wait must leave the takeover to that launcher.
  process.kill(-orphan, "SIGSTOP");
  const replacing = serve("worker", "--port", String(nextPort));
  void replacing.catch(() => {});
  try {
    await expect
      .poll(
        () =>
          started.length === 2 &&
          existsSync(join(scratch, ".wrangler", `things-dev-starting-${started[1]}`)),
      )
      .toBe(true);
    const racing = await run("reset");
    expect(racing.code).toBe(1);
    expect(racing.stderr).toContain("is starting");
  } finally {
    process.kill(-orphan, "SIGCONT");
  }
  const next = await replacing;
  expect(next.stderr()).toContain("stopping the Worker a killed run left");
  expect(await answers(firstPort)).toBe(false);
  expect(await answers(nextPort)).toBe(true);

  next.child.kill("SIGINT");
  expect(await next.exited).toBe(0);
  expect(await answers(nextPort)).toBe(false);
  expect(existsSync(record)).toBe(false);
});
