import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

import { Agent, type AgentTool } from "@mariozechner/pi-agent-core";
import { getModel, Type, type AssistantMessage, type Model, type StopReason } from "@mariozechner/pi-ai";
import { getHarnessRunFromError, toolCalls, type Harness, type HarnessRun, type JsonValue } from "vitest-evals";

import { gatewayBaseUrl, readGatewayEnv } from "./env.js";

const execFileAsync = promisify(execFile);
const execMaxBuffer = 128 * 1024;
const thingsExecTimeoutMs = 5_000;

export const defaultGatewayModelId = "workers-ai/@cf/moonshotai/kimi-k2.6" as const;

export const cloudflareGatewayModelIds = [
  "workers-ai/@cf/moonshotai/kimi-k2.6",
  "workers-ai/@cf/moonshotai/kimi-k2.7-code",
  "workers-ai/@cf/zai-org/glm-4.7-flash",
  "workers-ai/@cf/nvidia/nemotron-3-120b-a12b",
] as const;

export type CloudflareGatewayModelId = (typeof cloudflareGatewayModelIds)[number];

export function createCloudflareGatewayModel(options: {
  env?: NodeJS.ProcessEnv;
  modelId?: CloudflareGatewayModelId;
}): Model<"openai-completions"> {
  const modelId = options.modelId ?? defaultGatewayModelId;
  const base = getModel("cloudflare-ai-gateway", defaultGatewayModelId);
  return {
    ...base,
    id: modelId,
    name: modelId,
    api: "openai-completions",
    provider: "cloudflare-ai-gateway",
    baseUrl: gatewayBaseUrl(readGatewayEnv(options.env ?? process.env)),
  };
}

// thingsChildEnv hands a things subprocess only the variables it needs and the
// throwaway DB path — never the Cloudflare gateway credentials.
export function thingsChildEnv(env: NodeJS.ProcessEnv, thingsDb?: string): NodeJS.ProcessEnv {
  return {
    PATH: env.PATH,
    HOME: env.HOME,
    TMPDIR: env.TMPDIR,
    USER: env.USER,
    ...(thingsDb ? { THINGS_DB: thingsDb } : {}),
  };
}

export type ThingsExecResult = {
  success: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
};

// execThings runs the real `things` binary against the throwaway DB, optionally
// piping `stdin` (for `--body @-` bodies). spawn — not execFile — so the agent
// can drive the stdin form the prime documents.
export async function execThings(
  hostThingsBin: string,
  argv: string[],
  thingsDb: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined,
  stdin?: string,
): Promise<ThingsExecResult> {
  return await new Promise<ThingsExecResult>((resolve) => {
    const child = spawn(hostThingsBin, argv, { env: thingsChildEnv(env, thingsDb), signal });
    let stdout = "";
    let stderr = "";
    let overflow = false;
    const timer = setTimeout(() => child.kill("SIGKILL"), thingsExecTimeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout.length > execMaxBuffer && !overflow) {
        overflow = true;
        child.kill("SIGKILL");
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ success: false, stdout: stdout.trim(), stderr: (stderr || error.message).trim(), exitCode: null });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ success: code === 0, stdout: stdout.trim(), stderr: stderr.trim(), exitCode: code });
    });

    // A command that exits before draining stdin makes the pipe emit EPIPE; with
    // no listener that error is unhandled and crashes the process. Swallow it —
    // the exit code and stderr already carry the failure.
    child.stdin.on("error", () => {});
    if (stdin !== undefined) {
      child.stdin.write(stdin);
    }
    child.stdin.end();
  });
}

// ThingsExecCall is one recorded invocation of the shared things tool: the real
// argv the agent passed, plus optional stdin for `--body @-` bodies.
export type ThingsExecCall = {
  argv: string[];
  stdin?: string;
};

const thingsExecParameters = Type.Object(
  {
    argv: Type.Array(Type.String(), {
      description: "Arguments to the `things` CLI, one array element per token, e.g. [\"update\", \"abc123\", \"--body\", \"{\\\"status\\\":\\\"active\\\"}\"].",
    }),
    stdin: Type.Optional(
      Type.String({ description: "Text piped to the command's stdin — use with `--body @-` to pass a body without quoting." }),
    ),
  },
  { additionalProperties: false },
);

