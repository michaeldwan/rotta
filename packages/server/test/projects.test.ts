// How the MCP server picks a call's project, through the whole app in
// process: the X-Rotta-Project header picks it, a `project` argument naming
// another is refused, a request naming none or a project the server lacks
// still lists every tool and refuses each operation with how to go on, and
// only create_project starts a project. Also the session's hooks, from the
// X-Rotta-Hooks header.
import { SqliteClient } from "@effect/sql-sqlite-node";
import { Directory, IdCounter, layerMigrate, tools } from "@rotta/core";
import { type Context, Effect, Layer, Schema } from "effect";
import { HttpRouter } from "effect/http";
import type { SqlClient } from "effect/sql/SqlClient";
import { afterEach, assert, beforeEach, describe, it } from "vitest";
import {
  Identity,
  layerApp,
  makeStoreDirectory,
  PrimeText,
  Store,
  ToolRefusal,
} from "../src/index.ts";
import { primeText } from "./primeText.ts";

type Json = Record<string, any>; // oxlint-disable-line typescript/no-explicit-any

/**
 * A store of in-memory databases: the directory, and one per project, which
 * `createProject` registers and makes. It starts with `things`, aliased `t`,
 * and `other`.
 */
const layerTestStore = Layer.effect(
  Store,
  Effect.gen(function* () {
    const directoryDatabase = yield* Layer.build(SqliteClient.layer({ filename: ":memory:" }));
    const onDirectory = <A, E>(operation: Effect.Effect<A, E, SqlClient>) =>
      Effect.provideContext(operation, directoryDatabase);
    yield* onDirectory(Directory.migrate);
    const directory = makeStoreDirectory(onDirectory);
    const scope = yield* Effect.scope;
    const fresh = Layer.buildWithScope(
      Layer.mergeAll(layerMigrate, IdCounter.layer).pipe(
        Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
      ),
      scope,
    ).pipe(Effect.orDie);
    const databases = new Map<string, Context.Context<SqlClient | IdCounter>>();
    const connection = (project: string) =>
      Effect.gen(function* () {
        const existing = databases.get(project);
        if (existing !== undefined) return existing;
        const database = yield* fresh;
        databases.set(project, database);
        return database;
      });
    for (const project of ["things", "other"]) {
      yield* directory.registerProject(project).pipe(Effect.orDie);
      yield* connection(project);
    }
    yield* onDirectory(Directory.addAlias("things", "t")).pipe(Effect.orDie);
    return Store.of({
      projects: Effect.sync(() => [...databases.keys()].toSorted()),
      connection,
      database: (project) => Layer.effectContext(connection(project)),
      withEmptyDatabase: (effect) =>
        Effect.flatMap(fresh, (empty) => Effect.provideContext(effect, empty)),
      createProject: (name) =>
        Effect.gen(function* () {
          const { project, registered } = yield* directory.registerProject(name);
          yield* connection(project);
          return { project, created: registered };
        }),
      directory,
      config: Effect.succeed({}),
    });
  }),
);

let handler: (request: Request) => Promise<Response>;
let dispose: () => Promise<void>;

beforeEach(() => {
  const app = layerApp({ version: "test" }).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerTestStore,
        Layer.succeed(Identity, { user: () => Effect.succeed("project-tester") }),
        Layer.succeed(PrimeText, primeText),
      ),
    ),
  );
  const web = HttpRouter.toWebHandler(app, { disableLogger: true });
  handler = (request) => web.handler(request);
  dispose = web.dispose;
});

afterEach(() => dispose());

let rpc = 0;
const request = async (
  method: string,
  params: Json,
  headers: Record<string, string> = {},
): Promise<Json> => {
  const response = await handler(
    new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": method,
        ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++rpc,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "claude-code", version: "test" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
  );
  const envelope = (await response.json()) as Json;
  assert.isUndefined(envelope.error, JSON.stringify(envelope));
  return envelope.result as Json;
};

/** A session's calls, in `project` (its X-Rotta-Project) or in none. */
const session = (project?: string, headers: Record<string, string> = {}) => {
  const sent = { ...headers, ...(project === undefined ? {} : { "x-rotta-project": project }) };
  const call = (name: string, args: Json = {}) =>
    request("tools/call", { name, arguments: args }, sent);
  return {
    instructions: async () => (await request("server/discover", {}, sent)).instructions as string,
    tools: async () =>
      ((await request("tools/list", {}, sent)).tools as Array<Json>).map((tool) => tool.name),
    succeed: async (name: string, args: Json = {}) => {
      const result = await call(name, args);
      assert.notStrictEqual(result.isError, true, JSON.stringify(result));
      return (result.structuredContent ?? result.content[0].text) as Json;
    },
    /** A topic `prime` renders. */
    prime: async (topic: string) => {
      const result = await call("prime", { topic });
      assert.notStrictEqual(result.isError, true, JSON.stringify(result));
      return result.content[0].text as string;
    },
    /** A refused call's refusal, decoded strictly with the failure schema. */
    refuse: async (name: string, args: Json = {}) => {
      const result = await call(name, args);
      assert.isTrue(result.isError, JSON.stringify(result));
      const refusal = JSON.parse(result.content[0].text as string) as Json;
      Schema.decodeUnknownSync(ToolRefusal)(refusal, { onExcessProperty: "error" });
      return refusal;
    },
  };
};

const listed = async (project: string) =>
  ((await session(project).succeed("list")).items as Array<Json>).map((thing) => thing.title);

