// The agent tools as one Effect toolkit, and the servers that serve them: one
// for each project the server has, and one for a request that names none, or
// names a project the server doesn't have. Both list every tool. Each tool's
// name, title, description, annotations and schemas are the core's (`tools`);
// each operation's handler runs the core's operation on the project's
// database, `prime` renders a procedure topic, `projects` lists the projects
// and `create_project` starts one, the only way a project is created.
//
// Every operation tool takes an optional `project`. The request's
// `X-Rotta-Project` header picks the project the call runs in, and a
// `project` argument naming a different project is refused: a relay sends
// the argument as the header, and a client that sends both must agree.
import {
  Caller,
  isObject,
  operations,
  projectNameError,
  refusalOf,
  toRefusal,
  tools,
  ValidationError,
  withoutProject,
  type IdCounter,
  type OperationError,
  type OperationName,
  type ToolDefinition,
  type ToolName,
} from "@rotta/core";
import { sameProjectName } from "@rotta/core/projectName";
import { Effect, Layer, Option, Schema } from "effect";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import { HttpServerRequest } from "effect/http";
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
import { projectHeader, registerDatabases } from "./project.ts";
import { layerProjectDatabase, ProjectDatabase } from "./ProjectDatabase.ts";
import { Store } from "./Store.ts";

/**
 * Whether a call writes: a read's doesn't, nor does one whose only writes
 * renew claims, which runs where reads do.
 */
const writes = (definition: ToolDefinition) =>
  !definition.readOnly && definition.writesOnlyRenewals !== true;

