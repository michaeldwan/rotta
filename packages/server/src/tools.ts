// The agent tools as one Effect toolkit, and the server that serves them for
// one project. Each tool's name, title, description, annotations and schemas
// are the core's (`tools`); each handler runs the core's operation for it, or,
// for `prime`, renders a procedure topic.
import {
  Caller,
  errorEnvelope,
  IdCounter,
  operations,
  PartialFailure,
  tools,
  type OperationError,
  type OperationName,
  type ToolName,
} from "@things/core";
import { Effect, Layer, Schema } from "effect";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import { SqlClient } from "effect/sql/SqlClient";
import {
  actorOf,
  currentClient,
  layerProjectMcp,
  makePrimeHandler,
  registerPrompts,
  registerToolkit,
  TextResult,
  toolFailure,
  type ToolFailure,
} from "./mcp.ts";
import { Store } from "./Store.ts";

const toolOf = (name: ToolName) => {
  const definition = tools[name];
  return Tool.make(definition.name, {
    description: definition.description,
    parameters: definition.input as Schema.Codec<unknown>,
    success: (definition.output ?? Schema.String) as Schema.Codec<unknown>,
    failure: toolFailure("partialResult" in definition ? definition.partialResult : undefined),
    dependencies: [McpSchema.McpRequestContext],
  })
    .annotate(Tool.Title, definition.title)
    .annotate(Tool.Readonly, definition.readOnly)
    .annotate(Tool.Destructive, !definition.readOnly && definition.destructive)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, false)
    .annotate(TextResult, definition.output === undefined);
};

const operationNames = Object.keys(operations) as ReadonlyArray<OperationName>;

export const ThingsToolkit = Toolkit.make(
  ...[...operationNames, "prime" as const].map((name) => toolOf(name)),
);

const failure = (error: OperationError): ToolFailure =>
  error instanceof PartialFailure ? { lines: error.lines } : { lines: [errorEnvelope(error)] };

type Handler = (input: unknown) => Effect.Effect<unknown, ToolFailure, McpSchema.McpRequestContext>;

/**
 * The handlers: each operation runs on the project database's services it's
 * built with, as the caller the request's `clientInfo` names.
 */
export const layerHandlers = ThingsToolkit.toLayer(
  Effect.gen(function* () {
    const database = yield* Effect.context<SqlClient | IdCounter>();
    const handlers: Record<string, Handler> = { prime: (yield* makePrimeHandler) as Handler };
    for (const name of operationNames) {
      const run = operations[name] as (
        input: unknown,
      ) => Effect.Effect<unknown, OperationError, SqlClient | IdCounter | Caller>;
      handlers[name] = (input) =>
        Effect.flatMap(currentClient, (client) =>
          run(input).pipe(
            Effect.mapError(failure),
            Effect.provideService(Caller, {
              actor: actorOf(client),
              ...(client?.name ? { agent: client.name } : {}),
            }),
            Effect.provide(database),
          ),
        );
    }
    return handlers as never;
  }),
);

/** Registers the tools and prompts on a project's `McpServer`. */
export const layerRegistrations = Layer.mergeAll(
  Layer.effectDiscard(registerToolkit(ThingsToolkit)),
  Layer.effectDiscard(registerPrompts),
).pipe(Layer.provide(layerHandlers));

/** A project's MCP server over the project's database. */
export const layerProjectServer = (project: string, version: string) =>
  Layer.unwrap(
    Effect.map(Store, (store) =>
      layerProjectMcp({ project, version, registrations: layerRegistrations }).pipe(
        Layer.provide(store.database(project)),
      ),
    ),
  );