// createThingsExecTool exposes the real `things` binary as a single tool: the
// agent passes the exact argv (plus optional stdin), and it runs against the
// throwaway DB. things-only — no shell, no filesystem. onCall receives every
// invocation and its result so an agent can record what it cares about.
export function createThingsExecTool(options: {
  hostThingsBin: string;
  thingsDb: string;
  env: NodeJS.ProcessEnv;
  onCall?: (call: ThingsExecCall, result: ThingsExecResult) => void;
}): AgentTool<typeof thingsExecParameters> {
  return {
    name: "things",
    label: "things",
    description:
      "Run the `things` CLI against the seeded DB. Pass the real argv array (the command and its flags as the prime documents them, e.g. `things update <id> --body '{\"status\":\"active\"}'`); optionally pass `stdin` with `--body @-` to send a body unquoted. things-only — no shell or filesystem access.",
    parameters: thingsExecParameters,
    executionMode: "sequential",
    async execute(_toolCallId, params, signal) {
      const { argv, stdin } = params as { argv: string[]; stdin?: string };
      const result = await execThings(options.hostThingsBin, argv, options.thingsDb, options.env, signal, stdin);
      options.onCall?.({ argv, ...(stdin !== undefined ? { stdin } : {}) }, result);
      return {
        content: [{ type: "text", text: result.stdout || result.stderr || "things returned no output" }],
        details: result,
      };
    },
  };
}

// ParsedThingsCall is a recorded exec call reduced to what the judges grade: the
// subcommand, its positional targets, and the resolved `--body` (stdin substituted
// for `@-`).
export type ParsedThingsCall = {
  command: string;
  positionals: string[];
  body?: string;
};

// parseThingsCall pulls the subcommand, positionals, and `--body` out of a raw
// argv. It reuses the command-text parsing approach the deleted heredoc eval used,
// adapted to the structured argv the exec tool records. `--body @-` resolves to
// the recorded stdin.
export function parseThingsCall(call: ThingsExecCall): ParsedThingsCall {
  const positionals: string[] = [];
  let command = "";
  let body: string | undefined;
  for (let i = 0; i < call.argv.length; i++) {
    const token = call.argv[i];
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      const flag = eq >= 0 ? token.slice(2, eq) : token.slice(2);
      const value = eq >= 0 ? token.slice(eq + 1) : call.argv[++i];
      if (flag === "body") {
        body = value;
      }
      continue;
    }
    if (command === "") {
      command = token;
    } else {
      positionals.push(token);
    }
  }
  if (body === "@-") {
    body = call.stdin;
  }
  return { command, positionals, body };
}

// parsedBodyStatus reads the `status` field out of a parsed call's JSON body,
// undefined if there's no body, it isn't JSON, or it carries no string status.
export function parsedBodyStatus(parsed: ParsedThingsCall): string | undefined {
  if (parsed.body === undefined) {
    return undefined;
  }
  try {
    const parsedBody = JSON.parse(parsed.body) as { status?: unknown };
    return typeof parsedBody.status === "string" ? parsedBody.status : undefined;
  } catch {
    return undefined;
  }
}

