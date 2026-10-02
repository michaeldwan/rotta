// The bundle scripts/install-cli installs (scripts/bundle.ts), built and run
// from a directory outside the checkout, as the installed copy runs.
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, describe, it } from "vitest";
import { freePort, spawnNode, tempDir, waitForServer } from "./processes.ts";

const bundleScript = fileURLToPath(new URL("../scripts/bundle.ts", import.meta.url));
const { version } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };
/** The first line of the operating topic, which the prime tool returns rendered. */
const [operating] = readFileSync(
  new URL("../../../prime/operating.md", import.meta.url),
  "utf8",
).split("\n");

// A stand-in for web/dist, which only mise run web-build fills: CI has none.
const dashboard = "<!doctype html><title>stand-in dashboard</title>";

/** Bundles the CLI into a fresh directory, returning its main.js. */
const bundle = async () => {
  const dir = await tempDir("things-bundle-");
  await mkdir(join(dir, "dist"));
  await writeFile(join(dir, "dist", "index.html"), dashboard);
  const out = join(dir, "cli");
  const build = spawnNode([bundleScript, "--web-dist", join(dir, "dist"), out]);
  assert.strictEqual(await build.exited, 0, build.stderr());
  return { dir, main: join(out, "main.js") };
};

const mcp = (url: string, project: string, method: string, params: Record<string, unknown>) =>
  fetch(url, {
    method: "POST",
    headers: {
      "X-Things-Project": project,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
      ...(typeof params["name"] === "string" ? { "Mcp-Name": params["name"] } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "bundle-test", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });

describe("the CLI bundle", () => {
  it("prints its version from the package.json beside it", async () => {
    const { dir, main } = await bundle();
    const run = spawnNode([main, "--version"], { cwd: dir });
    assert.strictEqual(await run.exited, 0, run.stderr());
    assert.include(run.stdout(), version);
  });

  it("serves MCP from the prime text beside it and the dashboard from its web/dist", async () => {
    const { dir, main } = await bundle();
    const store = join(dir, "store");
    await mkdir(join(store, "projects"), { recursive: true });
    await writeFile(join(store, "config.json"), JSON.stringify({ owner: "tester" }));
    await writeFile(join(store, "projects", "demo.db"), "");
    const port = await freePort();
    const server = spawnNode([main, "serve", "--dir", store], {
      cwd: dir,
      env: { THINGS_WEB_PORT: String(port) },
    });
    await waitForServer(server, store);
    const base = `http://127.0.0.1:${port}`;

    const page = await fetch(`${base}/demo/`);
    assert.strictEqual(page.status, 200);
    assert.strictEqual(await page.text(), dashboard);

    const response = await mcp(`${base}/mcp`, "demo", "tools/call", {
      name: "prime",
      arguments: { topic: "operating" },
    });
    assert.strictEqual(response.status, 200);
    const { result } = (await response.json()) as {
      result?: { isError?: boolean; content: Array<{ type: string; text: string }> };
    };
    assert.isNotTrue(result?.isError);
    assert.strictEqual(result?.content[0]?.text.split("\n")[0], operating);
  });
});
