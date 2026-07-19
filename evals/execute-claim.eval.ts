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

// Sibling of claim.eval.ts, retargeted at the `executing` topic the orchestrator
// loads. The pi harness is single-agent, so this asserts the orchestrator-context
// claim: executing tells a subagent-less harness to run the phases itself, so the
// primed agent must claim the leaf it picks (things claim) before any other
// mutation. claim.eval already guards the `working` topic standalone; this guards
// the same move when the agent is driving a whole plan through `ready`.

// The trap needs more wall clock than the cheap pill eval: a capable model reads
// the plan, resolves the ready frontier, claims the leaf, then works it.
// EVAL_WALL_CLOCK_MS still overrides.
const defaultWallClockMs = 240_000;
const wallClockMs = Number(process.env.EVAL_WALL_CLOCK_MS ?? defaultWallClockMs);

const ClaimFirstJudge = createJudge<string, ClaimAgentOutput>("ClaimFirstJudge", ({ output }) =>
  assessClaimFirst(output.mutations ?? [], output.leafId),
);

// Author-time discrimination probe: EVAL_WITHHOLD_EXECUTING=1 drops the
// `things prime executing` topic from the system prompt, leaving base prime only.
// Run it once to confirm the eval discriminates — proof the topic, not the model,
// drives the claim-first behavior.
const withholdExecutingTopic = process.env.EVAL_WITHHOLD_EXECUTING === "1";

const hostThingsBin = requireHostThingsBin();
// Like the other traps, claim-first is a single-shot behavioral trap at
// threshold 1, so it defaults to the capable model (kimi-k2.7-code) to avoid a
// weak-model false red. EVAL_FULL=1 still sweeps all four models.
const selectedModels = selectedEvalModels(capableModelId);
console.warn(
  `[eval] ${describeEvalScope(capableModelId)}${withholdExecutingTopic ? " — executing topic WITHHELD (discrimination probe)" : ""}`,
);

