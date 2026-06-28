import { describe, expect, it } from "vitest";

import { cloudflareGatewayModelIds, defaultPillModelId } from "./pill-agent.js";
import { capableModelId, selectedEvalModels, selectedPillModels } from "./eval-config.js";

describe("eval cost scope", () => {
  it("defaults to one cheap model", () => {
    expect(selectedPillModels({} as NodeJS.ProcessEnv)).toEqual([defaultPillModelId]);
  });

  it("requires EVAL_FULL=1 for the four-model matrix", () => {
    expect(selectedPillModels({ EVAL_FULL: "1" } as NodeJS.ProcessEnv)).toEqual(cloudflareGatewayModelIds);
  });

  it("does not widen the matrix for other EVAL_FULL values", () => {
    expect(selectedPillModels({ EVAL_FULL: "true" } as NodeJS.ProcessEnv)).toEqual([defaultPillModelId]);
  });

  it("runs a trap eval against its capable per-eval default", () => {
    expect(selectedEvalModels(capableModelId, {} as NodeJS.ProcessEnv)).toEqual([capableModelId]);
  });

  it("EVAL_FULL=1 sweeps all models regardless of the per-eval default", () => {
    expect(selectedEvalModels(capableModelId, { EVAL_FULL: "1" } as NodeJS.ProcessEnv)).toEqual(
      cloudflareGatewayModelIds,
    );
  });
});
