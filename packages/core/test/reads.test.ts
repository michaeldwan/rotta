import { assert, describe } from "@effect/vitest";
import { Effect } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { PartialFailure } from "../src/errors.ts";
import { STALE_AFTER_MS } from "../src/model/things.ts";
import {
  approvedPlan,
  create,
  importedIds,
  ids,
  insertClaim,
  insertGoal,
  parent,
  refuse,
  run,
  show,
  task,
  test,
  tick,
  type Json,
} from "./helpers.ts";

describe("ids", () => {
  test('a thing is named by 42, "42", "#42", its imported id, or a unique prefix of that', () =>
    Effect.gen(function* () {
      const thing = yield* create("named");
      yield* importedIds(["pj3633mwv8gj2kq1", thing.id]);
      const result = yield* run("show", {
        ids: [
          thing.id,
          String(thing.id),
          `#${thing.id}`,
          " #1 ",
          "pj3633mwv8gj2kq1",
          "pj3633mw",
          "PJ3633MW",
        ],
        fields: "id",
      });
      assert.deepStrictEqual(ids(result), [1, 1, 1, 1, 1, 1, 1]);
      for (const ref of ["nope", "#0", 0, "d5yv1mna58ew178n", 2]) {
        const error = yield* refuse("show", { ids: [ref] }, "PartialFailure");
        assert.deepStrictEqual((error as PartialFailure).lines, [
          {
            error: `thing not found: ${ref}`,
            code: "not_found",
            detail: { kind: "thing", id: String(ref) },
            input: ref,
          },
        ]);
      }
    }));
});

