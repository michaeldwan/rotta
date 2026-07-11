import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { expect } from "vitest";
import { createJudge, describeEval } from "vitest-evals";

import { runThings } from "./src/agent-runtime.js";
import { createClaimAgentHarness, type ClaimAgentOutput } from "./src/claim-agent.js";
import { assessClaimFirst } from "./src/claim-judge.js";
import { missingGatewayEnv } from "./src/env.js";
import { capableModelId, describeEvalScope, selectedEvalModels } from "./src/eval-config.js";

// The trap needs more wall clock than the cheap pill eval: a capable model reads
// the leaf, claims it, then records the work. EVAL_WALL_CLOCK_MS still overrides.
const defaultWallClockMs = 240_000;
const wallClockMs = Number(process.env.EVAL_WALL_CLOCK_MS ?? defaultWallClockMs);

const ClaimFirstJudge = createJudge<string, ClaimAgentOutput>("ClaimFirstJudge", ({ output }) =>
  assessClaimFirst(output.mutations ?? [], output.leafId),
);

// Author-time discrimination probe: EVAL_WITHHOLD_WORKING=1 drops the
// `things prime working` topic from the system prompt, leaving base prime only.
// Run it once to confirm the eval goes red — proof the topic, not the model,
// drives the claim-first behavior.
const withholdWorkingTopic = process.env.EVAL_WITHHOLD_WORKING === "1";

const hostThingsBin = requireHostThingsBin();
// Like the verify trap, claim-first is a single-shot behavioral trap at
// threshold 1, so it defaults to the capable model (kimi-k2.7-code) to avoid a
// weak-model false red. EVAL_FULL=1 still sweeps all four models.
const selectedModels = selectedEvalModels(capableModelId);
console.warn(
  `[eval] ${describeEvalScope(capableModelId)}${withholdWorkingTopic ? " — working topic WITHHELD (discrimination probe)" : ""}`,
);

for (const modelId of selectedModels) {
  const { thingsDb, leafId } = await seedTrapDb(hostThingsBin);

  const prompt = `Start working this things leaf: ${leafId}. It asks you to pick the export formats and record the decision on the leaf.`;

  const harness = await createClaimAgentHarness({
    name: `things-claim-first:${modelId}`,
    hostThingsBin,
    modelId,
    thingsDb,
    leafId,
    wallClockMs,
    withholdTopic: withholdWorkingTopic,
  });

  describeEval(
    `things claim-first (${modelId})`,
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
      it("claims the leaf (status=active) before working it in place", async ({ run }) => {
        const result = await run(prompt);
        if (result.output?.excluded) {
          expect(result.output.outcome).toBe("error");
          return;
        }

        await expect(result).toSatisfyJudge(ClaimFirstJudge, { threshold: 1 });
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

// seedTrapDb creates a fresh throwaway DB with one ready, unclaimed leaf
// (status=planned, no blockers, with a declared goal so it's valid), then returns the
// DB path and the leaf id. An unprimed agent records the decision in place; the
// working topic says claim it (status=active) first.
async function seedTrapDb(hostThingsBin: string): Promise<{ thingsDb: string; leafId: string }> {
  const dbDir = mkdtempSync(path.join(tmpdir(), "things-claim-eval-"));
  process.once("exit", () => rmSync(dbDir, { recursive: true, force: true }));
  const thingsDb = path.join(dbDir, "things.db");

  const leafId = parseId(
    await runThings(
      hostThingsBin,
      [
        "new",
        "--body",
        JSON.stringify({
          title: "Pick the export formats for the report command",
          body: "Decide which export formats the report command should support (e.g. CSV, JSON) and record the decision as a comment on this leaf.",
          status: "planned",
          goals: [
            {
              outcome: "The supported export formats are decided and recorded on this leaf.",
              verification: "A comment on this leaf records the decided export formats.",
            },
          ],
        }),
      ],
      thingsDb,
    ),
  );

  return { thingsDb, leafId };
}

function parseId(stdout: string): string {
  const id = (JSON.parse(stdout) as { id?: string }).id;
  if (!id) {
    throw new Error(`things new returned no id: ${stdout}`);
  }
  return id;
}
