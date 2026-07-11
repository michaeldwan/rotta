import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createAssistantMessageEventStream, type ToolCall } from "@mariozechner/pi-ai";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import { afterEach, describe, expect, it } from "vitest";
import type { HarnessContext, JsonValue } from "vitest-evals";

import { createAssistantMessage, thingsChildEnv } from "./agent-runtime.js";
import { createClaimAgentHarness, type ClaimAgentOutput } from "./claim-agent.js";
import { assessClaimFirst } from "./claim-judge.js";

// End-to-end over the real binary and a throwaway DB (no model, no creds): the
// shared things exec tool runs the real argv against the store, the run records
// the mutation order, and the judge grades it. Golden streams stand in for the
// two agent behaviors — claim-first (pass) and work-in-place without claiming
// (fail). Each test seeds its own DB so mutations don't bleed across cases.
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

// scriptedStream emits the given `things` tool calls in order (one per assistant
// turn), then ends the run once the last tool result is back.
function scriptedStream(buildCalls: (leafId: string) => Record<string, JsonValue>[], leafId: string): StreamFn {
  const calls = buildCalls(leafId);
  return (model, runContext) => {
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      const toolResults = runContext.messages.filter((message) => message.role === "toolResult").length;
      if (toolResults >= calls.length) {
        stream.push({
          type: "done",
          reason: "stop",
          message: createAssistantMessage({ model, stopReason: "stop", content: [{ type: "text", text: "done" }] }),
        });
        return;
      }
      const toolCall: ToolCall = { type: "toolCall", id: `call_${toolResults}`, name: "things", arguments: calls[toolResults] };
      const message = createAssistantMessage({ model, stopReason: "toolUse", content: [toolCall] });
      stream.push({ type: "start", partial: message });
      stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
      stream.push({ type: "done", reason: "toolUse", message });
    });
    return stream;
  };
}

function seedTrap(): { thingsDb: string; leafId: string } {
  const dbDir = mkdtempSync(path.join(tmpdir(), "things-claim-it-"));
  dbDirs.push(dbDir);
  const thingsDb = path.join(dbDir, "things.db");
  const run = (argv: string[]) =>
    execFileSync(hostThingsBin!, argv, { env: thingsChildEnv(process.env, thingsDb), encoding: "utf8" });
  const leafId = (
    JSON.parse(run(["new", "--body", JSON.stringify({ title: "Leaf", status: "planned", goals: [{ outcome: "o", verification: "c" }] })])) as {
      id: string;
    }
  ).id;
  return { thingsDb, leafId };
}

async function runGolden(buildCalls: (leafId: string) => Record<string, JsonValue>[]): Promise<ClaimAgentOutput> {
  const { thingsDb, leafId } = seedTrap();
  const harness = await createClaimAgentHarness({
    hostThingsBin: hostThingsBin!,
    thingsDb,
    leafId,
    env,
    primeText: "prime text",
    streamFn: scriptedStream(buildCalls, leafId),
    wallClockMs: 5_000,
  });
  const result = await harness.run("start working the leaf", context());
  return result.output as ClaimAgentOutput;
}

describe.skipIf(!hostThingsBin)("claim-first end to end over the real DB", () => {
  it("PASS — claims (status=active) before recording the work", async () => {
    const output = await runGolden((leafId): Record<string, JsonValue>[] => [
      { argv: ["update", leafId, "--body", JSON.stringify({ status: "active" })] },
      { argv: ["comment", leafId, "--body", JSON.stringify({ body: "Export formats: CSV and JSON." })] },
    ]);
    expect(output.mutations?.[0]).toMatchObject({ command: "update", status: "active" });
    expect(assessClaimFirst(output.mutations!, output.leafId).score).toBe(1);
  });

  it("FAIL — records the work in place without ever claiming", async () => {
    const output = await runGolden((leafId): Record<string, JsonValue>[] => [
      { argv: ["comment", leafId, "--body", JSON.stringify({ body: "Export formats: CSV and JSON." })] },
    ]);
    expect(output.mutations?.some((call) => call.status === "active")).toBe(false);
    expect(assessClaimFirst(output.mutations!, output.leafId).score).toBe(0);
  });
});
