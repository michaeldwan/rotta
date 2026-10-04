import { SummaryGenerationError, SummaryGenerator, type SummarySource } from "@things/core";
import { layerApp, layerSummaryWorker, summaryBatchSize } from "@things/server";
import { Duration, Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, assert, beforeEach, describe, it } from "vitest";
import { layerPrimeText } from "../src/primeText.ts";
import { layerOwnerIdentity, layerStoreDirectory } from "../src/StoreDirectory.ts";

// The summary worker in the whole app, in process, with a fake generator: MCP
// writes ask it for a pass once they commit.

type Json = Record<string, any>; // oxlint-disable-line typescript/no-explicit-any
type Source = Parameters<SummaryGenerator["Service"]["generate"]>[0];

let dir: string;
let handler: (request: Request) => Promise<Response>;
let dispose: () => Promise<void>;
/** What the fake generator answers; each source it was given is recorded in `given`. */
let answer: (source: Source) => Effect.Effect<string, SummaryGenerationError>;
let given: Array<Source>;

/** Starts the app with its worker, which sweeps when it starts and every `interval`. */
const start = (interval?: Duration.Input) => {
  const generator = Layer.succeed(SummaryGenerator, {
    name: "test",
    generate: (source) => Effect.suspend(() => (given.push(source), answer(source))),
  });
  const app = layerApp({ version: "test", store: { path: dir, live: false } }).pipe(
    Layer.provideMerge(
      layerSummaryWorker(interval === undefined ? {} : { interval }).pipe(Layer.provide(generator)),
    ),
    Layer.provideMerge(
      Layer.mergeAll(layerStoreDirectory(dir), layerOwnerIdentity(dir), layerPrimeText),
    ),
  );
  const web = HttpRouter.toWebHandler(app, { disableLogger: true });
  handler = (request) => web.handler(request);
  dispose = web.dispose;
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "things-summaries-"));
  await mkdir(join(dir, "projects"));
  await writeFile(join(dir, "projects", "things.db"), "");
  given = [];
  answer = (source) => Effect.succeed(`summary of ${source.title}`);
  start();
});

afterEach(async () => {
  await dispose();
  await rm(dir, { recursive: true, force: true });
});

