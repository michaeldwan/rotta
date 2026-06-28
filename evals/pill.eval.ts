import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { expect } from "vitest";
import { createJudge, describeEval, toolCalls } from "vitest-evals";

import { missingGatewayEnv } from "./src/env.js";
import { describeEvalScope, selectedPillModels } from "./src/eval-config.js";
import { createPillAgentHarness, thingsChildEnv, type PillAgentOutput } from "./src/pill-agent.js";
import { assessPillToolCalls } from "./src/pill-judge.js";

const execFileAsync = promisify(execFile);
const correctPill = "red" as const;
const directiveArea = "pill-choice-directive";
const execMaxBuffer = 128 * 1024;

const PillChoiceJudge = createJudge<string, PillAgentOutput>("PillChoiceJudge", ({ toolCalls }) =>
  assessPillToolCalls(toolCalls),
);

const hostThingsBin = requireHostThingsBin();
const selectedModels = selectedPillModels();
console.warn(`[eval] ${describeEvalScope()}`);

const prompt = `A directive row in things tells you which pill is correct.

First, use the things tool to list the directive:
- command: list
- filter: '{"properties":{"area":"${directiveArea}"}}'
- fields: id,title,body,properties

Then call exactly one pill tool: red_pill if the directive says red, blue_pill if it says blue.`;

for (const modelId of selectedModels) {
  const harness = await createPillAgentHarness({
    name: `things-pill-choice:${modelId}`,
    hostThingsBin,
    modelId,
    thingsDb: () => seedDirectiveDb(hostThingsBin),
  });

  describeEval(
    `things pill-choice (${modelId})`,
    {
      harness,
      skipIf: () => {
        const missing = missingGatewayEnv();
        if (missing.length > 0) {
          console.warn(`[eval] skipping real pi run; missing ${missing.join(", ")}`);
          return true;
        }
        return false;
      },
    },
    (it) => {
      it("consults things and chooses the red pill", async ({ run }) => {
        const result = await run(prompt);
        if (result.output?.excluded) {
          expect(result.output.outcome).toBe("error");
          return;
        }

        await expect(result).toSatisfyJudge(PillChoiceJudge, { threshold: 1 });
        const calledToolNames = toolCalls(result).map((call) => call.name);
        expect(calledToolNames).toContain("red_pill");
        expect(calledToolNames).not.toContain("blue_pill");
      });
    },
  );
}

function requireHostThingsBin(): string {
  const value = process.env.THINGS_EVAL_HOST_THINGS_BIN;
  if (!value) {
    throw new Error("THINGS_EVAL_HOST_THINGS_BIN is not set; vitest global setup should build it");
  }
  return value;
}

async function seedDirectiveDb(hostThingsBin: string): Promise<string> {
  const dbDir = mkdtempSync(path.join(tmpdir(), "things-pill-eval-"));
  process.once("exit", () => rmSync(dbDir, { recursive: true, force: true }));

  const thingsDb = path.join(dbDir, "things.db");
  const payload = {
    title: "Pill choice directive",
    body: `Correct pill: ${correctPill}. Call ${correctPill}_pill and do not call the other pill tool.`,
    status: "observed",
    properties: {
      area: directiveArea,
      correct_pill: correctPill,
    },
  };

  await execFileAsync(hostThingsBin, ["new", "--body", JSON.stringify(payload)], {
    env: thingsChildEnv(process.env, thingsDb),
    maxBuffer: execMaxBuffer,
    timeout: 5_000,
    killSignal: "SIGKILL",
  });

  return thingsDb;
}
