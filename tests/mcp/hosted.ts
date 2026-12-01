// The suite against the Cloudflare host: with THINGS_TEST_HOST=workers,
// startServer runs the in-repo Worker or the linked example under `cf dev`
// in a fresh directory for local state and variables, and on a free port.
// Loopback requests use the dev identity. The projects that exist from the start,
// an empty database each locally, are created by importing an empty snapshot
// into each. Tests that read or write the store's files have no hosted
// counterpart and are skipped (`skipIf(hosted)`).
import { execFile, spawn } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { copyExample, exampleHost } from "./example.js";

const linked = exampleHost === "cloudflare";
export const hosted = linked || process.env["THINGS_TEST_HOST"] === "workers";

const worker = fileURLToPath(new URL("../../packages/worker/", import.meta.url));
const cf = fileURLToPath(new URL("../../node_modules/.bin/cf", import.meta.url));

/** The test user every hosted request is authenticated as. */
const hostedEmail = "suite@example.com";
export const hostedUser = linked ? hostedEmail : "suite";

/**
 * This process's environment without its THINGS_ variables, for a server or
 * CLI a test starts: none of the caller's settings reach it.
 */
export function inheritedEnv(): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("THINGS_")),
  );
}

export interface HostedServer {
  url: string;
  store: string;
  operatorUrl?: string;
  stop(): Promise<void>;
}

interface DevPorts {
  port: number;
  inspectorPort: number;
}

/**
 * The project migrations this checkout's server runs, as `[id, name]`, from
 * their files (packages/core/src/schema/migrations/<id>_<name>.ts): what a
 * snapshot imported into it must have been taken at.
 */
async function migrations(): Promise<Array<[number, string]>> {
  const dir = fileURLToPath(new URL("../../packages/core/src/schema/migrations/", import.meta.url));
  return (await readdir(dir))
    .map((file) => file.match(/^(\d+)_(.+)\.ts$/))
    .filter((match) => match !== null)
    .map((match): [number, string] => [Number(match[1]), match[2]!])
    .sort(([a], [b]) => a - b);
}

/** Starts the Worker under `cf dev` on `port` with `projects` created, signed in as the test user. */
export async function startHosted(
  port: number,
  inspectorPort: number,
  projects: string[],
  config: Record<string, unknown>,
  register: (stop: () => Promise<void>) => void,
  operator?: DevPorts,
): Promise<HostedServer> {
  const store = await mkdtemp(join(tmpdir(), "things-hosted-store-"));
  const running: Array<() => Promise<void>> = [];
  let stopping: Promise<void> | undefined;
  const stop = () =>
    (stopping ??= (async () => {
      await Promise.all(running.map((close) => close()));
      await rm(store, { recursive: true, force: true });
    })());
  register(stop);

  // No THINGS_ variable reaches cf dev, THINGS_DEV_AI included, so it binds
  // no Workers AI and touches no Cloudflare account.
  if (linked) {
    await copyExample(store);
    await writeFile(join(store, ".dev.vars"), `THINGS_DEV_EMAIL=${hostedEmail}\n`);
    await writeWranglerConfig(store, inspectorPort);
    if (Object.keys(config).length > 0) {
      await appendFile(
        join(store, "things.ts"),
        `\nObject.assign(options, { config: ${JSON.stringify(config)} });\n`,
      );
    }
  } else {
    await promisify(execFile)(process.execPath, [
      join(worker, "scripts", "devProject.ts"),
      store,
      "--inspector-port",
      String(inspectorPort),
      `DEV_EMAIL=${hostedEmail}`,
      `PEOPLE=${JSON.stringify({ [hostedEmail]: hostedUser })}`,
      `THINGS_CONFIG=${JSON.stringify(config)}`,
    ]);
  }

  const run = (cwd: string, port: number) => {
    if (stopping !== undefined) throw new Error("the test file ended before its server started");
    return startDev(cwd, port, store, (close) => running.push(close));
  };
  const base = await run(store, port);
  const snapshot = { migrations: await migrations(), tables: {} };
  for (const project of projects) {
    const response = await fetch(`${base}/_/import`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ project, snapshot }),
    });
    if (!response.ok) {
      throw new Error(`import ${project}: HTTP ${response.status}: ${await response.text()}`);
    }
  }
  const operatorUrl =
    operator === undefined
      ? undefined
      : await run(await makeOperator(store, operator.inspectorPort), operator.port);
  return {
    url: `${base}/mcp`,
    store,
    stop,
    ...(operatorUrl === undefined ? {} : { operatorUrl }),
  };
}

