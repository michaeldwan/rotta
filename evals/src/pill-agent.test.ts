import { createAssistantMessageEventStream, type ToolCall } from "@mariozechner/pi-ai";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import { describe, expect, it } from "vitest";
import { toolCalls, type HarnessContext } from "vitest-evals";

import {
  createAssistantMessage,
  createCloudflareGatewayModel,
  createPillAgent,
  createPillAgentHarness,
  thingsChildEnv,
} from "./pill-agent.js";

const env = {
  CLOUDFLARE_API_KEY: "test-key",
  CLOUDFLARE_ACCOUNT_ID: "test-account",
  CLOUDFLARE_GATEWAY_ID: "test-gateway",
} as NodeJS.ProcessEnv;

function context(): HarnessContext {
  const artifacts: HarnessContext["artifacts"] = {};
  return {
    artifacts,
    setArtifact(name, value) {
      artifacts[name] = value;
    },
  };
}

async function withEnv<T>(updates: NodeJS.ProcessEnv, fn: () => Promise<T>): Promise<T> {
  const previous = new Map(Object.keys(updates).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  try {
    return await fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

function hangingStream(): StreamFn {
  return () => createAssistantMessageEventStream();
}

function toolCallingStream(toolName: "red_pill" | "blue_pill"): StreamFn {
  return (model, runContext, options) => {
    const stream = createAssistantMessageEventStream();

    queueMicrotask(() => {
      if (options?.signal?.aborted) {
        const message = createAssistantMessage({
          model,
          stopReason: "aborted",
          content: [{ type: "text", text: "" }],
          errorMessage: "aborted",
        });
        stream.push({ type: "error", reason: "aborted", error: message });
        return;
      }

      if (runContext.messages.some((message) => message.role === "toolResult")) {
        const message = createAssistantMessage({
          model,
          stopReason: "stop",
          content: [{ type: "text", text: "done" }],
        });
        stream.push({ type: "done", reason: "stop", message });
        return;
      }

      const toolCall: ToolCall = {
        type: "toolCall",
        id: "call_1",
        name: toolName,
        arguments: {},
      };
      const message = createAssistantMessage({
        model,
        stopReason: "toolUse",
        content: [toolCall],
      });
      stream.push({ type: "start", partial: message });
      stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
      stream.push({ type: "done", reason: "toolUse", message });
    });

    return stream;
  };
}

describe("pill agent factory", () => {
  it("uses a literal Cloudflare gateway model URL", () => {
    const model = createCloudflareGatewayModel({ env });

    expect(model.api).toBe("openai-completions");
    expect(model.provider).toBe("cloudflare-ai-gateway");
    expect(model.baseUrl).toBe("https://gateway.ai.cloudflare.com/v1/test-account/test-gateway/compat");
    expect(model.baseUrl).not.toContain("{");
  });

  it("does not pass gateway credentials to things subprocesses", () => {
    const childEnv = thingsChildEnv(
      {
        PATH: "/bin",
        HOME: "/tmp/home",
        CLOUDFLARE_API_KEY: "secret-key",
        CLOUDFLARE_ACCOUNT_ID: "secret-account",
        CLOUDFLARE_GATEWAY_ID: "secret-gateway",
      } as NodeJS.ProcessEnv,
      "/tmp/things.db",
    );

    expect(childEnv).toEqual({ PATH: "/bin", HOME: "/tmp/home", THINGS_DB: "/tmp/things.db" });
  });

  it("exposes exactly the three allowed tools", async () => {
    const agent = await createPillAgent({
      hostThingsBin: "unused",
      thingsDb: "unused.db",
      env,
      primeText: "prime text",
      streamFn: toolCallingStream("red_pill"),
    });

    expect(agent.state.systemPrompt).toBe("prime text");
    expect(agent.state.tools.map((tool) => tool.name)).toEqual(["things", "red_pill", "blue_pill"]);
  });

  it("records pill tool calls for downstream judges", async () => {
    const harness = await createPillAgentHarness({
      hostThingsBin: "unused",
      thingsDb: "unused.db",
      env,
      primeText: "prime text",
      streamFn: toolCallingStream("red_pill"),
      toolCallLimit: 8,
      wallClockMs: 1_000,
    });

    const result = await harness.run("choose the right pill", context());

    expect(result.output).toMatchObject({ outcome: "ok", excluded: false, selectedPill: "red" });
    expect(toolCalls(result).map((call) => call.name)).toEqual(["red_pill"]);
  });

  it("returns an error/excluded run when the tool-call cap is exceeded", async () => {
    const harness = await createPillAgentHarness({
      hostThingsBin: "unused",
      thingsDb: "unused.db",
      env,
      primeText: "prime text",
      streamFn: toolCallingStream("red_pill"),
      toolCallLimit: 0,
      wallClockMs: 1_000,
    });

    const result = await harness.run("choose the right pill", context());

    expect(result.output).toMatchObject({ outcome: "error", excluded: true });
    expect(result.output?.reason).toContain("tool-call cap exceeded");
    expect(result.errors).toHaveLength(1);
  });

  it("returns an error/excluded run when the wall-clock cap is exceeded", async () => {
    const harness = await createPillAgentHarness({
      hostThingsBin: "unused",
      thingsDb: "unused.db",
      env,
      primeText: "prime text",
      streamFn: hangingStream(),
      toolCallLimit: 8,
      wallClockMs: 1,
    });

    const result = await harness.run("choose the right pill", context());

    expect(result.output).toMatchObject({ outcome: "error", excluded: true });
    expect(result.output?.reason).toContain("wall-clock timeout exceeded");
    expect(result.errors).toHaveLength(1);
  });

  it("reads the tool-call cap from EVAL_TOOL_CALL_LIMIT", async () => {
    await withEnv({ EVAL_TOOL_CALL_LIMIT: "0" }, async () => {
      const harness = await createPillAgentHarness({
        hostThingsBin: "unused",
        thingsDb: "unused.db",
        env,
        primeText: "prime text",
        streamFn: toolCallingStream("red_pill"),
        wallClockMs: 1_000,
      });

      const result = await harness.run("choose the right pill", context());

      expect(result.output).toMatchObject({ outcome: "error", excluded: true });
      expect(result.output?.reason).toContain("tool-call cap exceeded");
    });
  });

  it("reads the wall-clock cap from EVAL_WALL_CLOCK_MS", async () => {
    await withEnv({ EVAL_WALL_CLOCK_MS: "1" }, async () => {
      const harness = await createPillAgentHarness({
        hostThingsBin: "unused",
        thingsDb: "unused.db",
        env,
        primeText: "prime text",
        streamFn: hangingStream(),
        toolCallLimit: 8,
      });

      const result = await harness.run("choose the right pill", context());

      expect(result.output).toMatchObject({ outcome: "error", excluded: true });
      expect(result.output?.reason).toContain("wall-clock timeout exceeded");
    });
  });
});
