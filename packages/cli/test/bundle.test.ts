// The bundle scripts/install-cli installs (scripts/bundle.ts), built and run
// from a directory outside the checkout, as the installed copy runs.
import { readFileSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeAssetsModule } from "@things/web/assets-module";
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

// A stand-in for the dashboard's build, which only mise run web-build writes:
// CI has none. It has a page and a font, whose bytes aren't UTF-8 text.
const dashboard = "<!doctype html><title>stand-in dashboard</title>";
const font = Uint8Array.from({ length: 256 }, (_, i) => i);

/** Bundles the CLI into a fresh directory, returning its main.js. */
const bundle = async () => {
  const dir = await tempDir("things-bundle-");
  const site = join(dir, "site");
  await mkdir(join(site, "_", "assets"), { recursive: true });
  await writeFile(join(site, "index.html"), dashboard);
  await writeFile(join(site, "_", "assets", "font-abc.woff2"), font);
  const assets = join(dir, "assets.js");
  writeAssetsModule(site, assets);
  const out = join(dir, "cli");
  const build = spawnNode([bundleScript, "--web-assets", assets, out]);
  assert.strictEqual(await build.exited, 0, build.stderr());
  return { dir, out, main: join(out, "main.js") };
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
  it("holds only main.js, and prints the version built into it", async () => {
    const { dir, out, main } = await bundle();
    assert.deepStrictEqual(await readdir(out), ["main.js"]);
    const run = spawnNode([main, "--version"], { cwd: dir });
    assert.strictEqual(await run.exited, 0, run.stderr());
    assert.include(run.stdout(), version);
  });

  it("serves MCP from the prime text and the dashboard from the build built into it", async () => {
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
    const asset = await fetch(`${base}/_/assets/font-abc.woff2`);
    assert.strictEqual(asset.status, 200);
    assert.strictEqual(asset.headers.get("content-type"), "font/woff2");
    assert.deepStrictEqual(new Uint8Array(await asset.arrayBuffer()), font);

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