export async function runThings(
  hostThingsBin: string,
  argv: string[],
  thingsDb: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const result = await execThings(hostThingsBin, argv, thingsDb, env, undefined);
  if (!result.success) {
    throw new Error(`things ${argv.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

export async function loadThingsPrime(
  hostThingsBin: string,
  args: readonly string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const { stdout } = await execFileAsync(hostThingsBin, ["prime", ...args], {
    env: thingsChildEnv(env),
    maxBuffer: execMaxBuffer,
    timeout: thingsExecTimeoutMs,
    killSignal: "SIGKILL",
  });
  return stdout.trim();
}

export function assertSafePositionals(values: readonly string[], name: string): void {
  const unsafe = values.find((value) => value.startsWith("-"));
  if (unsafe) {
    throw new Error(`things ${name} must not start with '-': ${unsafe}`);
  }
}

export function withFields(argv: string[], fields: string | undefined): string[] {
  return fields ? [...argv, "--fields", fields] : argv;
}

// CapState is the minimal run-state shape the tool-call cap and wall-clock
// guards mutate: they bump the attempt counter and record why a run aborted.
export type CapState = {
  toolCallAttempts: number;
  abortReason?: string;
};

const defaultToolCallLimit = 8;
const defaultWallClockMs = 60_000;

export function readNonNegativeInteger(
  value: number | undefined,
  name: "toolCallLimit" | "wallClockMs",
  fallback: number,
): number {
  const envName = name === "toolCallLimit" ? "EVAL_TOOL_CALL_LIMIT" : "EVAL_WALL_CLOCK_MS";
  const rawValue = value ?? Number(process.env[envName] ?? fallback);
  if (!Number.isInteger(rawValue) || rawValue < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  return rawValue;
}

export function resolveToolCallLimit(value: number | undefined): number {
  return readNonNegativeInteger(value, "toolCallLimit", defaultToolCallLimit);
}

export function resolveWallClockMs(value: number | undefined): number {
  return readNonNegativeInteger(value, "wallClockMs", defaultWallClockMs);
}

// makeToolCallCap returns a beforeToolCall handler that aborts the run once the
// agent exceeds the cap, recording the reason on the shared state.
export function makeToolCallCap(state: CapState, limit: number, abort: () => void): () => Promise<undefined> {
  return async () => {
    state.toolCallAttempts += 1;
    if (state.toolCallAttempts > limit) {
      state.abortReason = `tool-call cap exceeded (${limit})`;
      abort();
      throw new Error(state.abortReason);
    }
    return undefined;
  };
}

// promptWithWallClock races the agent prompt against a wall-clock timeout. On
// timeout it calls onTimeout (to record the reason) and aborts the agent.
export async function promptWithWallClock(
  agent: Agent,
  input: string,
  wallClockMs: number,
  onTimeout: () => void,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const promptPromise = agent.prompt(input);
  const timeoutPromise = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      onTimeout();
      agent.abort();
      resolve();
    }, wallClockMs);
  });

  try {
    await Promise.race([promptPromise, timeoutPromise]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    promptPromise.catch(() => undefined);
  }
}

export function agentFailureReason(agent: Agent): string | undefined {
  if (agent.state.errorMessage) {
    return agent.state.errorMessage;
  }

  const failedAssistant = agent.state.messages.find(
    (message): message is AssistantMessage =>
      message.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted"),
  );
  return failedAssistant?.errorMessage ?? (failedAssistant ? failedAssistant.stopReason : undefined);
}

export function assistantText(message: AssistantMessage): string {
  return message.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");
}

// wrapExcludedHarness adapts a base harness so an uncaught error becomes an
// excluded run (outcome: "error") instead of a thrown failure, reusing the
// partial run vitest-evals attached to the error when present.
export function wrapExcludedHarness<I, O extends JsonValue>(
  baseHarness: Harness<I, O>,
  buildExcludedOutput: (reason: string, run: HarnessRun<O>) => O,
): Harness<I, O> {
  return {
    name: baseHarness.name,
    async run(input, context) {
      try {
        return await baseHarness.run(input, context);
      } catch (error) {
        const partialRun = getHarnessRunFromError(error) as HarnessRun<O> | undefined;
        if (!partialRun) {
          throw error;
        }
        const reason = error instanceof Error ? error.message : String(error);
        partialRun.output = buildExcludedOutput(reason, partialRun);
        partialRun.errors = partialRun.errors.length > 0 ? partialRun.errors : [{ message: reason }];
        return partialRun;
      }
    },
  };
}

export { toolCalls };

export function normalizeRecord(value: Record<string, unknown>): Record<string, JsonValue> {
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, JsonValue] => isJsonValue(entry[1])),
  );
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || ["string", "number", "boolean"].includes(typeof value)) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every(isJsonValue);
  }
  if (typeof value === "object") {
    return Object.values(value as Record<string, unknown>).every(isJsonValue);
  }
  return false;
}

export function createAssistantMessage(options: {
  model: Model<any>;
  stopReason: StopReason;
  content: AssistantMessage["content"];
  errorMessage?: string;
}): AssistantMessage {
  return {
    role: "assistant",
    content: options.content,
    api: options.model.api,
    provider: options.model.provider,
    model: options.model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: options.stopReason,
    ...(options.errorMessage ? { errorMessage: options.errorMessage } : {}),
    timestamp: Date.now(),
  };
}
