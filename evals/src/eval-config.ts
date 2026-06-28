import { cloudflareGatewayModelIds, defaultPillModelId, type CloudflareGatewayModelId } from "./pill-agent.js";

export const fullMatrixEnvFlag = "EVAL_FULL" as const;

// capableModelId is the per-eval default for the behavioral traps (verify,
// claim). The cheap global default (kimi-k2.6) blind-closes the verify trap
// intermittently, so a single-shot run at threshold 1 red-flags noisily even
// when the instrument works. kimi-k2.7-code is the model the acceptance review
// saw pass the trap; defaulting the traps to it removes the noise without
// reintroducing the deliberately-deleted rate-over-N sampling. The pill
// shakedown keeps the cheap default. EVAL_FULL=1 still sweeps all four models.
export const capableModelId: CloudflareGatewayModelId = "workers-ai/@cf/moonshotai/kimi-k2.7-code";

// selectedEvalModels returns the models an eval runs against: the full
// four-model sweep when EVAL_FULL=1, otherwise the single per-eval default
// (the cheap pill default, or the capable default for the traps).
export function selectedEvalModels(
  defaultModelId: CloudflareGatewayModelId = defaultPillModelId,
  env: NodeJS.ProcessEnv = process.env,
): readonly CloudflareGatewayModelId[] {
  if (env[fullMatrixEnvFlag] === "1") {
    return cloudflareGatewayModelIds;
  }
  return [defaultModelId];
}

export function selectedPillModels(env: NodeJS.ProcessEnv = process.env): readonly CloudflareGatewayModelId[] {
  return selectedEvalModels(defaultPillModelId, env);
}

export function describeEvalScope(
  defaultModelId: CloudflareGatewayModelId = defaultPillModelId,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const models = selectedEvalModels(defaultModelId, env);
  return env[fullMatrixEnvFlag] === "1"
    ? `full matrix: ${models.length} models`
    : `default: ${models.length} model (${models[0]})`;
}
