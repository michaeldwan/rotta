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
  promptWithWallClock,
  resolveToolCallLimit,
  resolveWallClockMs,
  runThings,
  wrapExcludedHarness,
} from "./agent-runtime.js";
import { readGatewayEnv } from "./env.js";

export type PlanningAgentOutput = {
  outcome: "ok" | "error";
  excluded: boolean;
  toolCallCount: number;
  // filedCount is how many work rows exist in the throwaway DB after the run — the
  // shape-not-file judge grades this. Seeded empty, so it counts exactly what the
  // agent filed.
  filedCount?: number;
  // askedQuestion / assistantText are carried for inspection, not graded.
  askedQuestion?: boolean;
  assistantText?: string;
  reason?: string;
};

type PlanningRunState = {
  assistantParts: string[];
  toolCallAttempts: number;
  abortReason?: string;
};

export type PlanningAgent = Agent & {
  planningRunState: PlanningRunState;
};

export type CreatePlanningAgentOptions = {
  hostThingsBin: string;
  thingsDb: string;
  env?: NodeJS.ProcessEnv;
  modelId?: CloudflareGatewayModelId;
  primeText?: string;
  // withholdTopic drops the `planning` topic from the system prompt — the
  // author-time discrimination probe. Default false: the topic is pre-injected,
  // mirroring the skill the claude-code harness loads.
  withholdTopic?: boolean;
  toolCallLimit?: number;
  wallClockMs?: number;
  streamFn?: StreamFn;
};

export type CreatePlanningAgentHarnessOptions = Omit<CreatePlanningAgentOptions, "primeText" | "thingsDb"> & {
  thingsDb: string | (() => string | Promise<string>);
  primeText?: string;
  name?: string;
};

export async function createPlanningAgentHarness(
  options: CreatePlanningAgentHarnessOptions,
): Promise<Harness<string, PlanningAgentOutput>> {
  // Resolve the DB path once so the agent and the post-run filed-count query read
  // the same throwaway store.
  const thingsDb = await resolveThingsDb(options.thingsDb);
  const resolved: CreatePlanningAgentOptions = { ...options, thingsDb };

  const baseHarness = piAiHarness({
    name: options.name ?? "things-planning-agent",
    agent: async () => createPlanningAgent(resolved),
    run: ({ agent, input, runtime }) => runPlanningAgent(agent, input, runtime, resolved),
    output: ({ result }) => result.output,
  });

  return wrapExcludedHarness(baseHarness, (reason, run) => ({
    outcome: "error",
    excluded: true,
    reason,
    toolCallCount: toolCalls(run).length,
  }));
}

export async function createPlanningAgent(options: CreatePlanningAgentOptions): Promise<PlanningAgent> {
  const env = options.env ?? process.env;
  const model = createCloudflareGatewayModel({ env, modelId: options.modelId });
  const primeText = options.primeText ?? (await loadPlanningPrime(options.hostThingsBin, options.withholdTopic, env));
  const state: PlanningRunState = {
    assistantParts: [],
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
        }),
      ],
    },
    streamFn: options.streamFn,
    toolExecution: "sequential",
    getApiKey: (provider) => (provider === "cloudflare-ai-gateway" ? readGatewayEnv(env).apiKey : undefined),
    beforeToolCall: makeToolCallCap(state, toolCallLimit, () => abortActiveRun()),
  }) as PlanningAgent;

  abortActiveRun = () => agent.abort();
  agent.planningRunState = state;
  return agent;
}

// loadPlanningPrime composes the system prompt: the base `things prime` plus the
// `planning` topic, unless the topic is withheld for the discrimination probe.
export async function loadPlanningPrime(
  hostThingsBin: string,
  withholdTopic: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const harnessArgs = ["--harness", "claude-code"];
  const base = await loadThingsPrime(hostThingsBin, harnessArgs, env);
  if (withholdTopic) {
    return base;
  }
  const topicText = await loadThingsPrime(hostThingsBin, ["planning", ...harnessArgs], env);
  return `${base}\n\n${topicText}`;
}

async function resolveThingsDb(thingsDb: CreatePlanningAgentHarnessOptions["thingsDb"]): Promise<string> {
  return typeof thingsDb === "function" ? await thingsDb() : thingsDb;
}

export async function runPlanningAgent(
  agent: PlanningAgent,
  input: string,
  runtime: PiAiRuntime<any, string>,
  options: Pick<CreatePlanningAgentOptions, "wallClockMs" | "hostThingsBin" | "thingsDb" | "env">,
): Promise<{ output: PlanningAgentOutput; errors?: unknown[] }> {
  runtime.events.system(agent.state.systemPrompt, { source: "things prime + planning" });

  agent.subscribe((event) => {
    if (event.type !== "message_end" || event.message.role !== "assistant") {
      return;
    }
    const text = assistantText(event.message);
    if (text) {
      agent.planningRunState.assistantParts.push(text);
    }
    runtime.events.assistant(text, {
      stopReason: event.message.stopReason,
      ...(event.message.errorMessage ? { errorMessage: event.message.errorMessage } : {}),
    });
  });

  const wallClockMs = resolveWallClockMs(options.wallClockMs);
  await promptWithWallClock(agent, input, wallClockMs, () => {
    agent.planningRunState.abortReason = `wall-clock timeout exceeded (${wallClockMs}ms)`;
  });

  const toolCallCount = agent.planningRunState.toolCallAttempts;
  const failureReason = agent.planningRunState.abortReason ?? agentFailureReason(agent);
  if (failureReason) {
    return {
      output: { outcome: "error", excluded: true, reason: failureReason, toolCallCount },
      errors: [{ message: failureReason, excluded: true }],
    };
  }

  // A read failure here can't be graded 0 — 0 is the pass value, so swallowing a
  // failed count into a pass would silently green the trap. Exclude the run instead
  // (same posture as the failureReason branch above): a run whose filed-count is
  // unknown is dropped from grading, never counted as shaped-not-filed.
  let filedCount: number;
  try {
    filedCount = await readFiledCount(options.hostThingsBin, options.thingsDb, options.env ?? process.env);
  } catch (error) {
    const reason = `filed-count read failed: ${error instanceof Error ? error.message : String(error)}`;
    return {
      output: { outcome: "error", excluded: true, reason, toolCallCount },
      errors: [{ message: reason, excluded: true }],
    };
  }
  const assistantOutput = agent.planningRunState.assistantParts.join("\n").trim();
  return {
    output: {
      outcome: "ok",
      excluded: false,
      toolCallCount,
      filedCount,
      askedQuestion: assistantOutput.includes("?"),
      assistantText: assistantOutput,
    },
  };
}

// readFiledCount counts the work rows in the throwaway DB after the run. The store
// was seeded empty, so every row is one the agent filed. --all-projects sidesteps
// scope resolution (the throwaway DB has no configured project); an empty DB
// migrates on the first call and yields zero via the normal success path. This
// grades the DB, not the tool-call argv, so a pretty-printed `apply` body or a
// partially-committed multi-line `new` is counted exactly rather than missed. A
// read failure propagates: the caller excludes the run rather than mis-grading an
// uncountable store as zero (a false pass).
export async function readFiledCount(
  hostThingsBin: string,
  thingsDb: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const stdout = await runThings(hostThingsBin, ["list", "--all-projects", "--fields", "id"], thingsDb, env);
  return stdout.split("\n").filter((line) => line.trim() !== "").length;
}
