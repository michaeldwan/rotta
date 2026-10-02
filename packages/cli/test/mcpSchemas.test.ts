import { tools, type ToolName } from "@things/core";
import { layerApp, toolFailure } from "@things/server";
import { Layer, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, assert, beforeEach, describe, it } from "vitest";
import { layerPrimeText } from "../src/primeText.ts";
import { layerStoreDirectory } from "../src/StoreDirectory.ts";

// The schemas the MCP server publishes and encodes with, through the whole app
// in process: the output schemas in tools/list are closed and typed, results
// are encoded without dropping a key, and a refusal's lines decode with the
// tool's failure schema.

type Json = Record<string, any>; // oxlint-disable-line typescript/no-explicit-any

let dir: string;
let handler: (request: Request) => Promise<Response>;
let dispose: () => Promise<void>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "things-mcp-schemas-"));
  await mkdir(join(dir, "projects"));
  await writeFile(join(dir, "config.json"), JSON.stringify({ owner: "md" }));
  const app = layerApp({ version: "test", store: { path: dir, live: false } }).pipe(
    Layer.provideMerge(Layer.mergeAll(layerStoreDirectory(dir), layerPrimeText)),
  );
  const web = HttpRouter.toWebHandler(app, { disableLogger: true });
  handler = (request) => web.handler(request);
  dispose = web.dispose;
});

afterEach(async () => {
  await dispose();
  await rm(dir, { recursive: true, force: true });
});

let rpc = 0;
const request = async (method: string, params: Json, name?: string) => {
  const response = await handler(
    new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: {
        "x-things-project": "things",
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

/** A refused call's lines, decoded strictly with the tool's failure schema. */
const refuse = async (name: ToolName, args: Json) => {
  const result = await call(name, args);
  assert.isTrue(result.isError, JSON.stringify(result));
  const lines = (result.content[0].text as string)
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Json);
  const failure = toolFailure(
    "partialResult" in tools[name] ? tools[name].partialResult : undefined,
  );
  const decoded = Schema.decodeUnknownSync(failure)(
    { lines },
    { onExcessProperty: "error", errors: "all" },
  );
  assert.deepStrictEqual(decoded.lines, lines);
  return lines;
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
        // A thing's properties are free-form by design.
        if (path.endsWith(".properties") && resolved.properties === undefined) return;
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
  it("keep every key a projection selected, apply's edges included", async () => {
    const note = await succeed("new", { title: "note" });
    const plan = await succeed("new", { title: "plan", type: "plan" });
    const applied = await succeed("apply", {
      ops: [
        { op: "link", source: note.id, target: plan.id, type: "relates_to" },
        { op: "update", id: note.id, title: "note, edited" },
      ],
      fields: "source_id,updated_at",
    });
    // Encoded leniently, a union of all-optional structs keeps the first member
    // that fits once the keys it doesn't name are dropped: the edge would come
    // back as a thing with only updated_at.
    assert.deepStrictEqual(Object.keys(applied.items[0]), ["source_id", "updated_at"]);
    assert.deepStrictEqual(Object.keys(applied.items[1]), ["updated_at"]);
  });
});

describe("refusals", () => {
  it("decode with the failure schema as the member their code names", async () => {
    const plan = await succeed("new", {
      title: "plan",
      type: "plan",
      goals: [{ outcome: "shipped", verification: "checked" }],
    });

    const [gate] = await refuse("update", { id: plan.id, status: "done", message: "finished" });
    assert.strictEqual(gate!.code, "unachieved_goals");
    assert.deepStrictEqual(gate!.detail, {
      thing_id: plan.id,
      unachieved_goals: [{ id: 1, outcome: "shipped", state: "declared" }],
    });

    // A call over several ids carries a line per id: its result, or its refusal.
    const [shown, missing] = await refuse("show", { ids: [plan.id, 999], fields: "slim" });
    assert.deepStrictEqual(shown, { id: plan.id, title: "plan", status: "open" });
    assert.deepInclude(missing, { code: "not_found", input: 999 });

    const [op] = await refuse("apply", { ops: [{ op: "update", id: plan.id }] });
    assert.strictEqual(op!.code, "empty_update");

    const [validation] = await refuse("prime", { topic: "nope" });
    assert.strictEqual(validation!.code, "validation");
  });
});
