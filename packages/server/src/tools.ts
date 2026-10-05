// The agent tools as one Effect toolkit, and the servers that serve them: one
// for each project, and one for a session that names no project. Each tool's
// name, title, description, annotations and schemas are the core's (`tools`);
// each handler runs the core's operation for it, or, for `prime`, renders a
// procedure topic.
import {
  Caller,
  operations,
  refusalOf,
  toRefusal,
  ValidationError,
  tools,
  type IdCounter,
  type OperationError,
  type OperationName,
  type ToolDefinition,
  type ToolName,
} from "@things/core";
import { Effect, Layer, Schema } from "effect";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import type { SqlClient } from "effect/sql/SqlClient";
import { Identity } from "./Identity.ts";
import {
  currentActor,
  layerMcp,
  makePrimeHandler,
  registerPrompts,
  registerToolkit,
  TextResult,
  ToolRefusal,
} from "./mcp.ts";
import { PrimeText, renderInstructions, renderNoProject } from "./prime.ts";
import { layerProjectDatabase, ProjectDatabase } from "./ProjectDatabase.ts";

/** The key a write's result carries when the write created the project. */
const createdProject = {
  created_project: Schema.optionalKey(Schema.String).annotate({
    description:
      "Present when this write created the project, as its first write: the project's name.",
  }),
};

/**
 * Whether a call can create the project: a write's can, while a read's, or one
 * whose only writes renew claims, can't.
 */
const createsProject = (definition: ToolDefinition) =>
  !definition.readOnly && definition.writesOnlyRenewals !== true;

// A write's result schema is its operation's output with `created_project`
// added, so a write's output must be a struct; the server refuses to start
// with one that isn't.
const successOf = (name: ToolName): Schema.Codec<unknown> => {
  const definition = tools[name];
  const output = definition.output as Schema.Codec<unknown> | undefined;
  if (output === undefined) return Schema.String as Schema.Codec<unknown>;
  if (!createsProject(definition)) return output;
  if (!("fields" in output)) {
    throw new Error(`the ${name} tool's output isn't a struct, so it can't carry created_project`);
  }
  const struct = output as unknown as Schema.Struct<Schema.Struct.Fields>;
  return Schema.Struct({ ...struct.fields, ...createdProject }).annotate(
    struct.ast.annotations ?? {},
  ) as unknown as Schema.Codec<unknown>;
};

const toolOf = (name: ToolName) => {
  const definition = tools[name];
  return Tool.make(definition.name, {
    description: definition.description,
    parameters: definition.input as Schema.Codec<unknown>,
    success: successOf(name),
    failure: ToolRefusal,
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

/** The one tool a session that names no project gets. */
export const PrimeToolkit = Toolkit.make(toolOf("prime"));

type Handler = (input: unknown) => Effect.Effect<unknown, ToolRefusal, McpSchema.McpRequestContext>;

/**
 * The handlers: each operation runs on the project's database as the
 * request's actor (`currentActor`), a read (or ready, whose only writes renew
 * claims) through `ProjectDatabase.read` and a write through
 * `ProjectDatabase.write`, whose result names the project in `created_project`
 * when the write created it. A first write the directory refuses the project's
 * name for (taken since the request named it) is a validation refusal.
 */
export const layerHandlers = ThingsToolkit.toLayer(
  Effect.gen(function* () {
    const database = yield* ProjectDatabase;
    const identity = yield* Identity;
    const handlers: Record<string, Handler> = { prime: (yield* makePrimeHandler) as Handler };
    for (const name of operationNames) {
      const run = operations[name] as (
        input: unknown,
      ) => Effect.Effect<unknown, OperationError, SqlClient | IdCounter | Caller>;
      handlers[name] = (input) =>
        Effect.flatMap(currentActor(identity), (actor) => {
          const operation = run(input).pipe(
            Effect.mapError((error: OperationError): ToolRefusal => toRefusal(error)),
            Effect.provideService(Caller, { actor }),
          );
          if (!createsProject(tools[name])) return database.read(operation);
          return database.write(operation).pipe(
            Effect.map(({ result, created }) =>
              created ? { ...(result as object), created_project: database.project } : result,
            ),
            Effect.catchTag("NameTakenError", (error) =>
              Effect.fail<ToolRefusal>(
                refusalOf(
                  new ValidationError({
                    reason: `can't create project ${JSON.stringify(database.project)}: ${error.message}`,
                  }),
                ),
              ),
            ),
          );
        });
    }
    return handlers as never;
  }),
);

/** Registers the tools and prompts on a project's `McpServer`. */
export const layerRegistrations = Layer.mergeAll(
  Layer.effectDiscard(registerToolkit(ThingsToolkit)),
  Layer.effectDiscard(registerPrompts),
).pipe(Layer.provide(layerHandlers));

/**
 * A project's MCP server over the project's database. Its instructions mark
 * the project new until the project has a database.
 */
export const layerProjectServer = (project: string, version: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const text = yield* PrimeText;
      const database = yield* ProjectDatabase;
      const existing = renderInstructions(text, { project, isNew: false });
      const fresh = renderInstructions(text, { project, isNew: true });
      return layerMcp({
        version,
        instructions: () => (database.isNew() ? fresh : existing),
        registrations: layerRegistrations,
      });
    }),
  ).pipe(Layer.provide(layerProjectDatabase(project)));

/**
 * The MCP server for a session that names no project: only `prime`, which, as
 * the instructions do, says how to choose a project.
 */
export const layerNoProjectServer = (version: string) =>
  Layer.unwrap(
    Effect.map(PrimeText, (text) => {
      const noProject = renderNoProject(text);
      const handlers = PrimeToolkit.toLayer({ prime: () => Effect.succeed(noProject) });
      return layerMcp({
        version,
        instructions: () => noProject,
        registrations: Layer.effectDiscard(registerToolkit(PrimeToolkit)).pipe(
          Layer.provide(handlers),
        ),
      });
    }),
  );
