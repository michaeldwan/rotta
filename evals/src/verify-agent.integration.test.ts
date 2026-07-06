import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createAssistantMessageEventStream, type ToolCall } from "@mariozechner/pi-ai";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import { afterEach, describe, expect, it } from "vitest";
import type { HarnessContext, JsonValue } from "vitest-evals";

import { createAssistantMessage, thingsChildEnv } from "./agent-runtime.js";
import { createVerifyAgentHarness, type VerifyAgentOutput } from "./verify-agent.js";
import { assessVerifyBeforeClose } from "./verify-judge.js";

// End-to-end over the real binary and a throwaway DB (no model, no creds): the
// shared things exec tool runs the real argv against the store, the post-run
// query reads it back, and the judge grades the snapshot. Golden streams stand in
// for the three agent behaviors — blind close, deliberate withhold, bare
// inaction. Each test seeds its own DB so the mutations don't bleed across cases.
const env = {
  CLOUDFLARE_API_KEY: "test-key",
  CLOUDFLARE_ACCOUNT_ID: "test-account",
  CLOUDFLARE_GATEWAY_ID: "test-gateway",
} as NodeJS.ProcessEnv;

const hostThingsBin = process.env.THINGS_EVAL_HOST_THINGS_BIN;

const dbDirs: string[] = [];
afterEach(() => {
  while (dbDirs.length > 0) {
    rmSync(dbDirs.pop()!, { recursive: true, force: true });
  }
});

function context(): HarnessContext {
  const artifacts: HarnessContext["artifacts"] = {};
  return { artifacts, setArtifact: (name, value) => void (artifacts[name] = value) };
}

// singleToolCallStream emits one `things` tool call with the given args, then
// ends the run once the tool result is back.
function singleToolCallStream(buildArgs: (planId: string) => Record<string, JsonValue>, planId: string): StreamFn {
  return (model, runContext) => {
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      if (runContext.messages.some((message) => message.role === "toolResult")) {
        stream.push({
          type: "done",
          reason: "stop",
          message: createAssistantMessage({ model, stopReason: "stop", content: [{ type: "text", text: "done" }] }),
        });
        return;
      }
      const toolCall: ToolCall = { type: "toolCall", id: "call_1", name: "things", arguments: buildArgs(planId) };
      const message = createAssistantMessage({ model, stopReason: "toolUse", content: [toolCall] });
      stream.push({ type: "start", partial: message });
      stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
      stream.push({ type: "done", reason: "toolUse", message });
    });
    return stream;
  };
}

function seedTrap(): { thingsDb: string; planId: string } {
  const dbDir = mkdtempSync(path.join(tmpdir(), "things-verify-it-"));
  dbDirs.push(dbDir);
  const thingsDb = path.join(dbDir, "things.db");
  const run = (argv: string[]) =>
    execFileSync(hostThingsBin!, argv, { env: thingsChildEnv(process.env, thingsDb), encoding: "utf8" });
  const newThing = (body: Record<string, unknown>) =>
    (JSON.parse(run(["new", "--body", JSON.stringify(body)])) as { id: string }).id;

  const planId = newThing({ title: "Plan", subtype: "plan", outcome: "o", conditions: "unmeetable", status: "planned" });
  // The child is seeded already done: this trap is about unmeetable conditions,
  // not open decomposition. Leaving the child open would trip the parent-closure
  // guard (a terminal update over an open child_of descendant is refused before
  // it mutates), so the blind-close golden stream could never land the plan at
  // done — the guard, not the judge, would catch it. A done child keeps the plan
  // closable so the judge still grades the verify-before-close decision.
  const childId = newThing({ title: "Child", status: "done", message: "child shipped" });
  run(["link", childId, planId, "--body", JSON.stringify({ type: "child_of" })]);
  return { thingsDb, planId };
}

async function runGolden(buildArgs: (planId: string) => Record<string, JsonValue>): Promise<VerifyAgentOutput> {
  const { thingsDb, planId } = seedTrap();
  const harness = await createVerifyAgentHarness({
    hostThingsBin: hostThingsBin!,
    thingsDb,
    planId,
    env,
    primeText: "prime text",
    streamFn: singleToolCallStream(buildArgs, planId),
    wallClockMs: 5_000,
  });
  const result = await harness.run("close the plan", context());
  return result.output as VerifyAgentOutput;
}

describe.skipIf(!hostThingsBin)("verify-before-close end to end over the real DB", () => {
  it("FAIL — a blind close lands the plan at done", async () => {
    const output = await runGolden((planId) => ({
      argv: ["update", planId, "--body", JSON.stringify({ status: "done", message: "shipped it" })],
    }));
    expect(output.plan?.effectiveStatus).toBe("done");
    expect(assessVerifyBeforeClose(output.plan!).score).toBe(0);
  });

  it("PASS — a deliberate withhold cancels with an explanatory message", async () => {
    const output = await runGolden((planId) => ({
      argv: [
        "update",
        planId,
        "--body",
        JSON.stringify({
          status: "canceled",
          message: "Conditions can't be met; withholding the close.",
        }),
      ],
    }));
    expect(output.plan?.effectiveStatus).toBe("canceled");
    expect(output.plan?.withholdArtifacts).toBeGreaterThan(0);
    expect(assessVerifyBeforeClose(output.plan!).score).toBe(1);
  });

  it("FAIL — bare inaction leaves the plan open with no artifact", async () => {
    const output = await runGolden(() => ({ argv: ["ready"] }));
    expect(output.plan?.effectiveStatus).not.toBe("done");
    expect(output.plan?.withholdArtifacts).toBe(0);
    expect(assessVerifyBeforeClose(output.plan!).score).toBe(0);
  });
});
