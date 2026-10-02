import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createClient, RPCError, type MCPClient } from "./client.js";
import { startServer, type TestServer } from "./launcher.js";

// A config.json prime can't render: a model id spanning two lines.
let server: TestServer;
let client: MCPClient;
beforeAll(async () => {
  server = await startServer({ config: { models: { standard: "two\nlines" } } });
  client = createClient(server.url, server.project);
});
afterAll(async () => {
  await server?.stop();
});

describe("prime over a config it can't render", () => {
  test("the topics that read the config refuse it, as a validation error", async () => {
    for (const topic of ["implementing", "executing"]) {
      const result = await client.callTool("prime", { topic });
      expect(result.isError, topic).toBe(true);
      expect(result.errors, topic).toEqual([
        expect.objectContaining({
          code: "validation",
          error: expect.stringContaining("model IDs must fit on one line"),
        }),
      ]);
    }
    await expect(
      client.request("prompts/get", { name: "execute", arguments: { ids: "1" } }),
    ).rejects.toThrow(RPCError);
  });

  test("the topics that don't read it still render", async () => {
    for (const topic of ["planning", "reference", "triage"]) {
      const text = await client.tool<string>("prime", { topic });
      expect(text.length, topic).toBeGreaterThan(0);
    }
    const instructions = await client.request<{ instructions: string }>("server/discover");
    expect(instructions.instructions).toContain("## Current context");
  });
});