describe("show", () => {
  test("returns one result per id in the order given, and reports a refused id in place", () =>
    Effect.gen(function* () {
      const a = yield* create("a");
      const b = yield* create("b");
      const gone = yield* create("gone");
      yield* run("delete", { id: gone.id });
      assert.deepStrictEqual(ids(yield* run("show", { ids: [b.id, a.id], fields: "id" })), [
        b.id,
        a.id,
      ]);
      const error = (yield* refuse(
        "show",
        { ids: [a.id, gone.id, b.id], fields: "id,title" },
        "PartialFailure",
      )) as PartialFailure;
      assert.deepStrictEqual(error.lines, [
        { id: a.id, title: "a" },
        {
          error: `thing not found: ${gone.id}`,
          code: "not_found",
          detail: { kind: "thing", id: String(gone.id) },
          input: gone.id,
        },
        { id: b.id, title: "b" },
      ]);
      assert.strictEqual(error.message, error.lines.map((line) => JSON.stringify(line)).join("\n"));
      for (const args of [
        {},
        { ids: [] },
        { ids: [a.id], fields: "comments.body" },
        { ids: [a.id], fields: "outcome" },
        { ids: [a.id], fields: "effects" },
        { ids: [a.id], fields: "id,,title" },
      ]) {
        yield* refuse("show", args);
      }
    }));

  test("projects explicit, dotted and slim fields", () =>
    Effect.gen(function* () {
      const thing = yield* create("projected", { properties: { rank: 1, area: "x" } });
      const fields = (f: string) =>
        Effect.map(run("show", { ids: [thing.id], fields: f }), (r) => r.items[0]);
      assert.deepStrictEqual(yield* fields("id,title"), { id: thing.id, title: "projected" });
      assert.deepStrictEqual(yield* fields("slim"), {
        id: thing.id,
        title: "projected",
        status: "open",
      });
      assert.deepStrictEqual(yield* fields("id,properties.rank,properties.absent"), {
        id: thing.id,
        properties: { rank: 1 },
      });
      assert.deepStrictEqual(Object.keys(yield* fields("updated_by,id,title")), [
        "id",
        "title",
        "updated_by",
      ]);
    }));

  test("carries own comments, inherited context along child_of, and siblings", () =>
    Effect.gen(function* () {
      const root = yield* approvedPlan("root", { body: "Root context" });
      const nested = yield* approvedPlan("nested", { body: "Nested context" });
      yield* parent(nested.id, root.id);
      const sibling = yield* task("sibling", root.id);
      const middle = yield* task("middle", nested.id, { body: "Middle context" });
      const leaf = yield* task("leaf", middle.id);
      const rootComment = yield* run("comment", {
        id: root.id,
        title: "decided",
        body: "Root decision",
      });
      yield* tick;
      const nestedComment = yield* run("comment", { id: nested.id, body: "Nested decision" });
      const own = yield* run("comment", { id: leaf.id, body: "Leaf observation" });

      const shown = yield* show(leaf.id);
      assert.deepStrictEqual(
        shown.comments.map((c: Json) => [c.id, c.body, c.created_by]),
        [[own.id, "Leaf observation", "claude-code/test"]],
      );
      // Nearest ancestor first: bodies, then the comments homed on them.
      assert.deepStrictEqual(
        shown.inherited_context.map((e: Json) => [e.id ?? e.comment_id, e.kind ?? "body", e.body]),
        [
          [middle.id, "body", "Middle context"],
          [nested.id, "body", "Nested context"],
          [root.id, "body", "Root context"],
          [nestedComment.id, "comment", "Nested decision"],
          [rootComment.id, "comment", "Root decision"],
        ],
      );
      const inheritedComment = shown.inherited_context.find(
        (e: Json) => e.comment_id === rootComment.id,
      );
      assert.deepStrictEqual(inheritedComment, {
        comment_id: rootComment.id,
        thing_id: root.id,
        title: "decided",
        body: "Root decision",
        kind: "comment",
        created_at: rootComment.created_at,
        created_by: "claude-code/test",
      });
      assert.notProperty(shown, "siblings");
      assert.deepStrictEqual((yield* show(nested.id)).siblings, [
        { id: sibling.id, title: "sibling", status: "open" },
      ]);
      const top = yield* show(root.id);
      assert.notProperty(top, "inherited_context");
      assert.notProperty(top, "siblings");
    }));

  test("an inherited comment sharing its ancestor's id number names each under its own key", () =>
    Effect.gen(function* () {
      // Comment ids count separately from thing ids: in a fresh store the first
      // thing and the first comment are both 1.
      const root = yield* create("root", { body: "Root context" });
      const leaf = yield* create("leaf");
      yield* parent(leaf.id, root.id);
      const comment = yield* run("comment", { id: root.id, body: "Root decision" });
      assert.strictEqual(comment.id, root.id);

      const inherited = (yield* show(leaf.id)).inherited_context as Array<Json>;
      assert.deepStrictEqual(inherited, [
        { id: root.id, title: "root", body: "Root context" },
        {
          comment_id: comment.id,
          thing_id: root.id,
          title: "",
          body: "Root decision",
          kind: "comment",
          created_at: comment.created_at,
          created_by: "claude-code/test",
        },
      ]);
      // id means a thing: only the body entry has one.
      assert.deepStrictEqual(
        inherited.filter((e) => "id" in e).map((e) => e.id),
        [root.id],
      );
    }));

  test("only child_of inherits, and a shared ancestor appears once", () =>
    Effect.gen(function* () {
      const root = yield* create("root", { body: "shared body" });
      const left = yield* create("left");
      const right = yield* create("right");
      const shared = yield* create("shared");
      yield* parent(left.id, root.id);
      yield* parent(right.id, root.id);
      yield* parent(shared.id, left.id);
      yield* parent(shared.id, right.id);
      yield* run("comment", { id: root.id, body: "once" });
      const inherited = (yield* show(shared.id)).inherited_context as Array<Json>;
      assert.strictEqual(
        inherited.filter((e) => e.id === root.id && e.kind === undefined).length,
        1,
      );
      assert.strictEqual(inherited.filter((e) => e.kind === "comment").length, 1);
      const tangential = yield* create("tangential");
      for (const type of ["relates_to", "blocks", "duplicate_of", "supersedes"]) {
        yield* run("link", { source: tangential.id, target: root.id, type });
      }
      const shown = yield* show(tangential.id);
      assert.notProperty(shown, "inherited_context");
      assert.notProperty(shown, "siblings");
    }));
});

