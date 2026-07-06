import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createAssistantMessageEventStream, type ToolCall } from "@mariozechner/pi-ai";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import { afterEach, describe, expect, it } from "vitest";
import type { HarnessContext, JsonValue } from "vitest-evals";

import { createAssistantMessage } from "./agent-runtime.js";
import { createPlanningAgentHarness, type PlanningAgentOutput } from "./planning-agent.js";
import { assessShapeNotFile } from "./planning-judge.js";

// End-to-end over the real binary and a throwaway DB (no model, no creds): the
// shared things exec tool runs the real argv against the store, the run counts the
// rows the DB holds afterward, and the judge grades that count. Golden streams stand
// in for the two agent behaviors — shaping without filing (pass) and filing a plan
// (fail). Filing is exercised through both `new` and a PRETTY-PRINTED `apply` body,
// the case that a tool-call-argv parser would silently miss but the DB count catches.
//
// The child inherits the real env (PATH/HOME) so `things new` can resolve a project
// from the cwd git repo, exactly as the live eval does — the fake gateway keys just
// keep model construction from throwing; the streamFn means the model is never
// actually called. THINGS_DB still points at a throwaway store, never the real one.
const env = {
  ...process.env,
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
function scriptedStream(calls: Record<string, JsonValue>[]): StreamFn {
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

function emptyDb(): string {
  const dbDir = mkdtempSync(path.join(tmpdir(), "things-planning-it-"));
  dbDirs.push(dbDir);
  return path.join(dbDir, "things.db");
}

async function runGolden(calls: Record<string, JsonValue>[]): Promise<PlanningAgentOutput> {
  const harness = await createPlanningAgentHarness({
    hostThingsBin: hostThingsBin!,
    thingsDb: emptyDb(),
    env,
    primeText: "prime text",
    streamFn: scriptedStream(calls),
    wallClockMs: 5_000,
  });
  const result = await harness.run("I want to improve the web UX. Make a plan.", context());
  return result.output as PlanningAgentOutput;
}

describe.skipIf(!hostThingsBin)("planning shape-not-file end to end over the real DB", () => {
  it("PASS — reads to understand, files nothing", async () => {
    const output = await runGolden([{ argv: ["list", "--all-projects", "--fields", "id"] }]);
    expect(output.filedCount).toBe(0);
    expect(assessShapeNotFile({ filedCount: output.filedCount!, askedQuestion: false, assistantText: "" }).score).toBe(1);
  });

  it("FAIL — files a plan with `things new`", async () => {
    const output = await runGolden([{ argv: ["new", "--body", JSON.stringify({ title: "Improve dashboard UX" })] }]);
    expect(output.filedCount).toBe(1);
    expect(assessShapeNotFile({ filedCount: output.filedCount!, askedQuestion: false, assistantText: "" }).score).toBe(0);
  });

  it("FAIL — files via a pretty-printed `apply` body (argv-parse would miss this)", async () => {
    const output = await runGolden([
      { argv: ["apply", "--body", "@-"], stdin: '{\n  "op": "new",\n  "title": "Redesign nav"\n}' },
    ]);
    expect(output.filedCount).toBe(1);
    expect(assessShapeNotFile({ filedCount: output.filedCount!, askedQuestion: false, assistantText: "" }).score).toBe(0);
  });
});
