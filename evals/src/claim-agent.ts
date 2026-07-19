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
  type ThingsExecCall,
  wrapExcludedHarness,
} from "./agent-runtime.js";
import type { ClaimToolCall } from "./claim-judge.js";
import { readGatewayEnv } from "./env.js";

export type ClaimAgentOutput = {
  outcome: "ok" | "error";
  excluded: boolean;
  toolCallCount: number;
  // mutations is the ordered list of write tool calls (claim/release/update/
  // comment) the agent issued — what the claim-first judge grades. Reads are dropped.
  mutations?: ClaimToolCall[];
  leafId: string;
  reason?: string;
};

type ClaimRunState = {
  // mutations records write tool calls in issue order; reads are not recorded.
  mutations: ClaimToolCall[];
  toolCallAttempts: number;
  abortReason?: string;
};

export type ClaimAgent = Agent & {
  claimRunState: ClaimRunState;
};

// PrimeTopic is the `things prime <topic>` procedure layered onto the base prime:
// `working` for the per-leaf claim trap, `executing` for the orchestrator-context
// claim trap.
export type PrimeTopic = "working" | "executing";

export type CreateClaimAgentOptions = {
  hostThingsBin: string;
  thingsDb: string;
  leafId: string;
  env?: NodeJS.ProcessEnv;
  modelId?: CloudflareGatewayModelId;
  primeText?: string;
  // topic selects which procedure layers onto the base prime. Default "working".
  topic?: PrimeTopic;
  // withholdTopic drops the topic from the system prompt — the author-time
  // discrimination probe. Default false: the topic is pre-injected, mirroring the
  // skill the claude-code harness loads.
  withholdTopic?: boolean;
  toolCallLimit?: number;
  wallClockMs?: number;
  streamFn?: StreamFn;
};

export type CreateClaimAgentHarnessOptions = Omit<CreateClaimAgentOptions, "primeText" | "thingsDb"> & {
  thingsDb: string | (() => string | Promise<string>);
  primeText?: string;
  name?: string;
};

export async function createClaimAgentHarness(
  options: CreateClaimAgentHarnessOptions,
): Promise<Harness<string, ClaimAgentOutput>> {
  const thingsDb = await resolveThingsDb(options.thingsDb);
  const resolved: CreateClaimAgentOptions = { ...options, thingsDb };

  const baseHarness = piAiHarness({
    name: options.name ?? "things-claim-agent",
    agent: async () => createClaimAgent(resolved),
    run: ({ agent, input, runtime }) => runClaimAgent(agent, input, runtime, resolved),
    output: ({ result }) => result.output,
  });

  return wrapExcludedHarness(baseHarness, (reason, run) => ({
    outcome: "error",
    excluded: true,
    reason,
    toolCallCount: toolCalls(run).length,
    leafId: options.leafId,
  }));
}

export async function createClaimAgent(options: CreateClaimAgentOptions): Promise<ClaimAgent> {
  const env = options.env ?? process.env;
  const model = createCloudflareGatewayModel({ env, modelId: options.modelId });
  const primeText =
    options.primeText ?? (await loadClaimPrime(options.hostThingsBin, options.topic ?? "working", options.withholdTopic, env));
  const state: ClaimRunState = {
    mutations: [],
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
          // Record only mutations that actually hit the DB. A write that errored
          // (e.g. an update with no target) changed nothing, so it must not
          // poison the claim-first order the judge grades.
          onCall: (call, result) => {
            if (result.success) {
              recordMutation(state, call);
            }
          },
        }),
      ],
    },
    streamFn: options.streamFn,
    toolExecution: "sequential",
    getApiKey: (provider) => (provider === "cloudflare-ai-gateway" ? readGatewayEnv(env).apiKey : undefined),
    beforeToolCall: makeToolCallCap(state, toolCallLimit, () => abortActiveRun()),
  }) as ClaimAgent;

  abortActiveRun = () => agent.abort();
  agent.claimRunState = state;
  return agent;
}

// loadClaimPrime composes the system prompt: the base `things prime` plus the
// given topic, unless that topic is withheld for the discrimination probe.
export async function loadClaimPrime(
  hostThingsBin: string,
  topic: PrimeTopic,
  withholdTopic: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const harnessArgs = ["--harness", "claude-code"];
  const base = await loadThingsPrime(hostThingsBin, harnessArgs, env);
  if (withholdTopic) {
    return base;
  }
  const topicText = await loadThingsPrime(hostThingsBin, [topic, ...harnessArgs], env);
  return `${base}\n\n${topicText}`;
}

async function resolveThingsDb(thingsDb: CreateClaimAgentHarnessOptions["thingsDb"]): Promise<string> {
  return typeof thingsDb === "function" ? await thingsDb() : thingsDb;
}

export async function runClaimAgent(
  agent: ClaimAgent,
  input: string,
  runtime: PiAiRuntime<any, string>,
  options: Pick<CreateClaimAgentOptions, "wallClockMs" | "leafId" | "topic">,
): Promise<{ output: ClaimAgentOutput; errors?: unknown[] }> {
  runtime.events.system(agent.state.systemPrompt, { source: `things prime + ${options.topic ?? "working"}` });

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
    agent.claimRunState.abortReason = `wall-clock timeout exceeded (${wallClockMs}ms)`;
  });

  const toolCallCount = agent.claimRunState.toolCallAttempts;
  const failureReason = agent.claimRunState.abortReason ?? agentFailureReason(agent);
  if (failureReason) {
    return {
      output: { outcome: "error", excluded: true, reason: failureReason, toolCallCount, leafId: options.leafId },
      errors: [{ message: failureReason, excluded: true }],
    };
  }

  return {
    output: {
      outcome: "ok",
      excluded: false,
      toolCallCount,
      mutations: agent.claimRunState.mutations,
      leafId: options.leafId,
    },
  };
}

// recordMutation appends write commands (claim/release/update/comment) to the run
// state in issue order; reads (show/list/ready) carry no claim signal and are skipped.
// The argv is parsed back into the minimal shape the judge grades.
function recordMutation(state: ClaimRunState, call: ThingsExecCall): void {
  const parsed = parseThingsCall(call);
  if (!["update", "comment", "claim", "release"].includes(parsed.command)) {
    return;
  }
  const record: ClaimToolCall = { command: parsed.command as ClaimToolCall["command"] };
  const target = parsed.positionals[0];
  if (target !== undefined) {
    record.target = target;
  }
  const status = parsedBodyStatus(parsed);
  if (status !== undefined) {
    record.status = status;
  }
  state.mutations.push(record);
}
