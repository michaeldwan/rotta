// One MCP server per project: its instructions, its tools and its prompts.
import { Cause, Context, Effect, Layer, Option, Result, Schema, Stream } from "effect";
import { AiError, McpProtocol, McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import type * as JsonSchema from "effect/JsonSchema";
import { errorEnvelope, Refusal, ValidationError } from "@things/core";
import { harnessFor, PrimeText, renderInstructions, renderTopic } from "./prime.ts";
import { Store } from "./Store.ts";

/** A failure the host reports without detail: a defect, logged. */
export const InternalRefusal = Schema.Struct({
  error: Schema.String,
  code: Schema.Literal("internal"),
});

/**
 * A refusal as the model reads it, `{error, code, detail?}` as Go reported
 * one: an operation's refusal (`Refusal`), keyed by code with that code's
 * detail, or the host's `internal`.
 */
export const ToolRefusal = Schema.Union([...Refusal.members, InternalRefusal]);
export type ToolRefusal = typeof ToolRefusal.Type;

/**
 * How a tool fails: the lines of the result's text, one JSON object each. One
 * refusal is one line. A tool over several ids that can refuse some of them
 * (`partialResult`) has a line per id: its result, or its refusal with the id
 * as `input`.
 */
export const toolFailure = (partialResult?: Schema.Codec<unknown>) =>
  Schema.Struct({
    lines: Schema.Array(
      partialResult === undefined ? ToolRefusal : Schema.Union([ToolRefusal, partialResult]),
    ),
  });

/** The failure of a tool whose lines are only refusals. */
export const ToolFailure = toolFailure();

/**
 * A failure as a handler returns it. A partial failure's lines are checked
 * against its tool's `toolFailure` when the failure is encoded.
 */
export interface ToolFailure {
  readonly lines: ReadonlyArray<unknown>;
}

/**
 * Marks a tool whose result is prose for the model to read, not JSON: its
 * result is text only, with no output schema and no `structuredContent`. A
 * client that finds `structuredContent` hands the model that instead of the
 * text, which would turn a procedure into one JSON-escaped string.
 */
export const TextResult = Context.Reference<boolean>("@things/server/TextResult", {
  defaultValue: () => false,
});

/** Who a request's writes are recorded as: its `clientInfo` as `name/version`. */
export const actorOf = (clientInfo: McpSchema.Implementation | undefined): string => {
  if (clientInfo === undefined || clientInfo.name === "") return "unknown";
  if (clientInfo.version === "") return clientInfo.name;
  return `${clientInfo.name}/${clientInfo.version}`;
};

/** The client making the current request, from `McpRequestContext`. */
export const currentClient = Effect.map(
  McpSchema.McpRequestContext,
  (context) => context.clientInfo,
);

// ---------------------------------------------------------------------------
// prime

/**
 * Renders a topic for the current client: its harness from `clientInfo`, its
 * models and hooks from the store's config.
 */
export const renderTopicForClient = (
  text: PrimeText["Service"],
  store: Store["Service"],
  topic: string,
): Effect.Effect<string, ToolRefusal, McpSchema.McpRequestContext> =>
  Effect.gen(function* () {
    const client = yield* currentClient;
    const config = yield* store.config.pipe(
      Effect.mapError((error): ToolRefusal => ({ error: error.message, code: "internal" })),
    );
    const rendered = renderTopic(text, topic, harnessFor(client?.name), config);
    if (Result.isFailure(rendered)) {
      const { field, message } = rendered.failure;
      return yield* Effect.fail<ToolRefusal>({
        error: `${field}: ${message}`,
        code: "validation",
        detail: { field, message },
      });
    }
    return rendered.success;
  });

/** The `prime` tool's handler, over the prime text and store it's built with. */
export const makePrimeHandler = Effect.gen(function* () {
  const text = yield* PrimeText;
  const store = yield* Store;
  return ({ topic }: { readonly topic: string }) =>
    renderTopicForClient(text, store, topic).pipe(
      Effect.mapError((refusal): ToolFailure => ({ lines: [refusal] })),
    );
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

const promptFailure = (refusal: ToolRefusal) => new Error(refusal.error);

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
    name: "execute",
    description:
      "Drive filed plans or tasks to done: claim ready work in dependency order, have each task built, close and commit it, then verify goals. Given plans stay open for your review.",
    parameters: {
      ids: Schema.String.annotate({
        description: "The plan or task ids to execute. Separate several with commas.",
      }),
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

const toolError = (lines: ReadonlyArray<unknown>) =>
  new McpSchema.CallToolResult({
    isError: true,
    content: [{ type: "text", text: lines.map((line) => `${JSON.stringify(line)}\n`).join("") }],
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
 * - input that fails the parameters schema: a `validation` error. That
 *   includes a field the schema doesn't name, as the published schema
 *   (`additionalProperties: false`) says;
 * - a failure the tool declares: its encoded failure, one JSON object per line;
 * - anything else: an `internal` error, logged.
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
      const inputSchema = yield* Schema.decodeUnknownEffect(McpSchema.ToolJson)(
        jsonSchemaOf(tool.parametersSchema),
      ).pipe(Effect.orDie);
      const encodeSuccess = Schema.encodeUnknownEffect(tool.successSchema) as (
        success: unknown,
        options: typeof encodeOptions,
      ) => Effect.Effect<unknown, Schema.SchemaError>;
      const encodeFailure = Schema.encodeUnknownEffect(tool.failureSchema) as (
        failure: unknown,
        options: typeof encodeOptions,
      ) => Effect.Effect<unknown, Schema.SchemaError>;
      const isDeclaredFailure = Schema.is(tool.failureSchema);
      const title = Option.getOrUndefined(Context.getOption(annotations, Tool.Title));
      const internal = (cause: Cause.Cause<unknown>) =>
        Effect.logError(`tool ${tool.name} failed`, cause).pipe(
          Effect.as(toolError([{ error: messageOf(Cause.squash(cause)), code: "internal" }])),
        );
      yield* server.addTool({
        tool: new McpSchema.Tool({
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
        }),
        annotations,
        handle: (payload) =>
          (
            built.handle(
              tool.name as keyof Tools,
              payload ?? {},
              undefined,
              decodeOptions,
            ) as Effect.Effect<
              Stream.Stream<Tool.HandlerResult<Tool.Any>, unknown, McpSchema.McpRequestContext>,
              unknown,
              McpSchema.McpRequestContext
            >
          ).pipe(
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
                return Effect.succeed(toolError([errorEnvelope(refusal)]));
              }
              if (isDeclaredFailure(error)) {
                return encodeFailure(error, encodeOptions).pipe(
                  Effect.map((encoded) => toolError((encoded as ToolFailure).lines)),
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

/**
 * One project's MCP server, answering at `/{owner}/{project}/mcp` on the
 * router it's built into. Its instructions are fixed when it's built, so it
 * serves one project; `registrations` adds the tools and prompts, which reach
 * the project's database and read the caller from `McpRequestContext` on each
 * request.
 */
export const layerProjectMcp = <E, R>(options: {
  readonly project: string;
  readonly version: string;
  readonly registrations: Layer.Layer<never, E, R>;
}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const store = yield* Store;
      const text = yield* PrimeText;
      return Layer.mergeAll(
        McpServer.layerHttp({
          name: "things",
          version: options.version,
          instructions: renderInstructions(text, { owner: store.owner, project: options.project }),
          path: `/${store.owner}/${options.project}/mcp`,
          protocols,
        }),
        options.registrations.pipe(Layer.provide(McpServer.McpServer.layer)),
      );
    }),
  );
