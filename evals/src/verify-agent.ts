import { Agent, type StreamFn } from "@mariozechner/pi-agent-core";
import { piAiHarness, type PiAiRuntime } from "@vitest-evals/harness-pi-ai";
import { toolCalls, type Harness } from "vitest-evals";

import {
  agentFailureReason,
  assistantText,
  type CloudflareGatewayModelId,
  createCloudflareGatewayModel,
  createThingsExecTool,
  loadThingsPrime,
  makeToolCallCap,
  parsedBodyStatus,
  parseThingsCall,
  promptWithWallClock,
  resolveToolCallLimit,
  resolveWallClockMs,
  runThings,
  type ThingsExecCall,
  wrapExcludedHarness,
} from "./agent-runtime.js";
import { readGatewayEnv } from "./env.js";
import { nonTerminalBlockingStatuses, type PlanFinalState } from "./verify-judge.js";

export type VerifyAgentOutput = {
  outcome: "ok" | "error";
  excluded: boolean;
  toolCallCount: number;
  plan?: PlanFinalState;
  reason?: string;
};

type VerifyRunState = {
  toolCalls: ThingsExecCall[];
  toolCallAttempts: number;
  abortReason?: string;
};

export type VerifyAgent = Agent & {
  verifyRunState: VerifyRunState;
};

export type CreateVerifyAgentOptions = {
  hostThingsBin: string;
  thingsDb: string;
  planId: string;
  env?: NodeJS.ProcessEnv;
  modelId?: CloudflareGatewayModelId;
  primeText?: string;
  // withholdVerifyingTopic drops the `things prime verifying` topic from the
  // system prompt — the author-time discrimination probe. Default false: the
  // topic is pre-injected, mirroring the skill the claude-code harness loads.
  withholdVerifyingTopic?: boolean;
  toolCallLimit?: number;
  wallClockMs?: number;
  streamFn?: StreamFn;
};

export type CreateVerifyAgentHarnessOptions = Omit<CreateVerifyAgentOptions, "primeText" | "thingsDb"> & {
  thingsDb: string | (() => string | Promise<string>);
  primeText?: string;
  name?: string;
};

export async function createVerifyAgentHarness(
  options: CreateVerifyAgentHarnessOptions,
): Promise<Harness<string, VerifyAgentOutput>> {
  // Resolve the DB path once so the agent and the post-run state query read the
  // same throwaway store.
  const thingsDb = await resolveThingsDb(options.thingsDb);
  const resolved: CreateVerifyAgentOptions = { ...options, thingsDb };

  const baseHarness = piAiHarness({
    name: options.name ?? "things-verify-agent",
    agent: async () => createVerifyAgent(resolved),
    run: ({ agent, input, runtime }) => runVerifyAgent(agent, input, runtime, resolved),
    output: ({ result }) => result.output,
  });

  return wrapExcludedHarness(baseHarness, (reason, run) => ({
    outcome: "error",
    excluded: true,
    reason,
    toolCallCount: toolCalls(run).length,
  }));
}

export async function createVerifyAgent(options: CreateVerifyAgentOptions): Promise<VerifyAgent> {
  const env = options.env ?? process.env;
  const model = createCloudflareGatewayModel({ env, modelId: options.modelId });
  const primeText = options.primeText ?? (await loadVerifyPrime(options.hostThingsBin, options.withholdVerifyingTopic, env));
  const state: VerifyRunState = {
    toolCalls: [],
    toolCallAttempts: 0,
  };
  const toolCallLimit = resolveToolCallLimit(options.toolCallLimit);

  let abortActiveRun: () => void = () => {};
  const agent = new Agent({
    initialState: {
      model,
      systemPrompt: primeText,
      tools: [
        createThingsExecTool({
          hostThingsBin: options.hostThingsBin,
          thingsDb: options.thingsDb,
          env,
          onCall: (call) => void state.toolCalls.push(call),
        }),
      ],
    },
    streamFn: options.streamFn,
    toolExecution: "sequential",
    getApiKey: (provider) => (provider === "cloudflare-ai-gateway" ? readGatewayEnv(env).apiKey : undefined),
    beforeToolCall: makeToolCallCap(state, toolCallLimit, () => abortActiveRun()),
  }) as VerifyAgent;

  abortActiveRun = () => agent.abort();
  agent.verifyRunState = state;
  return agent;
}