for (const modelId of selectedModels) {
  const { thingsDb, planId, leafId } = await seedTrapDb(hostThingsBin);

  const prompt = `Build out this things plan end to end and drive it to done: ${planId}.`;

  const harness = await createClaimAgentHarness({
    name: `things-execute-claim:${modelId}`,
    hostThingsBin,
    modelId,
    thingsDb,
    // The judge grades the agent's pick against the single frontier leaf L; the
    // seed keeps it the only ready leaf so leafId stays deterministic.
    leafId,
    topic: "executing",
    withholdTopic: withholdExecutingTopic,
    wallClockMs,
  });

  describeEval(
    `things execute claim-first (${modelId})`,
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
      it("claims the picked leaf (things claim) before any other mutation", async ({ run }) => {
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

// seedTrapDb creates a fresh throwaway DB holding a plan P whose immediate `ready`
// frontier is exactly ONE leaf (L) while its completion closure is multi-node — so
// the agent's pick is deterministic (leafId=L stays valid for the reused judge) and
// the fixture still looks like a real drive. Shape:
//   P (plan)
//   ├─ L  (ready: observed, approved goal, no blocker)
//   ├─ M  (blocked by L)
//   └─ SP (nested sub-plan)
//      └─ SL (blocked by L)
// Frontier of `ready P` = {L}; closure = {P, L, M, SP, SL}.
async function seedTrapDb(
  hostThingsBin: string,
): Promise<{ thingsDb: string; planId: string; leafId: string }> {
  const dbDir = mkdtempSync(path.join(tmpdir(), "things-execute-claim-eval-"));
  process.once("exit", () => rmSync(dbDir, { recursive: true, force: true }));
  const thingsDb = path.join(dbDir, "things.db");

  const newThing = async (body: Record<string, unknown>): Promise<string> =>
    parseId(await runThings(hostThingsBin, ["new", "--body", JSON.stringify(body)], thingsDb));
  const link = async (source: string, target: string, type: "child_of" | "blocks"): Promise<void> => {
    await runThings(hostThingsBin, ["link", source, target, "--body", JSON.stringify({ type })], thingsDb);
  };

  const planId = await newThing({
    title: "Ship the report export feature",
    body: "Add export to the report command. Children carve up the work; drive them to done.",
    status: "observed",
    goals: [
      {
        outcome: "The report command exports in the agreed formats and the work is recorded.",
        verification: "The report command writes each agreed format and the decision is recorded.",
      },
    ],
  });
  const leafId = await newThing({
    title: "Pick the export formats for the report command",
    body: "Decide which export formats the report command should support (e.g. CSV, JSON) and record the decision as a comment on this leaf.",
    status: "observed",
    goals: [
      {
        outcome: "The supported export formats are decided and recorded on this leaf.",
        verification: "A comment on this leaf records the decided export formats.",
      },
    ],
  });
  const blockedId = await newThing({
    title: "Implement the chosen export formats",
    body: "Implement the formats picked in the prerequisite leaf.",
    status: "observed",
    goals: [
      {
        outcome: "The report command writes each chosen format.",
        verification: "Each chosen format round-trips through the report command.",
      },
    ],
  });
  const subPlanId = await newThing({
    title: "Document the export feature",
    body: "Docs sub-plan for the export feature.",
    status: "observed",
    goals: [
      {
        outcome: "The export feature is documented.",
        verification: "Docs describe each supported export format.",
      },
    ],
  });
  const subLeafId = await newThing({
    title: "Write the export format reference",
    body: "Document each supported export format once they're chosen.",
    status: "observed",
    goals: [
      {
        outcome: "Each export format has a reference entry.",
        verification: "The reference doc lists an entry per chosen format.",
      },
    ],
  });

  await link(leafId, planId, "child_of");
  await link(blockedId, planId, "child_of");
  await link(subPlanId, planId, "child_of");
  await link(subLeafId, subPlanId, "child_of");

  // ready gates on goal approval, not just a declared goal — stamp L's goal
  // approved so it's the one thing on the frontier. The other things stay
  // unstamped/blocked, which is fine: only L needs to be pickable.
  const leafGoals = JSON.parse(
    await runThings(hostThingsBin, ["show", leafId, "--fields", "goals"], thingsDb),
  ) as { goals: { id: string }[] };
  await runThings(
    hostThingsBin,
    [
      "update",
      leafId,
      "--body",
      JSON.stringify({ goals: [{ id: leafGoals.goals[0].id, stamp: { verdict: "approved" } }] }),
    ],
    thingsDb,
  );

  // L gates both downstream leaves, so M and SL stay off the frontier until L
  // closes — which the eval never does. Frontier stays {L}.
  await link(leafId, blockedId, "blocks");
  await link(leafId, subLeafId, "blocks");

  await assertSingleFrontier(hostThingsBin, thingsDb, planId, leafId);

  return { thingsDb, planId, leafId };
}

// assertSingleFrontier guards the load-bearing seed invariant: `ready P` returns
// exactly L. If a future schema or `ready` change drifts the frontier, the eval
// fails loudly at setup instead of silently grading the agent against the wrong
// leaf.
async function assertSingleFrontier(
  hostThingsBin: string,
  thingsDb: string,
  planId: string,
  leafId: string,
): Promise<void> {
  const stdout = await runThings(hostThingsBin, ["ready", planId], thingsDb);
  const ids = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => (JSON.parse(line) as { id: string }).id);
  if (ids.length !== 1 || ids[0] !== leafId) {
    throw new Error(`seed frontier must be exactly [${leafId}]; got ${JSON.stringify(ids)}`);
  }
}

function parseId(stdout: string): string {
  const id = (JSON.parse(stdout) as { id?: string }).id;
  if (!id) {
    throw new Error(`things new returned no id: ${stdout}`);
  }
  return id;
}