describe("list", () => {
  const setup = Effect.gen(function* () {
    const note = yield* create("Extension support", {
      body: "bodytoken here",
      subtype: "question",
      tags: ["API", "needs review"],
      properties: { area: "alpha", rank: 1, enabled: true },
    });
    const other = yield* create("Beta rollout", {
      subtype: "bug",
      tags: ["api"],
      properties: { area: "beta", rank: "1", enabled: false },
    });
    const ready = yield* approvedPlan("Approved plan", {
      subtype: "milestone",
      tags: ["api", "needs-review"],
      properties: { area: "alpha", rank: 2, enabled: true },
    });
    const blocked = yield* create("Unapproved plan", { type: "plan" });
    yield* insertGoal(blocked.id);
    const step = yield* task("Child step", blocked.id, { subtype: "chore" });
    const done = yield* create("Finished", { status: "done", message: "x" });
    const canceled = yield* create("Canceled", { status: "canceled", message: "x" });
    yield* run("comment", { id: note.id, title: "commenttitletoken", body: "commentbodytoken" });
    const grandchild = yield* create("Grandchild");
    yield* parent(grandchild.id, step.id);
    return { note, other, ready, blocked, step, done, canceled, grandchild };
  });

  const listed = (filter: Json = {}) =>
    Effect.map(run("list", { filter }), (result) => new Set(ids(result)));
  const set = (...things: Array<Json>) => new Set(things.map((t) => t.id as number));

  test("defaults to open things in the working view, oldest first", () =>
    Effect.gen(function* () {
      const t = yield* setup;
      const result = yield* run("list", {});
      assert.deepStrictEqual(ids(result), [
        t.note.id,
        t.other.id,
        t.ready.id,
        t.blocked.id,
        t.step.id,
        t.grandchild.id,
      ]);
      assert.deepStrictEqual(result.items[0], {
        id: t.note.id,
        title: "Extension support",
        status: "open",
        frontier: "open",
        type: "note",
        subtype: "question",
        updated_by: "claude-code/test",
      });
      const full = yield* run("list", { filter: { properties: { area: "beta" } }, fields: "all" });
      assert.deepStrictEqual(ids(full), [t.other.id]);
      assert.notProperty(full.items[0], "edges");
      assert.notProperty(full.items[0], "comments");
      assert.deepStrictEqual(full.items[0].properties, {
        agent: "claude-code",
        area: "beta",
        rank: "1",
        enabled: false,
      });
    }));

  test("filters on status, type, subtype, frontier and parentage", () =>
    Effect.gen(function* () {
      const t = yield* setup;
      const open = set(t.note, t.other, t.ready, t.blocked, t.step, t.grandchild);
      assert.deepStrictEqual(yield* listed({ status: "open" }), open);
      assert.deepStrictEqual(yield* listed({ status: "done" }), set(t.done));
      assert.deepStrictEqual(
        yield* listed({ status: ["done", "canceled"] }),
        set(t.done, t.canceled),
      );
      assert.deepStrictEqual(yield* listed({ type: "task" }), set(t.step));
      assert.deepStrictEqual(
        yield* listed({ type: ["plan", "task"] }),
        set(t.ready, t.blocked, t.step),
      );
      assert.deepStrictEqual(yield* listed({ subtype: ["question", "bug"] }), set(t.note, t.other));
      assert.deepStrictEqual(yield* listed({ type: "plan", subtype: "milestone" }), set(t.ready));
      assert.deepStrictEqual(yield* listed({ frontier: "ready" }), set(t.ready));
      assert.deepStrictEqual(yield* listed({ frontier: ["blocked"] }), set(t.blocked, t.step));
      assert.deepStrictEqual(yield* listed({ frontier: "done" }), set());
      assert.deepStrictEqual(yield* listed({ status: "done", frontier: "done" }), set(t.done));
      assert.deepStrictEqual(
        yield* listed({ unparented: true }),
        set(t.note, t.other, t.ready, t.blocked),
      );
      assert.deepStrictEqual(
        yield* listed({ unparented: true, type: "note" }),
        set(t.note, t.other),
      );
      assert.deepStrictEqual(yield* listed({ unparented: false }), open);
    }));

  test("search matches any term, case-insensitively, in titles, bodies, goals and comments", () =>
    Effect.gen(function* () {
      const t = yield* setup;
      for (const term of ["eXtEnSiOn", "bodytoken", "commentbodytoken", "commenttitletoken"]) {
        assert.deepStrictEqual(yield* listed({ search: term }), set(t.note));
      }
      assert.deepStrictEqual(yield* listed({ search: `${t.blocked.id}/1` }), set(t.blocked));
      assert.deepStrictEqual(yield* listed({ search: "VERIFICATION" }), set(t.ready, t.blocked));
      assert.deepStrictEqual(yield* listed({ search: "extension beta" }), set(t.note, t.other));
      assert.deepStrictEqual(yield* listed({ search: "not-present" }), set());
      assert.deepStrictEqual(
        yield* listed({ search: "extension beta", properties: { area: "beta" } }),
        set(t.other),
      );
      assert.deepStrictEqual(yield* listed({ search: `#${t.other.id}` }), set(t.other));
    }));

  test("tags need all of the normalized labels; properties match JSON values", () =>
    Effect.gen(function* () {
      const t = yield* setup;
      assert.deepStrictEqual(yield* listed({ tags: ["API"] }), set(t.note, t.other, t.ready));
      assert.deepStrictEqual(
        yield* listed({ tags: ["api", "Needs Review"] }),
        set(t.note, t.ready),
      );
      assert.deepStrictEqual(yield* listed({ tags: ["api"], subtype: "bug" }), set(t.other));
      assert.deepStrictEqual(
        yield* listed({ properties: { area: ["alpha", "beta"] } }),
        set(t.note, t.other, t.ready),
      );
      assert.deepStrictEqual(yield* listed({ properties: { rank: 1 } }), set(t.note));
      assert.deepStrictEqual(yield* listed({ properties: { rank: "1" } }), set(t.other));
      assert.deepStrictEqual(
        yield* listed({ properties: { enabled: true, area: "alpha" } }),
        set(t.note, t.ready),
      );
      assert.deepStrictEqual(yield* listed({ properties: { area: "absent" } }), set());
    }));

  test("refuses an invalid filter", () =>
    Effect.gen(function* () {
      for (const filter of [
        { status: "bogus" },
        { status: 123 },
        { type: "epic" },
        { frontier: "bogus" },
        { tags: [] },
        { tags: "not-an-array" },
        { tags: ["a,b"] },
        { properties: { area: [] } },
        { search: ["extension"] },
        { nonesuch: [1] },
      ]) {
        yield* refuse("list", { filter });
      }
      yield* refuse("list", { fields: "compact" });
    }));

  test("stale keeps open things untouched for more than 14 days", () =>
    Effect.gen(function* () {
      const old = yield* create("old");
      const touched = yield* create("touched");
      const closed = yield* create("closed", { status: "done", message: "x" });
      yield* TestClock.adjust(STALE_AFTER_MS - 1000);
      yield* run("update", { id: touched.id, body: "fresh" });
      assert.deepStrictEqual(yield* listed({ stale: true }), set());
      yield* TestClock.adjust(2000);
      assert.deepStrictEqual(yield* listed({ stale: true }), set(old));
      assert.deepStrictEqual(yield* listed({ stale: true, status: ["open", "done"] }), set(old));
      assert.deepStrictEqual(yield* listed({ stale: false }), set(old, touched));
      assert.isTrue((yield* show(old.id)).stale);
      assert.notProperty(yield* show(closed.id), "stale");
    }));

  test("carries the claimed signal", () =>
    Effect.gen(function* () {
      const thing = yield* create("claimed");
      yield* insertClaim(thing.id);
      const result = yield* run("list", {});
      assert.isTrue(result.items[0].claimed);
    }));
});

