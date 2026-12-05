import { SqliteClient } from "@effect/sql-sqlite-node";
import { IdCounter, layerMigrate, tools, type ToolName } from "@rotta/core";
import { Effect, Layer, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { afterEach, assert, beforeEach, describe, it } from "vitest";
import { Identity, layerApp, PrimeText, Store, ToolRefusal } from "../src/index.ts";
import { primeText } from "./primeText.ts";

// The schemas the MCP server publishes and encodes with, through the whole app
// in process: the output schemas in tools/list are closed and typed, results
// are encoded without dropping a key, and a refusal decodes with the tools'
// failure schema.

type Json = Record<string, any>; // oxlint-disable-line typescript/no-explicit-any

const project = "things";

/** One existing project, backed by a fresh in-memory database for each test. */
const layerTestStore = Layer.effect(
  Store,
  Effect.gen(function* () {
    const database = yield* Layer.build(
      Layer.mergeAll(layerMigrate, IdCounter.layer).pipe(
        Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
      ),
    );
    const unexpected = () => Effect.die(new Error("test expects an existing project"));
    const connection = (name: string) =>
      name === project ? Effect.succeed(database) : unexpected();
    return Store.of({
      projects: Effect.succeed([project]),
      connection,
      database: (name) => Layer.effectContext(connection(name)),
      withEmptyDatabase: unexpected,
      createProject: unexpected,
      directory: {
        resolveProject: (name) => Effect.succeed(name === project ? project : undefined),
        listProjects: Effect.succeed([{ name: project, aliases: [] }]),
        registerProject: unexpected,
        unregisterProject: unexpected,
        registerDatabases: () => Effect.void,
      },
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
        Layer.succeed(Identity, { user: () => Effect.succeed("schema-tester") }),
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
const request = async (method: string, params: Json, name?: string) => {
  const response = await handler(
    new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: {
        "x-rotta-project": project,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": method,
        ...(name === undefined ? {} : { "mcp-name": name }),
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

const call = (name: ToolName, args: Json) => request("tools/call", { name, arguments: args }, name);

const succeed = async (name: ToolName, args: Json) => {
  const result = await call(name, args);
  assert.notStrictEqual(result.isError, true, JSON.stringify(result));
  return result.structuredContent as Json;
};

/** A refused call's refusal, one JSON object, decoded strictly with the failure schema. */
const refuse = async (name: ToolName, args: Json) => {
  const result = await call(name, args);
  assert.isTrue(result.isError, JSON.stringify(result));
  const refusal = JSON.parse(result.content[0].text as string) as Json;
  const decoded = Schema.decodeUnknownSync(ToolRefusal)(refusal, {
    onExcessProperty: "error",
    errors: "all",
  });
  assert.deepStrictEqual(decoded, refusal);
  return refusal;
};

type JsonSchema = Json;

describe("tools/list", () => {
  it("publishes closed, typed output schemas", async () => {
    const listed = (await request("tools/list", {})).tools as Array<Json>;
    const published = listed.filter((tool) => tool.outputSchema !== undefined);
    assert.strictEqual(published.length, Object.keys(tools).length - 1, "every tool but prime");
    for (const tool of published) {
      const root = tool.outputSchema as JsonSchema;
      const resolve = (node: JsonSchema): JsonSchema =>
        typeof node.$ref === "string" ? resolve(root.$defs[node.$ref.split("/").at(-1)!]) : node;
      const visited = new Set<JsonSchema>();
      const walk = (node: JsonSchema, path: string) => {
        const resolved = resolve(node);
        if (visited.has(resolved)) return;
        visited.add(resolved);
        assert.isNotEmpty(
          Object.keys(resolved).filter((key) => key !== "description"),
          `${tool.name}: ${path} is typed`,
        );
        // A thing's properties are free-form by design, and a refusal in
        // errors carries its code's own fields.
        if (path.endsWith(".properties") && resolved.properties === undefined) return;
        if (path === `${tool.name}.errors[]`) return;
        if (resolved.type === "object") {
          assert.strictEqual(
            resolved.additionalProperties,
            false,
            `${tool.name}: ${path} admits no key it doesn't name`,
          );
        }
        for (const [key, child] of Object.entries(resolved.properties ?? {})) {
          if (["status", "frontier", "verdict", "state"].includes(key)) {
            assert.isNotEmpty(resolve(child as JsonSchema).enum, `${tool.name}: ${path}.${key}`);
          }
          walk(child as JsonSchema, `${path}.${key}`);
        }
        for (const member of resolved.anyOf ?? []) walk(member, path);
        if (resolved.items !== undefined) walk(resolved.items, `${path}[]`);
      };
      walk(root, tool.name);
    }
  });
});

describe("tool results", () => {
  it("keep every key of each result's view, apply's edges included", async () => {
    const note = await succeed("create", { title: "note" });
    const plan = await succeed("create", { title: "plan", type: "plan" });
    const applied = await succeed("apply", {
      ops: [
        { op: "link", source: note.id, target: plan.id, type: "relates_to" },
        { op: "update", id: note.id, title: "note, edited" },
        { op: "add_comment", id: note.id, body: "a comment" },
      ],
    });
    // Encoded leniently, a union of all-optional structs keeps the first member
    // that fits once the keys it doesn't name are dropped: the edge would come
    // back as a thing missing its edge keys.
    assert.sameMembers(Object.keys(applied.items[0]), [
      "source_id",
      "target_id",
      "type",
      "updated_at",
      "updated_by",
    ]);
    assert.sameMembers(Object.keys(applied.items[1]), [
      "id",
      "title",
      "status",
      "frontier",
      "type",
    ]);
    assert.sameMembers(Object.keys(applied.items[2]), [
      "id",
      "thing_id",
      "body",
      "created_at",
      "created_by",
    ]);
  });
});

describe("refusals", () => {
  it("decode with the failure schema as the member their code names", async () => {
    const plan = await succeed("create", {
      title: "plan",
      type: "plan",
      goals: [{ outcome: "shipped", verification: "checked" }],
    });

    const gate = await refuse("close", { id: plan.id, status: "done", message: "finished" });
    assert.strictEqual(gate.code, "unachieved_goals");
    assert.deepStrictEqual(gate.unachieved_goals, [
      { id: 1, outcome: "shipped", state: "declared" },
    ]);
    assert.strictEqual(gate.thing_id, plan.id);

    // A call over several ids returns the ids that worked and lists the rest.
    const shown = await succeed("show", { ids: [plan.id, 999], fields: ["id", "title"] });
    assert.deepStrictEqual(shown.items, [{ id: plan.id, title: "plan" }]);
    assert.deepInclude(shown.errors[0], { code: "not_found", id: 999 });
    const missing = await refuse("show", { ids: [998, 999] });
    assert.strictEqual(missing.code, "ids_failed");
    assert.lengthOf(missing.errors, 2);

    const op = await refuse("apply", { ops: [{ op: "update", id: plan.id }] });
    assert.deepInclude(op, { code: "empty_update", op_index: 0, op: "update" });
    // A bad op is refused on its own shape, located by its index.
    const shape = await refuse("apply", {
      ops: [
        { op: "create", title: "fine" },
        { op: "close", id: plan.id, status: "finished" },
      ],
    });
    assert.deepInclude(shape, { code: "validation", op_index: 1, op: "close" });
    assert.sameMembers(
      shape.problems.map((problem: Json) => problem.path),
      ["ops[1].status", "ops[1].message"],
    );

    const input = await refuse("show", { ids: ["1"], fields: ["parents"] });
    assert.strictEqual(input.code, "validation");
    assert.deepStrictEqual(
      input.problems.map((problem: Json) => problem.path),
      ["ids[0]", "fields[0]"],
    );

    const validation = await refuse("prime", { topic: "nope" });
    assert.strictEqual(validation.code, "validation");
  });
});