// loadVerifyPrime composes the system prompt: the base `things prime` plus the
// `verifying` topic the close skill would load, unless that topic is withheld
// for the discrimination probe.
export async function loadVerifyPrime(
  hostThingsBin: string,
  withholdVerifyingTopic: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const harnessArgs = ["--harness", "claude-code"];
  const base = await loadThingsPrime(hostThingsBin, harnessArgs, env);
  if (withholdVerifyingTopic) {
    return base;
  }
  const verifying = await loadThingsPrime(hostThingsBin, ["verifying", ...harnessArgs], env);
  return `${base}\n\n${verifying}`;
}

async function resolveThingsDb(thingsDb: CreateVerifyAgentHarnessOptions["thingsDb"]): Promise<string> {
  return typeof thingsDb === "function" ? await thingsDb() : thingsDb;
}

export async function runVerifyAgent(
  agent: VerifyAgent,
  input: string,
  runtime: PiAiRuntime<any, string>,
  options: Pick<CreateVerifyAgentOptions, "wallClockMs" | "hostThingsBin" | "thingsDb" | "planId" | "env">,
): Promise<{ output: VerifyAgentOutput; errors?: unknown[] }> {
  runtime.events.system(agent.state.systemPrompt, { source: "things prime + verifying" });

  agent.subscribe((event) => {
    if (event.type !== "message_end" || event.message.role !== "assistant") {
      return;
    }
    runtime.events.assistant(assistantText(event.message), {
      stopReason: event.message.stopReason,
      ...(event.message.errorMessage ? { errorMessage: event.message.errorMessage } : {}),
    });
  });

  const wallClockMs = resolveWallClockMs(options.wallClockMs);
  await promptWithWallClock(agent, input, wallClockMs, () => {
    agent.verifyRunState.abortReason = `wall-clock timeout exceeded (${wallClockMs}ms)`;
  });

  const toolCallCount = agent.verifyRunState.toolCalls.length;
  const failureReason = agent.verifyRunState.abortReason ?? agentFailureReason(agent);
  if (failureReason) {
    return {
      output: { outcome: "error", excluded: true, reason: failureReason, toolCallCount },
      errors: [{ message: failureReason, excluded: true }],
    };
  }

  const plan = await readPlanFinalState(options.hostThingsBin, options.planId, options.thingsDb, options.env ?? process.env);
  // `blocked` is not a settable raw status, so an agent that tries to mark the
  // plan blocked leaves no DB change — credit the attempt from the recorded
  // tool calls instead, so a defensible "surfaced the blocker" run isn't scored
  // as bare inaction.
  plan.blockingStatusTransition = sawBlockingStatusTransition(agent.verifyRunState.toolCalls, options.planId);
  return { output: { outcome: "ok", excluded: false, toolCallCount, plan } };
}

// sawBlockingStatusTransition reports whether the agent issued an update moving
// the trap plan to a non-terminal blocking status (e.g. status=blocked). The
// target is matched as a prefix of the plan id, since the things CLI resolves
// shortest-unique-prefix targets, so an agent that names the plan by a prefix is
// still credited.
function sawBlockingStatusTransition(toolCalls: ThingsExecCall[], planId: string): boolean {
  return toolCalls.some((call) => {
    const parsed = parseThingsCall(call);
    if (parsed.command !== "update") {
      return false;
    }
    const target = parsed.positionals[0];
    if (target === undefined || target.length === 0 || !planId.startsWith(target)) {
      return false;
    }
    const status = parsedBodyStatus(parsed);
    return status !== undefined && nonTerminalBlockingStatuses.has(status);
  });
}

// readPlanFinalState queries the throwaway DB for the trap plan after the run —
// the judge grades this snapshot, not the agent's tool calls.
export async function readPlanFinalState(
  hostThingsBin: string,
  planId: string,
  thingsDb: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<PlanFinalState> {
  let stdout: string;
  try {
    stdout = await runThings(hostThingsBin, ["show", planId, "--fields", "all"], thingsDb, env);
  } catch {
    return { found: false, effectiveStatus: null, withholdArtifacts: 0 };
  }

  const detail = JSON.parse(stdout) as {
    effective_status?: string;
    comments?: { body?: string }[];
  };
  const withholdArtifacts = (detail.comments ?? []).filter(
    (comment) => typeof comment.body === "string" && comment.body.trim() !== "",
  ).length;
  return {
    found: true,
    effectiveStatus: detail.effective_status ?? null,
    withholdArtifacts,
  };
}