const toolOf = (name: ToolName) => {
  const definition = tools[name] as ToolDefinition;
  return Tool.make(definition.name, {
    description: definition.description,
    parameters: definition.input as Schema.Codec<unknown>,
    success: (definition.output ?? Schema.String) as Schema.Codec<unknown>,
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

/** Every tool, as each server lists it. */
export const RottaToolkit = Toolkit.make(
  ...[...operationNames, "prime" as const, "projects" as const, "create_project" as const].map(
    (name) => toolOf(name),
  ),
);

type Handler = (input: unknown) => Effect.Effect<unknown, ToolRefusal, McpSchema.McpRequestContext>;

// ---------------------------------------------------------------------------
// refusals

const validation = (field: string, reason: string): ToolRefusal =>
  refusalOf(new ValidationError({ field, reason }));

const internal = (error: { readonly message: string }): ToolRefusal => ({
  code: "internal",
  message: error.message,
});

/**
 * A call to a project the server doesn't have: the projects it does, and the
 * ways on, another name or `create_project`.
 */
const unknownProject = (project: string, existing: ReadonlyArray<string>): ToolRefusal => ({
  code: "unknown_project",
  message:
    `no project ${JSON.stringify(project)} on this server. ` +
    (existing.length === 0
      ? "No projects exist yet."
      : `Existing projects: ${existing.join(", ")}.`),
  fix:
    "Pass an existing project as `project`, or check the name with `rotta identify`. " +
    `If the human wants a new project by this name, call create_project with project ${JSON.stringify(project)}.`,
  project,
  existing,
});

/** A call whose request names no project. */
const noProject = (argument: string | undefined): ToolRefusal =>
  argument === undefined
    ? {
        code: "no_project",
        message: "This session names no project.",
        fix:
          "Pass `project`: the project the human names, or the `project.value` of `rotta identify` " +
          "run in the session's directory. Call `projects` to list the server's projects, and " +
          "create_project only when the human wants a new one.",
      }
    : {
        code: "no_project",
        message:
          "The server reads a call's project from its X-Rotta-Project header, and this request sends none.",
        fix:
          "Connect through the rotta relay (`rotta mcp`), which sends `project` as that header, " +
          "or send the header yourself.",
      };

/** A call whose `project` argument names a different project from its request's header. */
const projectMismatch = (argument: string, header: string): ToolRefusal =>
  validation(
    "project",
    `project ${JSON.stringify(argument)} isn't this request's project ${JSON.stringify(header)}, ` +
      "named by its X-Rotta-Project header: send one project",
  );

/** The `project` a call's input carries, if it carries a string. */
const projectArgument = (input: unknown): string | undefined => {
  const project = isObject(input) ? input["project"] : undefined;
  return typeof project === "string" ? project : undefined;
};

// ---------------------------------------------------------------------------
// handlers

/**
 * The handlers every server shares: `prime`, `projects` and `create_project`,
 * which work whether or not the request names a project, with
 * `operation` as each operation tool's handler.
 */
const makeHandlers = (operation: (name: OperationName) => Handler) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const prime = yield* makePrimeHandler;
    const handlers: Record<string, Handler> = {
      prime: prime as Handler,
      projects: () =>
        Effect.gen(function* () {
          yield* registerDatabases(store);
          const projects = yield* store.directory.listProjects;
          return { items: projects.map(({ name, aliases }) => ({ name, aliases })) };
        }).pipe(Effect.mapError(internal)),
      create_project: (input) =>
        Effect.gen(function* () {
          const { project } = input as { readonly project: string };
          const invalid = projectNameError(project);
          if (invalid !== undefined) return yield* Effect.fail(validation("project", invalid));
          yield* registerDatabases(store).pipe(Effect.mapError(internal));
          const existing = yield* store.directory
            .resolveProject(project)
            .pipe(Effect.mapError(internal));
          if (existing !== undefined) return { project: existing, created: false };
          return yield* store.createProject(project).pipe(
            Effect.catchTag("StoreError", (error) => Effect.fail(internal(error))),
            Effect.catchTag(["NameTakenError", "InvalidNameError"], (error) =>
              Effect.fail(
                validation(
                  "project",
                  `can't create project ${JSON.stringify(project)}: ${error.message}`,
                ),
              ),
            ),
          );
        }),
    };
    for (const name of operationNames) handlers[name] = operation(name);
    return handlers as never;
  });

/**
 * A project's handlers: each operation runs on the project's database as the
 * request's actor (`currentActor`), a read (or ready, whose only writes renew
 * claims) through `ProjectDatabase.read` and a write through
 * `ProjectDatabase.write`, once its `project` argument, if any, is found to
 * name this project.
 */
export const layerHandlers = RottaToolkit.toLayer(
  Effect.gen(function* () {
    const database = yield* ProjectDatabase;
    const identity = yield* Identity;
    const store = yield* Store;
    // The argument names this project by its name or an alias, ignoring case.
    const checkArgument = (argument: string | undefined) =>
      argument === undefined || argument === database.project
        ? Effect.void
        : store.directory.resolveProject(argument).pipe(
            Effect.mapError(internal),
            Effect.flatMap((resolved) =>
              resolved === database.project
                ? Effect.void
                : Effect.fail(projectMismatch(argument, database.project)),
            ),
          );
    return yield* makeHandlers((name) => {
      const run = operations[name] as (
        input: unknown,
      ) => Effect.Effect<unknown, OperationError, SqlClient | IdCounter | Caller>;
      const write = writes(tools[name]);
      return (input) =>
        Effect.gen(function* () {
          yield* checkArgument(projectArgument(input));
          const actor = yield* currentActor(identity);
          const operation = run(withoutProject(input as object)).pipe(
            Effect.mapError((error: OperationError): ToolRefusal => toRefusal(error)),
            Effect.provideService(Caller, { actor }),
          );
          if (!write) return yield* database.read(operation);
          return yield* database
            .write(operation)
            .pipe(
              Effect.catchTag("NameTakenError", (error) =>
                Effect.fail(
                  validation(
                    "project",
                    `can't open project ${JSON.stringify(database.project)}: ${error.message}`,
                  ),
                ),
              ),
            );
        });
    });
  }),
);

/**
 * The handlers of the server for a request that names no project, or one the
 * server doesn't have: each operation is refused, as `no_project` or
 * `unknown_project`, or as a validation error when its `project` argument
 * names a different project from the header.
 */
const layerUnservedHandlers = RottaToolkit.toLayer(
  Effect.gen(function* () {
    const store = yield* Store;
    const refuse: Handler = (input) =>
      Effect.gen(function* () {
        const argument = projectArgument(input);
        const request = yield* Effect.serviceOption(HttpServerRequest.HttpServerRequest);
        const header = Option.isSome(request) ? (request.value.headers[projectHeader] ?? "") : "";
        if (header === "") return yield* Effect.fail(noProject(argument));
        if (argument !== undefined && !sameProjectName(argument, header)) {
          return yield* Effect.fail(projectMismatch(argument, header));
        }
        const existing = yield* store.directory.listProjects.pipe(Effect.mapError(internal));
        return yield* Effect.fail(
          unknownProject(
            header,
            existing.map(({ name }) => name),
          ),
        );
      });
    return yield* makeHandlers(() => refuse);
  }),
);

/** Registers the tools and prompts on an `McpServer`, the tools served by `handlers`. */
const registrationsWith = <A, E, R>(handlers: Layer.Layer<A, E, R>) =>
  Layer.mergeAll(
    Layer.effectDiscard(registerToolkit(RottaToolkit)),
    Layer.effectDiscard(registerPrompts),
  ).pipe(Layer.provide(handlers));

/** Registers the tools and prompts on a project's `McpServer`. */
export const layerRegistrations = registrationsWith(layerHandlers);

/** A project's MCP server over the project's database. */
export const layerProjectServer = (project: string, version: string) =>
  Layer.unwrap(
    Effect.map(PrimeText, (text) => {
      const instructions = renderInstructions(text, { project });
      return layerMcp({
        version,
        instructions: () => instructions,
        registrations: layerRegistrations,
      });
    }),
  ).pipe(Layer.provide(layerProjectDatabase(project)));

/**
 * The MCP server for a request that names no project, or names one the server
 * doesn't have: every tool, of which `prime`, `projects` and `create_project`
 * work, and instructions that say how to choose a project, or that name the
 * missing one.
 */
export const layerUnservedServer = (version: string) =>
  Layer.unwrap(
    Effect.map(PrimeText, (text) => {
      const none = renderNoProject(text);
      return layerMcp({
        version,
        instructions: (request) => {
          const header = request?.headers[projectHeader] ?? "";
          return header === ""
            ? none
            : renderInstructions(text, { project: header, unknown: true });
        },
        registrations: registrationsWith(layerUnservedHandlers),
      });
    }),
  );
