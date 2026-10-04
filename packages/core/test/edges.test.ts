import { assert, describe } from "@effect/vitest";
import { Clock, Effect } from "effect";
import {
  approvedPlan,
  author,
  create,
  parents,
  refuse,
  run,
  runAs,
  show,
  task,
  test,
  tick,
} from "./helpers.ts";

const edgeTypes = ["child_of", "blocks", "duplicate_of", "supersedes", "relates_to"] as const;
const iso = (ms: number) => new Date(ms).toISOString();

describe("link and unlink", () => {
  test("every type reads in both directions, refuses duplicates, and can be removed and linked again", () =>
    Effect.gen(function* () {
      for (const type of edgeTypes) {
        const at = iso(yield* Clock.currentTimeMillis);
        const source = yield* create(`${type} source`);
        const target = yield* create(`${type} target`);
        const args = { source: source.id, target: target.id, type };
        assert.deepStrictEqual(yield* run("link", args), {
          source_id: source.id,
          target_id: target.id,
          type,
          updated_at: at,
          updated_by: author.actor,
        });
        assert.deepStrictEqual((yield* show(source.id, ["edges"])).edges, {
          outgoing: {
            [type]: [
              {
                id: target.id,
                title: target.title,
                status: "open",
                summary: null,
                updated_at: at,
                updated_by: author.actor,
              },
            ],
          },
        });
        assert.deepStrictEqual(
          (yield* show(target.id, ["edges"])).edges.incoming[type].map((e: { id: number }) => e.id),
          [source.id],
        );
        yield* refuse("link", args, "duplicate_edge");
        assert.deepInclude(yield* run("unlink", { ...args }), {
          source_id: source.id,
          target_id: target.id,
          type,
        });
        assert.notProperty(yield* show(source.id), "edges");
        assert.notProperty(yield* show(target.id), "edges");
        yield* refuse("unlink", args, "not_found");
        yield* tick;
        const relinked = yield* runAs({ actor: { agent: "pi", session: "relinker" } }, "link", {
          ...args,
        });
        assert.deepStrictEqual(relinked.updated_by, { agent: "pi", session: "relinker" });
        yield* run("unlink", args);
      }
    }));

  test("refuses a self-link, a missing end, and bad input", () =>
    Effect.gen(function* () {
      const live = yield* create("live");
      const deleted = yield* create("deleted");
      yield* run("delete", { id: deleted.id });
      for (const type of edgeTypes) {
        yield* refuse("link", { source: live.id, target: live.id, type });
        yield* refuse("unlink", { source: live.id, target: live.id, type }, "not_found");
        for (const tool of ["link", "unlink"] as const) {
          yield* refuse(tool, { source: deleted.id, target: live.id, type }, "not_found");
          yield* refuse(tool, { source: live.id, target: deleted.id, type }, "not_found");
        }
      }
      const other = yield* create("other");
      for (const tool of ["link", "unlink"] as const) {
        for (const args of [
          { source: live.id, target: other.id, type: "unsupported-edge" },
          { source: live.id, target: other.id },
          { source: null, target: other.id, type: "relates_to" },
          { source: live.id, target: other.id, type: "relates_to", message: "no narration" },
          { source: live.id, target: other.id, type: "relates_to", fields: ["type"] },
          { source: "", target: other.id, type: "relates_to" },
          { source: String(live.id), target: other.id, type: "relates_to" },
          { source: live.id, target: `#${other.id}`, type: "relates_to" },
        ]) {
          yield* refuse(tool, args);
        }
      }
      assert.notProperty(yield* show(live.id), "edges");
    }));

  test("child_of and blocks refuse direct and transitive cycles; the other types allow reverse edges", () =>
    Effect.gen(function* () {
      for (const type of ["child_of", "blocks"] as const) {
        const a = yield* create(`${type} a`);
        const b = yield* create(`${type} b`);
        const c = yield* create(`${type} c`);
        yield* run("link", { source: a.id, target: b.id, type });
        yield* refuse("link", { source: b.id, target: a.id, type }, "cycle");
        yield* run("link", { source: b.id, target: c.id, type });
        yield* refuse("link", { source: c.id, target: a.id, type }, "cycle");
        assert.notProperty((yield* show(c.id)).edges, "outgoing");
        yield* run("unlink", { source: b.id, target: c.id, type });
        yield* run("link", { source: c.id, target: a.id, type });
      }
      for (const type of ["duplicate_of", "supersedes", "relates_to"] as const) {
        const a = yield* create(`${type} a`);
        const b = yield* create(`${type} b`);
        yield* run("link", { source: a.id, target: b.id, type });
        yield* run("link", { source: b.id, target: a.id, type });
        const edges = (yield* show(a.id)).edges;
        assert.deepStrictEqual(
          edges.outgoing[type].map((e: { id: number }) => e.id),
          [b.id],
        );
        assert.deepStrictEqual(
          edges.incoming[type].map((e: { id: number }) => e.id),
          [b.id],
        );
      }
    }));

  test("unlink can't strand a live task, but can remove one of two qualifying parents", () =>
    Effect.gen(function* () {
      const first = yield* approvedPlan("first");
      const step = yield* task("step", first.id);
      const args = { source: step.id, target: first.id, type: "child_of" };
      yield* refuse("unlink", args, "task_parent_required");
      assert.deepStrictEqual(yield* parents(step.id), [first.id]);
      const second = yield* create("second", { type: "plan" });
      yield* run("link", { source: step.id, target: second.id, type: "child_of" });
      yield* run("unlink", args);
      assert.deepStrictEqual(yield* parents(step.id), [second.id]);
      // A note isn't a qualifying parent.
      const note = yield* create("note");
      yield* run("link", { source: step.id, target: note.id, type: "child_of" });
      yield* refuse(
        "unlink",
        { source: step.id, target: second.id, type: "child_of" },
        "task_parent_required",
      );
    }));
});
