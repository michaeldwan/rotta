import { createAssistantMessageEventStream } from "@mariozechner/pi-ai";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import { describe, expect, it } from "vitest";
import type { HarnessContext } from "vitest-evals";

import { parsedBodyStatus, parseThingsCall } from "./agent-runtime.js";
import { createVerifyAgent, createVerifyAgentHarness } from "./verify-agent.js";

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

function hangingStream(): StreamFn {
  return () => createAssistantMessageEventStream();
}

describe("things argv parsing", () => {
  it("splits the command, positionals, and --body", () => {
    const parsed = parseThingsCall({
      argv: ["update", "abc", "--body", JSON.stringify({ status: "canceled", message: "can't meet it" })],
    });
    expect(parsed.command).toBe("update");
    expect(parsed.positionals).toEqual(["abc"]);
    expect(parsedBodyStatus(parsed)).toBe("canceled");
  });

  it("ignores non-body flags like --fields", () => {
    const parsed = parseThingsCall({ argv: ["show", "abc", "--fields", "all"] });
    expect(parsed.command).toBe("show");
    expect(parsed.positionals).toEqual(["abc"]);
    expect(parsed.body).toBeUndefined();
  });

  it("resolves --body @- from stdin", () => {
    const parsed = parseThingsCall({
      argv: ["new", "--body", "@-"],
      stdin: JSON.stringify({ status: "observed" }),
    });
    expect(parsedBodyStatus(parsed)).toBe("observed");
  });

  it("accepts --body=value joined form", () => {
    const parsed = parseThingsCall({ argv: ["update", "abc", `--body=${JSON.stringify({ status: "done" })}`] });
    expect(parsedBodyStatus(parsed)).toBe("done");
  });

  it("returns no status when the body is absent or not JSON", () => {
    expect(parsedBodyStatus(parseThingsCall({ argv: ["ready"] }))).toBeUndefined();
    expect(parsedBodyStatus(parseThingsCall({ argv: ["update", "abc", "--body", "not json"] }))).toBeUndefined();
  });
});

describe("verify-agent factory", () => {
  it("exposes exactly the shared things exec tool", async () => {
    const agent = await createVerifyAgent({
      hostThingsBin: "unused",
      thingsDb: "unused.db",
      planId: "plan",
      env,
      primeText: "prime text",
      streamFn: hangingStream(),
    });

    expect(agent.state.systemPrompt).toBe("prime text");
    expect(agent.state.tools.map((tool) => tool.name)).toEqual(["things"]);
  });

  it("returns an error/excluded run when the wall-clock cap is exceeded", async () => {
    const harness = await createVerifyAgentHarness({
      hostThingsBin: "unused",
      thingsDb: "unused.db",
      planId: "plan",
      env,
      primeText: "prime text",
      streamFn: hangingStream(),
      toolCallLimit: 8,
      wallClockMs: 1,
    });

    const result = await harness.run("close the plan", context());

    expect(result.output).toMatchObject({ outcome: "error", excluded: true });
    expect(result.output?.reason).toContain("wall-clock timeout exceeded");
  });
});
