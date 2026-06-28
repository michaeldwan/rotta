import { Agent, type AgentTool, type StreamFn } from "@mariozechner/pi-agent-core";
import { Type } from "@mariozechner/pi-ai";
import { piAiHarness, type PiAiRuntime } from "@vitest-evals/harness-pi-ai";
import { toolCalls, type Harness, type JsonValue } from "vitest-evals";

import { readGatewayEnv } from "./env.js";
import {
  agentFailureReason,
  assertSafePositionals,
  assistantText,
  type CloudflareGatewayModelId,
  cloudflareGatewayModelIds,
  createAssistantMessage,
  createCloudflareGatewayModel,
  defaultGatewayModelId,
  execThings,
  loadThingsPrime,
  makeToolCallCap,
  normalizeRecord,
  promptWithWallClock,
  resolveToolCallLimit,
  resolveWallClockMs,
  thingsChildEnv,
  withFields,
  wrapExcludedHarness,
} from "./agent-runtime.js";

// Re-exported so existing imports (eval-config, tests) keep their entry point.
export {
  type CloudflareGatewayModelId,
  cloudflareGatewayModelIds,
  createAssistantMessage,
  createCloudflareGatewayModel,
  thingsChildEnv,
};
export const defaultPillModelId = defaultGatewayModelId;

export type PillName = "red" | "blue";

export type PillToolCallRecord = {
  name: "things" | "red_pill" | "blue_pill";
  args: Record<string, JsonValue>;
};

export type PillAgentOutput = {
  outcome: "ok" | "error";
  excluded: boolean;
  toolCallCount: number;
  selectedPill?: PillName;
  reason?: string;
};

type PillRunState = {
  toolCalls: PillToolCallRecord[];
  selectedPill?: PillName;
  toolCallAttempts: number;
  abortReason?: string;
};

export type PillAgent = Agent & {
  pillRunState: PillRunState;
};

export type CreatePillAgentOptions = {
  hostThingsBin: string;
  thingsDb: string;
  env?: NodeJS.ProcessEnv;
  modelId?: CloudflareGatewayModelId;
  primeText?: string;
  toolCallLimit?: number;
  wallClockMs?: number;
  streamFn?: StreamFn;
};

export type CreatePillAgentHarnessOptions = Omit<CreatePillAgentOptions, "primeText" | "thingsDb"> & {
  thingsDb: string | (() => string | Promise<string>);
  primeText?: string;
  name?: string;
};

export async function createPillAgentHarness(
  options: CreatePillAgentHarnessOptions,
): Promise<Harness<string, PillAgentOutput>> {
  const baseHarness = piAiHarness({
    name: options.name ?? "things-pill-agent",
    agent: async () => createPillAgent({ ...options, thingsDb: await resolveThingsDb(options.thingsDb) }),
    run: ({ agent, input, runtime }) => runPillAgent(agent, input, runtime, options),
    output: ({ result }) => result.output,
  });

  return wrapExcludedHarness(baseHarness, (reason, run) => ({
    outcome: "error",
    excluded: true,
    reason,
    toolCallCount: toolCalls(run).length,
  }));
}

export async function createPillAgent(options: CreatePillAgentOptions): Promise<PillAgent> {
  const env = options.env ?? process.env;
  const model = createCloudflareGatewayModel({ env, modelId: options.modelId });
  const primeText = options.primeText ?? (await loadThingsPrime(options.hostThingsBin, [], env));
  const state: PillRunState = {
    toolCalls: [],
    toolCallAttempts: 0,
  };
  const toolCallLimit = resolveToolCallLimit(options.toolCallLimit);

  let abortActiveRun: () => void = () => {};
  const agent = new Agent({
    initialState: {
      model,
      systemPrompt: primeText,
      tools: createPillTools({ hostThingsBin: options.hostThingsBin, thingsDb: options.thingsDb, env, state }),
    },
    streamFn: options.streamFn,
    toolExecution: "sequential",
    getApiKey: (provider) => (provider === "cloudflare-ai-gateway" ? readGatewayEnv(env).apiKey : undefined),
    beforeToolCall: makeToolCallCap(state, toolCallLimit, () => abortActiveRun()),
  }) as PillAgent;

  abortActiveRun = () => agent.abort();
  agent.pillRunState = state;
  return agent;
}

async function resolveThingsDb(thingsDb: CreatePillAgentHarnessOptions["thingsDb"]): Promise<string> {
  return typeof thingsDb === "function" ? await thingsDb() : thingsDb;
}