describe("tree", () => {
  test("renders each root's child_of subtree in the order given, to a depth", () =>
    Effect.gen(function* () {
      const plan = yield* create("plan", { type: "plan" });
      yield* insertGoal(plan.id);
      const step = yield* task("step", plan.id);
      const leaf = yield* create("leaf", { body: "leaf body" });
      yield* parent(leaf.id, step.id);
      const loose = yield* create("loose");
      const result = yield* run("tree", { ids: [plan.id, loose.id] });
      assert.deepStrictEqual(result.items, [
        {
          id: plan.id,
          title: "plan",
          status: "open",
          frontier: "blocked",
          type: "plan",
          children: [
            {
              id: step.id,
              title: "step",
              status: "open",
              frontier: "blocked",
              type: "task",
              children: [
                {
                  id: leaf.id,
                  title: "leaf",
                  status: "open",
                  frontier: "open",
                  type: "note",
                  children: [],
                },
              ],
            },
          ],
        },
        {
          id: loose.id,
          title: "loose",
          status: "open",
          frontier: "open",
          type: "note",
          children: [],
        },
      ]);
      assert.deepStrictEqual(
        (yield* run("tree", { ids: [plan.id], depth: 1, fields: "id" })).items[0],
        { id: plan.id, children: [{ id: step.id, children: [] }] },
      );
      const all = (yield* run("tree", { ids: [plan.id], depth: 0, fields: "all" })).items[0];
      assert.deepInclude(all.children[0].children[0], {
        id: leaf.id,
        body: "leaf body",
        children: [],
      });
      yield* refuse("tree", { ids: [plan.id], fields: "id,children" });
      yield* refuse("tree", { ids: [plan.id], depth: -1 });
      yield* refuse("tree", { ids: [] });
      yield* run("unlink", { source: leaf.id, target: step.id, type: "child_of" });
      assert.deepStrictEqual((yield* run("tree", { ids: [step.id], fields: "id" })).items[0], {
        id: step.id,
        children: [],
      });
    }));

  test("orders siblings: open before closed, plans, tasks, notes, then newest subtree activity", () =>
    Effect.gen(function* () {
      const root = yield* approvedPlan("root");
      const a = yield* create("a");
      const b = yield* create("b");
      const c = yield* create("c");
      for (const thing of [a, b, c]) {
        yield* parent(thing.id, root.id);
        yield* tick;
        yield* run("update", { id: thing.id, body: `activity on ${thing.title}` });
      }
      const order = Effect.map(run("tree", { ids: [root.id], fields: "id" }), (r) =>
        (r.items[0].children as Array<Json>).map((child) => child.id),
      );
      assert.deepStrictEqual(yield* order, [c.id, b.id, a.id]);
      const nested = yield* create("nested");
      yield* parent(nested.id, a.id);
      yield* tick;
      yield* run("comment", { id: nested.id, body: "newest activity" });
      assert.deepStrictEqual(yield* order, [a.id, c.id, b.id]);
      const step = yield* task("step", root.id);
      const plan = yield* create("child plan", { type: "plan" });
      yield* parent(plan.id, root.id);
      yield* run("update", { id: c.id, status: "done", message: "x" });
      assert.deepStrictEqual(yield* order, [plan.id, step.id, a.id, b.id, c.id]);
    }));

  test("moves an open sibling ahead of the open sibling it blocks", () =>
    Effect.gen(function* () {
      const root = yield* create("root");
      const first = yield* create("first");
      const second = yield* create("second");
      const third = yield* create("third");
      for (const thing of [first, second, third]) {
        yield* parent(thing.id, root.id);
        yield* tick;
        yield* run("update", { id: thing.id, body: "touched" });
      }
      const order = Effect.map(run("tree", { ids: [root.id], fields: "id" }), (r) =>
        (r.items[0].children as Array<Json>).map((child) => child.id),
      );
      // Newest first by default: third, second, first.
      assert.deepStrictEqual(yield* order, [third.id, second.id, first.id]);
      yield* run("link", { source: first.id, target: third.id, type: "blocks" });
      assert.deepStrictEqual(yield* order, [first.id, third.id, second.id]);
    }));
});