describe("a request naming a project", () => {
  it("runs a call in the header's project, whose project argument may name it or an alias", async () => {
    const things = session("things");
    await things.succeed("create", { title: "plain" });
    await things.succeed("create", { title: "named", project: "things" });
    await things.succeed("create", { title: "by alias", project: "T" });
    await things.succeed("apply", { ops: [{ op: "create", title: "applied" }], project: "t" });
    assert.sameMembers(await listed("things"), ["plain", "named", "by alias", "applied"]);
    assert.deepStrictEqual(await listed("other"), []);
    // The header may name an alias too.
    assert.lengthOf(await listed("t"), 4);
  });

  it("refuses a project argument naming a different project, writing nothing", async () => {
    const things = session("things");
    for (const project of ["other", "missing"]) {
      const refusal = await things.refuse("create", { title: "elsewhere", project });
      assert.strictEqual(refusal.code, "validation");
      assert.match(refusal.message, /^project: .*X-Rotta-Project/);
    }
    assert.deepStrictEqual(await listed("things"), []);
    assert.deepStrictEqual(await listed("other"), []);
  });

  it("names the project in its instructions", async () => {
    assert.include(await session("things").instructions(), "  project: things\n");
  });
});

describe("a request naming a project the server lacks", () => {
  it("lists every tool, and refuses each operation as unknown_project with the projects there are", async () => {
    const missing = session("missing");
    assert.sameMembers(await missing.tools(), Object.keys(tools));
    assert.include(await missing.instructions(), "  project: missing (unknown)\n");
    for (const [name, args] of [
      ["list", {}],
      ["create", { title: "typo" }],
      ["ready", { token: "claim_11w0m3hdxr3s87bx371hdyyn1g" }],
    ] as const) {
      const refusal = await missing.refuse(name, args);
      assert.strictEqual(refusal.code, "unknown_project", name);
      assert.strictEqual(refusal.project, "missing");
      assert.deepStrictEqual(refusal.existing, ["other", "things"]);
      assert.include(refusal.message, "create_project");
    }
    assert.notInclude(await session().succeed("projects"), { name: "missing" });
    // A project argument naming another project is refused as different.
    const different = await missing.refuse("list", { project: "things" });
    assert.strictEqual(different.code, "validation");
  });

  it("starts the project with create_project, after which the same call succeeds", async () => {
    const fresh = session("scratch/fresh");
    assert.strictEqual((await fresh.refuse("list")).code, "unknown_project");
    assert.deepStrictEqual(await fresh.succeed("create_project", { project: "scratch/fresh" }), {
      project: "scratch/fresh",
      created: true,
    });
    assert.deepStrictEqual(await fresh.succeed("list"), { items: [] });
    await fresh.succeed("create", { title: "first" });
    assert.deepStrictEqual(await listed("scratch/fresh"), ["first"]);
  });
});

describe("a request naming no project", () => {
  it("lists every tool and refuses each operation as no_project", async () => {
    const none = session();
    assert.sameMembers(await none.tools(), Object.keys(tools));
    const instructions = await none.instructions();
    assert.include(instructions, "## Current context\n\n  project: none.");
    assert.include(instructions, "`create_project`");
    const refusal = await none.refuse("list");
    assert.strictEqual(refusal.code, "no_project");
    assert.include(refusal.message, "rotta identify");
    // The server reads the project from the header, not the argument.
    const argument = await none.refuse("list", { project: "things" });
    assert.strictEqual(argument.code, "no_project");
    assert.include(argument.message, "X-Rotta-Project");
  });

  it("serves prime, projects and create_project", async () => {
    const none = session();
    assert.include(await none.prime("planning"), "PLANNING");
    assert.deepStrictEqual(await none.succeed("projects"), {
      items: [
        { name: "other", aliases: [] },
        { name: "things", aliases: ["t"] },
      ],
    });
    assert.deepStrictEqual(await none.succeed("create_project", { project: "new" }), {
      project: "new",
      created: true,
    });
    assert.deepStrictEqual(await none.succeed("create_project", { project: "T" }), {
      project: "things",
      created: false,
    });
    assert.deepStrictEqual(
      ((await none.succeed("projects")).items as Array<Json>).map((project) => project.name),
      ["new", "other", "things"],
    );
    const invalid = await none.refuse("create_project", { project: "two words" });
    assert.strictEqual(invalid.code, "validation");
    assert.match(invalid.message, /^project: /);
    assert.strictEqual((await none.refuse("projects", { project: "things" })).code, "validation");
  });
});

describe("the session's hooks", () => {
  const hooks = (value: string) => session("things", { "x-rotta-hooks": value });

  it("render from X-Rotta-Hooks in the implementing and executing topics", async () => {
    const set = hooks(
      JSON.stringify({ after_task: "run the task review", after_run: "run the run review" }),
    );
    assert.include(
      await set.prime("implementing"),
      "<after_task_prompt>\n     run the task review\n",
    );
    assert.include(
      await set.prime("executing"),
      "<after_run_prompt>\nrun the run review\n</after_run_prompt>",
    );
    const unset = session("things");
    assert.notInclude(await unset.prime("implementing"), "after_task_prompt");
    assert.notInclude(await unset.prime("executing"), "after_run_prompt");
  });

  it("refuse a header that isn't JSON hooks, only in the topics that read it", async () => {
    const bad = hooks("not json");
    for (const topic of ["implementing", "executing"]) {
      const refusal = await bad.refuse("prime", { topic });
      assert.strictEqual(refusal.code, "validation", topic);
      assert.match(refusal.message, /^X-Rotta-Hooks: /, topic);
    }
    assert.include(await bad.prime("planning"), "PLANNING");
  });
});
