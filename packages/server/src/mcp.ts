// One MCP server per project: its instructions, its tools and its prompts.
import { Cause, Context, Effect, Layer, Option, Result, Schema, Stream } from "effect";
import { AiError, McpProtocol, McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import type * as JsonSchema from "effect/JsonSchema";
import {
  type Actor,
  agentOfClient,
  decodeToolInput,
  isObject,
  normalizeActor,
  Refusal,
  refusalOf,
  toRefusal,
  ValidationError,
  type ToolName,
} from "@rotta/core";
import {
  type Headers,
  HttpBody,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import type { Identity } from "./Identity.ts";
import { harnessFor, hooksHeader, parseHooks, PrimeText, renderTopic } from "./prime.ts";
import { Store } from "./Store.ts";

/** A failure the host reports without detail: a defect, logged. */
export const InternalRefusal = Schema.Struct({
  code: Schema.Literal("internal"),
  message: Schema.String,
});

/**
 * A call to a project the server doesn't have: the project it named, and the
 * projects the server has.
 */
export const UnknownProjectRefusal = Schema.Struct({
  code: Schema.Literal("unknown_project"),
  message: Schema.String,
  fix: Schema.String,
  project: Schema.String,
  existing: Schema.Array(Schema.String),
});

/** A call that names no project: the request has no `X-Rotta-Project`. */
export const NoProjectRefusal = Schema.Struct({
  code: Schema.Literal("no_project"),
  message: Schema.String,
  fix: Schema.String,
});

/**
 * How a tool fails, as the model reads it: one JSON object with `code`,
 * `message` and the fields that locate and explain it. An operation's refusal
 * (`Refusal`) carries the fields for its code; the host can also return
 * `internal`, `unknown_project` and `no_project`.
 */
export const ToolRefusal = Schema.Union([
  ...Refusal.members,
  InternalRefusal,
  UnknownProjectRefusal,
  NoProjectRefusal,
]);
export type ToolRefusal = typeof ToolRefusal.Type;

/**
 * Marks a tool whose result is prose for the model to read, not JSON: its
 * result is text only, with no output schema and no `structuredContent`. A
 * client that finds `structuredContent` hands the model that instead of the
 * text, which would turn a procedure into one JSON-escaped string.
 */
export const TextResult = Context.Reference<boolean>("@rotta/server/TextResult", {
  defaultValue: () => false,
});

/** The request headers a harness sends an MCP write's host, session and model in. */
export const actorHeaders = {
  host: "x-rotta-host",
  session: "x-rotta-session",
  model: "x-rotta-model",
} as const;

/** The tool-call `_meta` key Codex sends its turn's session id and model in. */
const codexTurnMetadata = "x-codex-turn-metadata";

/** The tool-call `_meta` key Antigravity sends its conversation id in. */
const antigravityConversationId = "antigravity.google/conversation_id";

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;

// The session and model a request's `_meta` carries in Codex's turn metadata,
// `{"session_id": ..., "model": ..., ...}`, each undefined unless a string.
const codexTurn = (metadata: unknown) => {
  const turn = field(metadata, codexTurnMetadata);
  const text = (key: string) => {
    const value = field(turn, key);
    return typeof value === "string" ? value : undefined;
  };
  return { session: text("session_id"), model: text("model") };
};

// The session a request's `_meta` carries in Antigravity's conversation id.
const antigravitySession = (metadata: unknown): string | undefined => {
  const value = field(metadata, antigravityConversationId);
  return typeof value === "string" ? value : undefined;
};

// The header's value, or `fallback` when the header is missing or blank.
const headerOr = (value: string | undefined, fallback: string | undefined) =>
  value !== undefined && value.trim() !== "" ? value : fallback;

/**
 * Who an MCP request's writes are recorded as: the user its `Identity` gives,
 * the agent its `clientInfo` names, without the version (`codex` for
 * `codex-mcp-client`, `antigravity` for `antigravity-client`), and the host,
 * session and model its `X-Rotta-Host`, `X-Rotta-Session` and `X-Rotta-Model`
 * headers carry. Without a session or model header, Codex's
 * `x-codex-turn-metadata` (`session_id`, `model`) and Antigravity's
 * `antigravity.google/conversation_id` `_meta` fields fill them in. Each part
 * is trimmed, and one that is missing or blank is left out.
 */
export const actorOf = (from: {
  readonly user: string | undefined;
  readonly clientInfo: McpSchema.Implementation | undefined;
  readonly headers: Headers.Headers;
  readonly requestMetadata?: unknown;
}): Actor => {
  const turn = codexTurn(from.requestMetadata);
  return (
    normalizeActor({
      user: from.user,
      host: from.headers[actorHeaders.host],
      agent: agentOfClient(from.clientInfo?.name),
      model: headerOr(from.headers[actorHeaders.model], turn.model),
      session: headerOr(
        from.headers[actorHeaders.session],
        turn.session ?? antigravitySession(from.requestMetadata),
      ),
    }) ?? {}
  );
};

/** The client making the current request, from `McpRequestContext`. */
export const currentClient = Effect.map(
  McpSchema.McpRequestContext,
  (context) => context.clientInfo,
);

/**
 * The actor of the MCP request being handled, from the HTTP request it came
 * in and the client and `_meta` its `McpRequestContext` holds. Headers are
 * read on every request rather than kept from `initialize`: a harness sends
 * the same ones on each request of a connection, and a request of the
 * stateless protocol has no `initialize` to keep them from.
 */
export const currentActor = (
  identity: Identity["Service"],
): Effect.Effect<Actor, never, McpSchema.McpRequestContext> =>
  Effect.gen(function* () {
    const context = yield* McpSchema.McpRequestContext;
    const request = yield* Effect.serviceOption(HttpServerRequest.HttpServerRequest);
    if (Option.isNone(request)) {
      return yield* Effect.die(new Error("an MCP request was handled outside an HTTP request"));
    }
    const user = yield* identity.user(request.value);
    return actorOf({
      user,
      clientInfo: context.clientInfo,
      headers: request.value.headers,
      requestMetadata: context.requestMetadata,
    });
  });

// ---------------------------------------------------------------------------
// prime

/** The topics that render hooks, which refuse an `X-Rotta-Hooks` they can't read. */
const readsHooks = (topic: string) => topic === "implementing" || topic === "executing";

/**
 * Renders a topic for the current client: its harness from `clientInfo`, its
 * models from the store's config, and its hooks from the request's
 * `X-Rotta-Hooks` header (`parseHooks`), which the relay resolved for the
 * session.
 */
export const renderTopicForClient = (
  text: PrimeText["Service"],
  store: Store["Service"],
  topic: string,
): Effect.Effect<string, ToolRefusal, McpSchema.McpRequestContext> =>
  Effect.gen(function* () {
    const client = yield* currentClient;
    const config = yield* store.config.pipe(
      Effect.mapError((error): ToolRefusal => ({ code: "internal", message: error.message })),
    );
    const request = yield* Effect.serviceOption(HttpServerRequest.HttpServerRequest);
    const hooks = parseHooks(
      Option.isSome(request) ? request.value.headers[hooksHeader] : undefined,
    );
    if (Result.isFailure(hooks) && readsHooks(topic)) {
      const { field, message } = hooks.failure;
      return yield* Effect.fail<ToolRefusal>(
        refusalOf(new ValidationError({ field, reason: message })),
      );
    }
    const rendered = renderTopic(
      text,
      topic,
      harnessFor(client?.name),
      config,
      Result.getOrElse(hooks, () => ({})),
    );
    if (Result.isFailure(rendered)) {
      const { field, message } = rendered.failure;
      return yield* Effect.fail<ToolRefusal>(
        refusalOf(new ValidationError({ field, reason: message })),
      );
    }
    return rendered.success;
  });

/** The `prime` tool's handler, over the prime text and store it's built with. */
export const makePrimeHandler = Effect.gen(function* () {
  const text = yield* PrimeText;
  const store = yield* Store;
  return ({ topic }: { readonly topic: string }) => renderTopicForClient(text, store, topic);
});

// ---------------------------------------------------------------------------
// prompts

interface ProcedurePrompt {
  readonly name: string;
  readonly topic: string;
  readonly description: string;
}

const procedurePrompts: ReadonlyArray<ProcedurePrompt> = [
  {
    name: "planning",
    topic: "planning",
    description:
      "Plan the work under discussion with you: agree on its shape, then file it as a reviewed plan.",
  },
  {
    name: "triage",
    topic: "triage",
    description:
      "Go through the project's backlog with you: what's open, blocked, stale or unplanned, and what to do with it.",
  },
];

const executePrompt = {
  name: "execute",
  description:
    "Drive filed plans or tasks to done: claim ready work in dependency order, have each task built, close and commit it, then verify goals. A given plan closes once you accept the result.",
  idsDescription: "The plan or task ids to execute. Separate several with commas.",
} as const;

/** A prompt as `prompts/list` lists it. */
export interface ListedPrompt {
  readonly name: string;
  readonly description: string;
  readonly arguments?: ReadonlyArray<{
    readonly name: string;
    readonly description: string;
    readonly required: boolean;
  }>;
}

/**
 * The prompts every server lists, as `prompts/list` returns them. The local
 * relay (`rotta mcp`) lists these when it can't reach a server.
 */
export const promptList: ReadonlyArray<ListedPrompt> = [
  {
    name: executePrompt.name,
    description: executePrompt.description,
    arguments: [{ name: "ids", description: executePrompt.idsDescription, required: true }],
  },
  ...procedurePrompts.map(({ name, description }) => ({ name, description })),
];

const promptFailure = (refusal: ToolRefusal) => new Error(refusal.message);

/**
 * Registers the procedures a human starts as prompts: `execute`, `planning`
 * and `triage`, each returning its topic rendered for the caller.
 */
export const registerPrompts = Effect.gen(function* () {
  const text = yield* PrimeText;
  const store = yield* Store;
  const render = (topic: string) =>
    renderTopicForClient(text, store, topic).pipe(Effect.mapError(promptFailure));
  yield* McpServer.registerPrompt({
    name: executePrompt.name,
    description: executePrompt.description,
    parameters: {
      ids: Schema.String.annotate({ description: executePrompt.idsDescription }),
    },
    // Claude Code splits a slash command's text on whitespace into positional
    // arguments, so a second id typed after a space never reaches the server;
    // commas keep several in the one argument.
    content: ({ ids }) =>
      Effect.gen(function* () {
        const given = ids.split(/[,\s]+/).filter((id) => id !== "");
        if (given.length === 0) {
          return yield* Effect.fail(
            new Error("execute needs the ids of the plans or tasks to execute"),
          );
        }
        const executing = yield* render("executing");
        return `${executing}\n## Given ids\n\n${given.join("\n")}\n`;
      }),
  });
  for (const prompt of procedurePrompts) {
    yield* McpServer.registerPrompt({
      name: prompt.name,
      description: prompt.description,
      content: () => render(prompt.topic),
    });
  }
});

// ---------------------------------------------------------------------------
// tools

const decodeOptions = { onExcessProperty: "error", errors: "all" } as const;

/**
 * Results and failures are encoded strictly: a key the tool's schema doesn't
 * name is an internal error, not a key silently dropped. The toolkit's own
 * encoding drops one, and in a union of all-optional structs (apply's things
 * and edges) can pick a member that drops several.
 */
const encodeOptions = { onExcessProperty: "error" } as const;

const messageOf = (error: unknown): string =>
  error instanceof Error
    ? error.message
    : typeof error === "string"
      ? error
      : JSON.stringify(error);

const toolError = (refusal: unknown) =>
  new McpSchema.CallToolResult({
    isError: true,
    content: [{ type: "text", text: JSON.stringify(refusal) }],
  });

// MCP requires an object root, so a schema whose root is a `$ref` is inlined.
// Structs are closed: a field no schema names is refused, not ignored.
const jsonSchemaOf = (schema: Schema.Constraint): JsonSchema.JsonSchema => {
  const document = Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error" });
  let root = document.schema;
  const definitions = { ...document.definitions };
  const ref = root.$ref;
  if (typeof ref === "string" && ref.startsWith("#/$defs/")) {
    const name = ref.slice("#/$defs/".length);
    root = definitions[name] ?? root;
  }
  return Object.keys(definitions).length === 0 ? root : { ...root, $defs: definitions };
};

/** A tool as `tools/list` lists it: its name, title, description, schemas and hints. */
const mcpToolOf = (tool: Tool.Any) =>
  Effect.gen(function* () {
    const annotations = tool.annotations;
    const text = Context.get(annotations, TextResult);
    const inputSchema = yield* Schema.decodeUnknownEffect(McpSchema.ToolJson)(
      jsonSchemaOf(tool.parametersSchema),
    ).pipe(Effect.orDie);
    const title = Option.getOrUndefined(Context.getOption(annotations, Tool.Title));
    return new McpSchema.Tool({
      name: tool.name,
      title,
      description: Tool.getDescription(tool),
      inputSchema,
      outputSchema: text ? undefined : (jsonSchemaOf(tool.successSchema) as Schema.JsonObject),
      annotations: {
        title,
        readOnlyHint: Context.get(annotations, Tool.Readonly),
        destructiveHint: Context.get(annotations, Tool.Destructive),
        idempotentHint: Context.get(annotations, Tool.Idempotent),
        openWorldHint: Context.get(annotations, Tool.OpenWorld),
      },
    });
  });

/**
 * A toolkit's tools as a server lists them in `tools/list`, encoded as JSON.
 * The local relay (`rotta mcp`) lists these when it can't reach a server, so
 * a session has its tools before it can.
 */
export const listTools = <Tools extends Record<string, Tool.Any>>(
  toolkit: Toolkit.Toolkit<Tools>,
): ReadonlyArray<Schema.JsonObject> =>
  Effect.runSync(
    Effect.forEach(Object.values(toolkit.tools) as ReadonlyArray<Tool.Any>, (tool) =>
      Effect.flatMap(mcpToolOf(tool), (listed) =>
        Schema.encodeUnknownEffect(McpSchema.Tool)(listed),
      ),
    ).pipe(Effect.orDie),
  ) as ReadonlyArray<Schema.JsonObject>;

/**
 * Registers a toolkit with the project's `McpServer`. `McpServer.registerToolkit`
 * isn't used because its results aren't the ones the model reads: a tool whose
 * input fails its schema comes back as bare text rather than a `{error, code}`
 * object, and a text result is JSON-encoded into a quoted string. Here the
 * toolkit still decodes the parameters and runs the handler; this renders what
 * comes back:
 *
 * - success: the encoded result as `structuredContent` and as JSON text, or,
 *   for a `TextResult` tool, the text alone;
 * - input that fails the parameters schema: a `validation` refusal listing
 *   each problem with its path. That includes a field the schema doesn't name,
 *   as the published schema (`additionalProperties: false`) says;
 * - a failure the tool declares: its encoded refusal, one JSON object;
 * - anything else: an `internal` refusal, logged.
 */
export const registerToolkit = <Tools extends Record<string, Tool.Any>>(
  toolkit: Toolkit.Toolkit<Tools>,
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const built = yield* toolkit;
    for (const tool of Object.values(built.tools) as ReadonlyArray<Tool.Any>) {
      const annotations = tool.annotations;
      const text = Context.get(annotations, TextResult);
      const encodeSuccess = Schema.encodeUnknownEffect(tool.successSchema) as (
        success: unknown,
        options: typeof encodeOptions,
      ) => Effect.Effect<unknown, Schema.SchemaError>;
      const encodeFailure = Schema.encodeUnknownEffect(tool.failureSchema) as (
        failure: unknown,
        options: typeof encodeOptions,
      ) => Effect.Effect<unknown, Schema.SchemaError>;
      const isDeclaredFailure = Schema.is(tool.failureSchema);
      const internal = (cause: Cause.Cause<unknown>) =>
        Effect.logError(`tool ${tool.name} failed`, cause).pipe(
          Effect.as(toolError({ code: "internal", message: messageOf(Cause.squash(cause)) })),
        );
      yield* server.addTool({
        tool: yield* mcpToolOf(tool),
        annotations,
        handle: (payload) =>
          // The input is decoded here first, by the core, so a refusal can
          // name each problem (and a bad apply op its index); the toolkit's
          // own decode reports only a description.
          decodeToolInput(tool.name as ToolName, payload ?? {}).pipe(
            Effect.mapError(toRefusal),
            Effect.flatMap(
              () =>
                built.handle(
                  tool.name as keyof Tools,
                  payload ?? {},
                  undefined,
                  decodeOptions,
                ) as Effect.Effect<
                  Stream.Stream<Tool.HandlerResult<Tool.Any>, unknown, McpSchema.McpRequestContext>,
                  unknown,
                  McpSchema.McpRequestContext
                >,
            ),
            Stream.unwrap,
            Stream.runLast,
            Effect.flatMap(Effect.fromOption),
            Effect.flatMap(({ result }) => encodeSuccess(result, encodeOptions)),
            Effect.map((encoded) =>
              text
                ? new McpSchema.CallToolResult({
                    content: [{ type: "text", text: String(encoded) }],
                  })
                : new McpSchema.CallToolResult({
                    content: [{ type: "text", text: JSON.stringify(encoded) }],
                    structuredContent: encoded as Schema.JsonObject,
                  }),
            ),
            Effect.catchCause((cause) => {
              const failure = Cause.findErrorOption(cause);
              if (Option.isNone(failure) || Cause.hasDies(cause)) return internal(cause);
              const error = failure.value;
              const reason = AiError.isAiError(error)
                ? (error as AiError.AiError).reason
                : undefined;
              if (reason?._tag === "ToolParameterValidationError") {
                const refusal = new ValidationError({ reason: reason.description });
                return Effect.succeed(toolError(refusalOf(refusal)));
              }
              if (isDeclaredFailure(error)) {
                return encodeFailure(error, encodeOptions).pipe(
                  Effect.map(toolError),
                  Effect.catchCause(internal),
                );
              }
              return internal(cause);
            }),
          ),
      });
    }
  });

// ---------------------------------------------------------------------------
// the project's server

/** The MCP revisions served, newest first, as `server/discover` lists them. */
export const protocols = [McpProtocol.v2026_07_28, McpProtocol.v2025_11_25] as const;

/** The MCP request headers `answersWithInstructions` reads, lower case as effect gives them. */
const mcpHeaders = {
  sessionId: "mcp-session-id",
  method: "mcp-method",
} as const;

/**
 * Whether `request` can be one whose result carries the instructions: a
 * 2026-07-28 `server/discover`, named by its `Mcp-Method` header, or a
 * 2025-11-25 `initialize`, the one request that comes with neither a session
 * nor an `Mcp-Method` header.
 */
const answersWithInstructions = (request: HttpServerRequest.HttpServerRequest) => {
  const method = request.headers[mcpHeaders.method];
  return method === undefined
    ? request.headers[mcpHeaders.sessionId] === undefined
    : method === "server/discover" || method === "initialize";
};

/**
 * `response` with the `instructions` of its JSON-RPC result, if it has any,
 * replaced by `instructions`, keeping its status and its other headers (a new
 * session's id among them). A streamed or non-JSON response is left as it is.
 */
const withInstructions = (
  response: HttpServerResponse.HttpServerResponse,
  instructions: string,
): HttpServerResponse.HttpServerResponse => {
  const { body } = response;
  if (body._tag !== "Uint8Array" || !body.contentType.startsWith("application/json")) {
    return response;
  }
  let message: unknown;
  try {
    message = JSON.parse(new TextDecoder().decode(body.body));
  } catch {
    return response;
  }
  if (!isObject(message)) return response;
  const result = message["result"];
  if (!isObject(result) || typeof result["instructions"] !== "string") return response;
  return HttpServerResponse.setBody(
    response,
    HttpBody.text(
      JSON.stringify({ ...message, result: { ...result, instructions } }),
      body.contentType,
    ),
  );
};

/**
 * An MCP server answering at `/mcp` on the router it's built into, for the
 * one project (or none) its `registrations` serve. `registrations` adds the
 * tools and prompts, which read the caller from `McpRequestContext` on each
 * request.
 *
 * `instructions` is called on each `initialize` and `server/discover`, with
 * the request, so they describe the project the request names as it is when
 * the client connects, not as it was when the server was built. The effect
 * MCP server reads its options once, when it's built, so the middleware here
 * puts the current instructions into the result of each request that answers
 * with them.
 */
export const layerMcp = <E, R>(options: {
  readonly version: string;
  readonly instructions: (request: HttpServerRequest.HttpServerRequest | undefined) => string;
  readonly registrations: Layer.Layer<never, E, R>;
}) =>
  Layer.mergeAll(
    McpServer.layerHttp({
      name: "rotta",
      version: options.version,
      instructions: options.instructions(undefined),
      path: "/mcp",
      protocols,
    }),
    options.registrations.pipe(Layer.provide(McpServer.McpServer.layer)),
    HttpRouter.middleware(
      (httpEffect) =>
        Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
          if (!answersWithInstructions(request)) return httpEffect;
          return Effect.map(httpEffect, (response) =>
            withInstructions(response, options.instructions(request)),
          );
        }),
      { global: true },
    ),
  );
