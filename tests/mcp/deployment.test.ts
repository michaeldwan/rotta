import { expect, test } from "vitest";
import { createClient } from "./client.js";
import { startServer } from "./launcher.js";

test("the separately installed example serves MCP, embedded prime, and dashboard assets", async () => {
  const server = await startServer();
  const client = createClient(server.url, server.project);
  expect(await client.tool("list")).toEqual({ items: [] });
  expect(await client.tool<string>("prime", { topic: "planning" })).toContain(
    "## Propose the plan",
  );

  const page = await fetch(new URL(`/${server.project}/`, server.url));
  expect(page.status).toBe(200);
  const script = (await page.text()).match(/src="([^"]+\.js)"/)?.[1];
  expect(script).toBeDefined();
  const asset = await fetch(new URL(script!, server.url));
  expect(asset.status).toBe(200);
  expect(asset.headers.get("content-type")).toContain("javascript");
  await asset.body?.cancel();
});