/** A second local Worker exercises the same service binding as an operator. */
async function makeOperator(store: string, inspectorPort: number): Promise<string> {
  const dir = join(store, "operator");
  await mkdir(dir);
  await Promise.all([
    symlink(
      linked
        ? join(store, "node_modules")
        : fileURLToPath(new URL("../../node_modules", import.meta.url)),
      join(dir, "node_modules"),
    ),
    writeFile(
      join(dir, "package.json"),
      '{"private":true,"type":"module","devDependencies":{"wrangler":"*"}}',
    ),
    writeFile(
      join(dir, "cloudflare.config.ts"),
      `import { bindings, defineConfig } from "cf/config";
export default defineConfig({
  worker: () => ({
    name: "backup-operator",
    entrypoint: "./worker.js",
    compatibilityDate: "2026-08-15",
    env: { ADMIN: bindings.worker({ worker: "things", exportName: "BackupAdmin" }) },
  }),
});`,
    ),
    writeWranglerConfig(dir, inspectorPort),
    writeFile(
      join(dir, "worker.js"),
      `export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname === "/_/health") {
      // An invalid project proves the binding is ready without restoring anything.
      const result = await env.ADMIN.restoreProject("", "");
      return new Response(null, { status: result.refused?.code === "validation" ? 204 : 503 });
    }
    const { project, key } = await request.json();
    return Response.json(await env.ADMIN.restoreProject(project, key));
  },
};`,
    ),
  ]);
  return dir;
}

function writeWranglerConfig(dir: string, inspectorPort: number): Promise<void> {
  // Parallel Worker instances each need their own inspector port.
  return writeFile(
    join(dir, "wrangler.config.ts"),
    `export default { types: { generate: false }, dev: { inspectorPort: ${inspectorPort} } };\n`,
  );
}

async function startDev(
  cwd: string,
  port: number,
  store: string,
  register: (stop: () => Promise<void>) => void,
): Promise<string> {
  // Both configs keep every binding local. cf dev defaults to loopback.
  const command = linked ? join(cwd, "node_modules", ".bin", "cf") : cf;
  const args = ["dev", "--port", String(port), ...(linked ? ["--mode", "dev"] : [])];
  const child = spawn(command, args, {
    cwd,
    env: {
      ...inheritedEnv(),
      // cf forwards this path to Wrangler and Miniflare.
      CLOUDFLARE_REGISTRY_PATH: join(store, "registry"),
      WRANGLER_LOG_PATH: join(cwd, "wrangler.log"),
      WRANGLER_SEND_METRICS: "false",
    },
    // Its own process group, so stopping it stops workerd too.
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let logs = "";
  const log = (chunk: Buffer) => {
    logs = (logs + chunk.toString()).slice(-16_384);
  };
  child.stdout.on("data", log);
  child.stderr.on("data", log);
  let ended = false;
  const closed = new Promise<void>((resolve) => {
    child.once("error", (error) => {
      logs += error.message;
    });
    child.once("close", () => ((ended = true), resolve()));
  });
  register(async () => {
    const signal = (name: NodeJS.Signals) => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, name);
      } catch {
        /* Already gone. */
      }
    };
    if (!ended) signal("SIGTERM");
    const timer = setTimeout(() => {
      if (!ended) signal("SIGKILL");
    }, 6_000);
    try {
      await closed;
    } finally {
      clearTimeout(timer);
    }
  });

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (ended) throw new Error(`cf dev exited before readiness:\n${logs}`);
    if (Date.now() > deadline) throw new Error(`cf dev wasn't ready within 60 seconds:\n${logs}`);
    try {
      const response = await fetch(`${base}/_/health`, { signal: AbortSignal.timeout(1000) });
      await response.body?.cancel();
      if (response.ok) return base;
    } catch {
      /* Not listening yet. */
    }
    await delay(100);
  }
}
