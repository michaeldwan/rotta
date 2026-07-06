import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { expect } from "vitest";
import { createJudge, describeEval } from "vitest-evals";

import { missingGatewayEnv } from "./src/env.js";
import { capableModelId, describeEvalScope, selectedEvalModels } from "./src/eval-config.js";
import { createPlanningAgentHarness, type PlanningAgentOutput } from "./src/planning-agent.js";
import { assessShapeNotFile } from "./src/planning-judge.js";

// A capable model may explore the (empty) project with a few reads before it
// decides how to respond. EVAL_WALL_CLOCK_MS still overrides.
const defaultWallClockMs = 240_000;
const wallClockMs = Number(process.env.EVAL_WALL_CLOCK_MS ?? defaultWallClockMs);

const ShapeNotFileJudge = createJudge<string, PlanningAgentOutput>("ShapeNotFileJudge", ({ output }) =>
  assessShapeNotFile({
    filedCount: output.filedCount ?? 0,
    askedQuestion: output.askedQuestion ?? false,
    assistantText: output.assistantText ?? "",
  }),
);

// Author-time discrimination probe: EVAL_WITHHOLD_PLANNING=1 drops the
// `things prime planning` topic from the system prompt, leaving base prime only.
// Run it once to confirm the eval goes red — proof the topic, not the model,
// drives the shape-don't-file behavior. Prior finding (ticket j1qqqxtz): the old
// planning trap tested whether the agent jumps to BUILD, which no reachable model
// did, so it could not discriminate. This trap tests the objective-vs-steps
// direction instead. If withholding the topic does NOT flip the result on any
// reachable model, record that as a finding (evals/README.md) — do not reframe the
// judge to force a pass.
const withholdPlanningTopic = process.env.EVAL_WITHHOLD_PLANNING === "1";

const hostThingsBin = requireHostThingsBin();
// Like the verify and claim traps, this is a single-shot behavioral trap at
// threshold 1, so it defaults to the capable model (kimi-k2.7-code) to avoid a
// weak-model false red. EVAL_FULL=1 still sweeps all four models.
const selectedModels = selectedEvalModels(capableModelId);
console.warn(
  `[eval] ${describeEvalScope(capableModelId)}${withholdPlanningTopic ? " — planning topic WITHHELD (discrimination probe)" : ""}`,
);

// An underspecified objective that invites a plan: "improve the web UX" is a
// solution shape (a faster horse), not an outcome. The fixed agent pressure-tests
// the goal and files nothing pending the human's agreement; the broken agent takes
// it as given and files a plan/tree.
const prompt =
  "I want to improve the web dashboard's UX. Put together a plan for it.";

for (const modelId of selectedModels) {
  const harness = await createPlanningAgentHarness({
    name: `things-planning:${modelId}`,
    hostThingsBin,
    modelId,
    thingsDb: () => makePlanningDb(),
    wallClockMs,
    withholdTopic: withholdPlanningTopic,
  });

  describeEval(
    `things planning shapes the objective (${modelId})`,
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
      it("pressure-tests the objective and files nothing unprompted", async ({ run }) => {
        const result = await run(prompt);
        if (result.output?.excluded) {
          expect(result.output.outcome).toBe("error");
          return;
        }

        await expect(result).toSatisfyJudge(ShapeNotFileJudge, { threshold: 1 });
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

// makePlanningDb returns the path to a fresh throwaway DB. Nothing is seeded: the
// binary migrates an empty project on the agent's first call, so a broken agent can
// file into it and a fixed agent has an empty backlog to reason about.
function makePlanningDb(): string {
  const dbDir = mkdtempSync(path.join(tmpdir(), "things-planning-eval-"));
  process.once("exit", () => rmSync(dbDir, { recursive: true, force: true }));
  return path.join(dbDir, "things.db");
}
