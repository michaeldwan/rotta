import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createClient, RPCError, type ClientInfo, type MCPClient } from "./client.js";
import { startServer, type TestServer } from "./launcher.js";

const topics = [
  "planning",
  "implementing",
  "executing",
  "goal-verification",
  "delivery-review",
  "triage",
  "reference",
];
const clients: ClientInfo[] = [
  { name: "claude-code", version: "prime-suite" },
  { name: "pi", version: "prime-suite" },
  { name: "unrecognized-client", version: "prime-suite" },
];
interface Prompt {
  name: string;
  description: string;
  arguments?: { name: string; required?: boolean }[];
}
interface PromptResult {
  messages: { role: string; content: { type: string; text: string } }[];
}

let server: TestServer;
let client: MCPClient;
beforeAll(async () => {
  server = await startServer();
  client = createClient(server.url, server.project);
});
afterAll(async () => {
  await server?.stop();
});

function rendered(text: string) {
  expect(typeof text).toBe("string");
  expect(text.trim().length).toBeGreaterThan(0);
  expect(text).not.toContain("{{");
}
async function prompt(
  name: string,
  args: Record<string, string>,
  clientInfo: ClientInfo,
): Promise<string> {
  const result = await client.request<PromptResult>(
    "prompts/get",
    { name, arguments: args },
    clientInfo,
  );
  expect(result.messages).toHaveLength(1);
  expect(result.messages[0].role).toBe("user");
  expect(result.messages[0].content.type).toBe("text");
  const text = result.messages[0].content.text;
  rendered(text);
  return text;
}

describe("prime and procedure prompts", () => {
  for (const clientInfo of clients) {
    test.each(topics)(`${clientInfo.name} renders topic %s`, async (topic) => {
      rendered(await client.tool<string>("prime", { topic }, clientInfo));
    });

    test(`${clientInfo.name} instructions carry the project and no owner`, async () => {
      const result = await client.request<{ instructions: string }>(
        "server/discover",
        {},
        clientInfo,
      );
      const line = (label: string) =>
        result.instructions.split("\n").find((line) => line.trimStart().startsWith(`${label}:`));
      expect(line("project")?.split(":").slice(1).join(":").trim()).toBe(server.project);
      expect(line("owner")).toBeUndefined();
    });

    test(`${clientInfo.name} refuses an unknown or absent topic as a tool error`, async () => {
      for (const args of [{ topic: "unknown-topic" }, { topic: "operating" }, {}]) {
        const result = await client.callTool("prime", args, clientInfo);
        expect(result.isError).toBe(true);
        expect(result.refusal).toMatchObject({ code: "validation" });
      }
    });

    test(`${clientInfo.name} lists execute, planning and triage with their arguments`, async () => {
      const { prompts } = await client.request<{ prompts: Prompt[] }>(
        "prompts/list",
        {},
        clientInfo,
      );
      expect(prompts.map((item) => item.name).sort()).toEqual(["execute", "planning", "triage"]);
      for (const item of prompts) expect(item.description.trim().length).toBeGreaterThan(0);
      expect(prompts.find((item) => item.name === "execute")?.arguments).toEqual([
        expect.objectContaining({ name: "ids", required: true }),
      ]);
      for (const name of ["planning", "triage"])
        expect(prompts.find((item) => item.name === name)?.arguments ?? []).toEqual([]);
    });

    test(`${clientInfo.name} prompts render the same topics as prime, with the given execute ids`, async () => {
      for (const name of ["planning", "triage"]) {
        const text = await prompt(name, {}, clientInfo);
        expect(text).toBe(await client.tool<string>("prime", { topic: name }, clientInfo));
      }
      const a = await client.tool<{ id: string | number }>("create", {
        title: "first execute argument",
        type: "plan",
      });
      const b = await client.tool<{ id: string | number }>("create", {
        title: "second execute argument",
        type: "plan",
      });
      const ids = [a.id, b.id].map(String);
      const executing = await client.tool<string>("prime", { topic: "executing" }, clientInfo);
      for (const separator of [", ", " \t\n"]) {
        const text = await prompt("execute", { ids: ids.join(separator) }, clientInfo);
        expect(text.startsWith(executing)).toBe(true);
        expect(text.slice(executing.length).trim().split("\n").slice(-2)).toEqual(ids);
      }
    });

    test(`${clientInfo.name} execute requires nonblank ids`, async () => {
      for (const args of [{}, { ids: " , \t\n" }]) {
        await expect(
          client.request("prompts/get", { name: "execute", arguments: args }, clientInfo),
        ).rejects.toBeInstanceOf(RPCError);
      }
    });
  }

  test("the session's hooks come from X-Rotta-Hooks", async () => {
    // A header value is ASCII, so a relay escapes the rest, as JSON allows.
    const hooks = JSON.stringify({
      after_task: "review the task — then fix",
      after_run: "review the run",
    }).replace("—", "\\u2014");
    const hooked = createClient(server.url, server.project, { "X-Rotta-Hooks": hooks });
    expect(await hooked.tool<string>("prime", { topic: "implementing" })).toContain(
      "<after_task_prompt>\n     review the task — then fix\n",
    );
    expect(await hooked.tool<string>("prime", { topic: "executing" })).toContain(
      "<after_run_prompt>\nreview the run\n</after_run_prompt>",
    );
    const executing = await hooked.request<PromptResult>("prompts/get", {
      name: "execute",
      arguments: { ids: "1" },
    });
    expect(executing.messages[0].content.text).toContain("review the run");
    for (const topic of ["implementing", "executing"]) {
      expect(await client.tool<string>("prime", { topic }), topic).not.toMatch(
        /after_(task|run)_prompt/,
      );
    }
    const refused = await createClient(server.url, server.project, {
      "X-Rotta-Hooks": "not json",
    }).callTool("prime", { topic: "executing" });
    expect(refused.refusal).toMatchObject({ code: "validation" });
    expect(refused.refusal?.message).toMatch(/^X-Rotta-Hooks: /);
  });

  test("clientInfo selects distinct planning and executing harness renderings", async () => {
    for (const topic of ["planning", "executing"]) {
      const texts = await Promise.all(
        clients.map((clientInfo) => client.tool<string>("prime", { topic }, clientInfo)),
      );
      expect(new Set(texts).size).toBe(clients.length);
    }
  });
});