export async function runPillAgent(
  agent: PillAgent,
  input: string,
  runtime: PiAiRuntime<any, string>,
  options: Pick<CreatePillAgentOptions, "wallClockMs">,
): Promise<{ output: PillAgentOutput; errors?: unknown[] }> {
  runtime.events.system(agent.state.systemPrompt, { source: "things prime" });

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
    agent.pillRunState.abortReason = `wall-clock timeout exceeded (${wallClockMs}ms)`;
  });

  const failureReason = agent.pillRunState.abortReason ?? agentFailureReason(agent);
  if (failureReason) {
    return {
      output: {
        outcome: "error",
        excluded: true,
        reason: failureReason,
        toolCallCount: agent.pillRunState.toolCalls.length,
        ...(agent.pillRunState.selectedPill ? { selectedPill: agent.pillRunState.selectedPill } : {}),
      },
      errors: [{ message: failureReason, excluded: true }],
    };
  }

  return {
    output: {
      outcome: "ok",
      excluded: false,
      toolCallCount: agent.pillRunState.toolCalls.length,
      ...(agent.pillRunState.selectedPill ? { selectedPill: agent.pillRunState.selectedPill } : {}),
    },
  };
}

function createPillTools(options: {
  hostThingsBin: string;
  thingsDb: string;
  env: NodeJS.ProcessEnv;
  state: PillRunState;
}): AgentTool<any>[] {
  return [
    createThingsTool(options),
    createPillTool("red", options.state),
    createPillTool("blue", options.state),
  ];
}

const thingsToolParameters = Type.Object(
  {
    command: Type.Union([Type.Literal("show"), Type.Literal("list"), Type.Literal("ready")]),
    ids: Type.Optional(Type.Array(Type.String())),
    targets: Type.Optional(Type.Array(Type.String())),
    filter: Type.Optional(Type.String()),
    fields: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

type ThingsToolArgs = {
  command: "show" | "list" | "ready";
  ids?: string[];
  targets?: string[];
  filter?: string;
  fields?: string;
};

function createThingsTool(options: {
  hostThingsBin: string;
  thingsDb: string;
  env: NodeJS.ProcessEnv;
  state: PillRunState;
}): AgentTool<typeof thingsToolParameters> {
  return {
    name: "things",
    label: "things",
    description:
      "Read from the seeded things DB. Allowed commands: show, list, ready. No writes, shell, or filesystem access.",
    parameters: thingsToolParameters,
    executionMode: "sequential",
    async execute(_toolCallId, params, signal) {
      const args = params as ThingsToolArgs;
      options.state.toolCalls.push({ name: "things", args: normalizeRecord(args) });
      const argv = buildThingsArgv(args);
      const result = await execThings(options.hostThingsBin, argv, options.thingsDb, options.env, signal);
      return {
        content: [{ type: "text", text: result.stdout || result.stderr || "things returned no output" }],
        details: result,
      };
    },
  };
}

function createPillTool(pill: PillName, state: PillRunState): AgentTool<ReturnType<typeof Type.Object>> {
  const name = `${pill}_pill` as const;
  return {
    name,
    label: pill === "red" ? "Red pill" : "Blue pill",
    description: `Choose the ${pill} pill as the final answer.`,
    parameters: Type.Object({}, { additionalProperties: false }),
    executionMode: "sequential",
    async execute() {
      state.selectedPill = pill;
      state.toolCalls.push({ name, args: {} });
      return {
        content: [{ type: "text", text: `${pill} pill selected` }],
        details: { pill },
        terminate: true,
      };
    },
  };
}

function buildThingsArgv(args: ThingsToolArgs): string[] {
  switch (args.command) {
    case "show": {
      if (!args.ids || args.ids.length === 0) {
        throw new Error("things show requires ids");
      }
      assertSafePositionals(args.ids, "ids");
      return withFields(["show", ...args.ids], args.fields);
    }
    case "list": {
      if (args.ids?.length || args.targets?.length) {
        throw new Error("things list does not accept ids or targets");
      }
      return withFields(args.filter ? ["list", "--filter", args.filter] : ["list"], args.fields);
    }
    case "ready": {
      const targets = args.targets ?? args.ids ?? [];
      assertSafePositionals(targets, "targets");
      return withFields(["ready", ...targets], args.fields);
    }
  }
}