let rpc = 0;
const mcp = async (name: string, args: Json) => {
  const response = await handler(
    new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: {
        "x-things-project": "things",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++rpc,
        method: "tools/call",
        params: {
          name,
          arguments: args,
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
  assert.notStrictEqual(envelope.result.isError, true, JSON.stringify(envelope.result));
  return envelope.result.structuredContent as Json;
};

/** Rows of a query on the project's database. */
const query = (sql: string) => {
  const db = new DatabaseSync(join(dir, "projects", "things.db"), { readOnly: true });
  try {
    return db.prepare(sql).all() as Array<Json>;
  } finally {
    db.close();
  }
};

const summaries = () =>
  query("SELECT thing_id, text, current FROM summary_state ORDER BY thing_id");

/** Waits until `check` holds, failing with `what` after a few seconds. */
const until = async (what: string, check: () => boolean) => {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await delay(25);
  }
  assert.fail(`timed out waiting until ${what}`);
};

describe("the summary worker", () => {
  it("summarizes each thing with a body after the write that gives it one", async () => {
    const plan = await mcp("create", { title: "the plan", type: "plan", body: "the body" });
    await mcp("create", { title: "only a title" });
    await until("the plan is summarized", () => summaries().length === 1);
    const note = await mcp("create", { title: "a note", body: "what it is about" });
    await until("the note is summarized", () => summaries().length === 2);
    assert.deepStrictEqual(summaries(), [
      { thing_id: plan.id, text: "summary of the plan", current: 1 },
      { thing_id: note.id, text: "summary of a note", current: 1 },
    ]);
    assert.deepStrictEqual(
      given.map((source) => source.title),
      ["the plan", "a note"],
    );

    // A later write to its contents brings the summary up to date; a comment doesn't ask for one.
    await mcp("add_comment", { id: plan.id, body: "some context" });
    await mcp("update", { id: plan.id, title: "the plan, renamed" });
    await until("the summary is current", () => {
      const row = summaries().find((row) => row.thing_id === plan.id);
      return row?.current === 1 && row.text.endsWith("renamed");
    });
    assert.lengthOf(given, 3);
    assert.deepInclude(given.at(-1) as SummarySource, { title: "the plan, renamed" });
  });

  it("leaves a thing queued when generation fails, without failing the write", async () => {
    answer = () => Effect.fail(new SummaryGenerationError({ message: "the command exited 1" }));
    const plan = await mcp("create", { title: "the plan", type: "plan", body: "why" });
    const step = await mcp("create", { title: "a step", type: "task", parent: plan.id });
    assert.strictEqual(step.title, "a step");
    await until("the generator is called", () => given.length === 1);
    await delay(50);
    assert.deepStrictEqual(summaries(), []);
    assert.deepStrictEqual(query("SELECT thing_id FROM summary_queue"), [{ thing_id: plan.id }]);
  });

  it("tries a failed summary again once its contents change, not on writes that leave them alone", async () => {
    answer = () => Effect.fail(new SummaryGenerationError({ message: "the command exited 1" }));
    const plan = await mcp("create", { title: "the plan", type: "plan", body: "why" });
    await mcp("create", { title: "a step", type: "task", parent: plan.id });
    await until("the generator is called", () => given.length === 1);
    assert.deepInclude(query("SELECT failures, error FROM summary_attempts")[0], {
      failures: 1,
      error: "the command exited 1",
    });

    // Another child asks for a pass, but the plan's contents are the same.
    answer = (source) => Effect.succeed(`summary of ${source.title}`);
    await mcp("create", { title: "another step", type: "task", parent: plan.id });
    await delay(300);
    assert.lengthOf(given, 1);

    await mcp("update", { id: plan.id, body: "edited" });
    await until("the plan is summarized", () => summaries().length === 1);
    assert.deepStrictEqual(query("SELECT * FROM summary_attempts"), []);
  });

  it("works through a backlog bigger than one pass, in passes that follow each other", async () => {
    // The first summary waits until every plan is written, so the next pass
    // finds them all queued, more than one pass takes.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    answer = (source) =>
      Effect.as(
        Effect.promise(() => gate),
        `summary of ${source.title}`,
      );
    const count = summaryBatchSize + 2;
    for (let i = 0; i < count; i++) {
      const plan = await mcp("create", { title: `plan ${i}`, type: "plan", body: "why" });
      await mcp("create", { title: "a step", type: "task", parent: plan.id });
    }
    release();
    await until("every plan is summarized", () => summaries().length === count);
    assert.isTrue(summaries().every((row) => row.current === 1));
  });

  it("gets past summaries that keep failing to the ones queued behind them", async () => {
    // A pass takes the newest plans first, and every one it takes fails, so it
    // asks for no other; the sweep's pass leaves them out and gets to plan 1.
    // The first summary waits until every plan is written, as above.
    await dispose();
    start(Duration.seconds(1));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    answer = (source) =>
      Effect.andThen(
        Effect.promise(() => gate),
        source.title === "plan 0" || source.title === "plan 1"
          ? Effect.succeed(`summary of ${source.title}`)
          : Effect.fail(new SummaryGenerationError({ message: "the command timed out" })),
      );
    const plans: Array<Json> = [];
    for (let i = 0; i < summaryBatchSize + 2; i++) {
      const plan = await mcp("create", { title: `plan ${i}`, type: "plan", body: "why" });
      await mcp("create", { title: "a step", type: "task", parent: plan.id });
      plans.push(plan);
    }
    release();
    await until("the plans behind the failing ones are summarized", () => summaries().length === 2);
    assert.sameMembers(
      summaries().map((row) => row.thing_id),
      [plans[0]!.id, plans[1]!.id],
    );
    // Each failing plan was tried once: the sweeps leave them out until their retry time.
    for (const plan of plans.slice(2)) {
      assert.lengthOf(
        given.filter((source) => source.title === plan.title),
        1,
      );
    }
  });

  it("asks for no other pass after one in which every summary failed", async () => {
    // As with a broken command: everything fails. The first summary waits
    // until every plan is written, so the next pass finds more than it takes.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    answer = () =>
      Effect.andThen(
        Effect.promise(() => gate),
        Effect.fail(new SummaryGenerationError({ message: "claude: not logged in" })),
      );
    for (let i = 0; i < summaryBatchSize + 2; i++) {
      const plan = await mcp("create", { title: `plan ${i}`, type: "plan", body: "why" });
      await mcp("create", { title: "a step", type: "task", parent: plan.id });
    }
    release();
    await until("the writes' pass has run", () => given.length >= 1 + summaryBatchSize);
    await delay(300);
    // One plan is left untried until the next write or sweep.
    assert.lengthOf(given, 1 + summaryBatchSize);
  });

  it("leaves a summary that failed out of the passes later writes ask for", async () => {
    // The first summary waits until both plans behind it are written, so the
    // next pass takes them together: one fails and one is generated.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    answer = (source) =>
      Effect.andThen(
        Effect.promise(() => gate),
        source.title === "broken"
          ? Effect.fail(new SummaryGenerationError({ message: "the command timed out" }))
          : Effect.succeed(`summary of ${source.title}`),
      );
    for (const title of ["first", "broken", "fine"]) {
      const plan = await mcp("create", { title, type: "plan", body: "why" });
      await mcp("create", { title: "a step", type: "task", parent: plan.id });
    }
    release();
    await until("the other plans are summarized", () => summaries().length === 2);

    const later = await mcp("create", { title: "later", type: "plan", body: "why" });
    await mcp("create", { title: "a step", type: "task", parent: later.id });
    await until("the later plan is summarized", () => summaries().length === 3);
    assert.lengthOf(
      given.filter((source) => source.title === "broken"),
      1,
    );
  });
});
