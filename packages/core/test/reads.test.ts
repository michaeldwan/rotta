import { assert, describe } from "@effect/vitest";
import { Effect } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { thingFieldNames } from "../src/fields.ts";
import { STALE_AFTER_MS } from "../src/model/things.ts";
import {
  approvedPlan,
  create,
  createClosed,
  ids,
  insertClaim,
  insertGoal,
  parent,
  refusal,
  refuse,
  run,
  show,
  task,
  test,
  tick,
  type Json,
} from "./helpers.ts";

describe("ids", () => {
  test("a thing is named by its integer id; a string, zero or a fraction is refused", () =>
    Effect.gen(function* () {
      const thing = yield* create("named");
      assert.deepStrictEqual(ids(yield* run("show", { ids: [thing.id], fields: ["id"] })), [1]);
      for (const ref of [String(thing.id), `#${thing.id}`, "pj3633mw", 0, 1.5, null]) {
        const refused = yield* refusal("show", { ids: [ref] });
        assert.deepStrictEqual(
          (refused.problems as Array<Json>).map((problem) => problem.path),
          ["ids[0]"],
        );
      }
      for (const ref of [2, 99]) {
        const { message, ...refused } = yield* refusal("show", { ids: [ref] }, "not_found");
        assert.isString(message);
        assert.deepStrictEqual(refused, { code: "not_found", kind: "thing", id: ref });
      }
    }));
});

describe("show", () => {
  test("returns the ids that worked in the order given, and lists a refused id in errors", () =>
    Effect.gen(function* () {
      const a = yield* create("a");
      const b = yield* create("b");
      const gone = yield* create("gone");
      yield* run("delete", { id: gone.id });
      assert.deepStrictEqual(ids(yield* run("show", { ids: [b.id, a.id], fields: ["id"] })), [
        b.id,
        a.id,
      ]);
      const partial = (yield* run("show", {
        ids: [a.id, gone.id, b.id],
        fields: ["id", "title"],
      })) as { items: Array<Json>; errors: Array<Json> };
      assert.deepStrictEqual(partial.items, [
        { id: a.id, title: "a" },
        { id: b.id, title: "b" },
      ]);
      assert.deepStrictEqual(
        partial.errors.map((error): Json => ({ ...error, message: "" })),
        [{ code: "not_found", message: "", kind: "thing", id: gone.id }],
      );
      // Every id refused: one id is its own refusal, several are ids_failed.
      const both = yield* refusal("show", { ids: [gone.id, 99] }, "ids_failed");
      assert.deepStrictEqual(
        (both.errors as Array<Json>).map((error) => [error.id, error.code]),
        [
          [gone.id, "not_found"],
          [99, "not_found"],
        ],
      );
      for (const args of [
        {},
        { ids: [] },
        { ids: [a.id], fields: ["comments.body"] },
        { ids: [a.id], fields: ["outcome"] },
        { ids: [a.id], fields: ["effects"] },
        { ids: [a.id], fields: [] },
        { ids: [a.id], fields: "id,title" },
        { ids: [a.id], fields: "all" },
        { ids: [a.id], fields: ["properties.rank"] },
      ]) {
        yield* refuse("show", args);
      }
    }));

  test("projects the named fields, in canonical key order", () =>
    Effect.gen(function* () {
      const thing = yield* create("projected", { properties: { rank: 1, area: "x" } });
      const fields = (f: ReadonlyArray<string>) =>
        Effect.map(run("show", { ids: [thing.id], fields: f }), (r) => r.items[0]);
      assert.deepStrictEqual(yield* fields(["id", "title"]), { id: thing.id, title: "projected" });
      const withProperties = yield* fields(["id", "properties"]);
      assert.deepStrictEqual(Object.keys(withProperties), ["id", "properties"]);
      assert.deepInclude(withProperties.properties, { rank: 1, area: "x" });
      assert.deepStrictEqual(yield* fields(["id", "subtype"]), { id: thing.id });
      assert.deepStrictEqual(Object.keys(yield* fields(["updated_by", "id", "title"])), [
        "id",
        "title",
        "updated_by",
      ]);
    }));

  test("refuses a field it doesn't return, listing the ones it does", () =>
    Effect.gen(function* () {
      const thing = yield* create("x");
      const refused = yield* refusal("show", { ids: [thing.id], fields: ["id", "parents"] });
      const [problem] = refused.problems as Array<Json>;
      assert.strictEqual(problem!.path, "fields[1]");
      assert.includeMembers(problem!.allowed, [
        "id",
        "title",
        "edges",
        "parent_ids",
        "ancestor_ids",
      ]);
      assert.notInclude(refused.message, "properties.");
    }));

  test("carries own comments, ancestor_ids nearest first, and each ancestor with its content", () =>
    Effect.gen(function* () {
      const root = yield* approvedPlan("root", { body: "Root context" });
      const nested = yield* approvedPlan("nested", { body: "Nested context" });
      yield* parent(nested.id, root.id);
      const sibling = yield* task("sibling", root.id);
      const middle = yield* task("middle", nested.id, { body: "Middle context" });
      const leaf = yield* task("leaf", middle.id);
      const rootComment = yield* run("add_comment", {
        id: root.id,
        title: "decided",
        body: "Root decision",
      });
      yield* tick;
      yield* run("add_comment", { id: nested.id, body: "Nested decision" });
      const own = yield* run("add_comment", { id: leaf.id, body: "Leaf observation" });

      const result = yield* run("show", { ids: [leaf.id] });
      const [shown] = result.items as Array<Json>;
      assert.deepStrictEqual(
        shown!.comments.map((c: Json) => [c.id, c.body, c.created_by]),
        [[own.id, "Leaf observation", "claude-code/test"]],
      );
      assert.deepStrictEqual(shown!.parent_ids, [middle.id]);
      assert.deepStrictEqual(shown!.ancestor_ids, [middle.id, nested.id, root.id]);
      const ancestors = result.ancestors as Array<Json>;
      assert.deepStrictEqual(
        ancestors.map((a) => [a.id, a.type, a.status, a.body]),
        [
          [middle.id, "task", "open", "Middle context"],
          [nested.id, "plan", "open", "Nested context"],
          [root.id, "plan", "open", "Root context"],
        ],
      );
      const rootEntry = ancestors[2]!;
      assert.deepStrictEqual(rootEntry.goals, [
        { id: 1, outcome: `outcome ${root.id}/1`, state: "approved" },
      ]);
      assert.deepStrictEqual(rootEntry.comments, [
        {
          id: rootComment.id,
          title: "decided",
          body: "Root decision",
          created_at: rootComment.created_at,
          created_by: "claude-code/test",
        },
      ]);
      // children replaces siblings: every child of the ancestor, the shown
      // thing's own line included.
      assert.deepStrictEqual(rootEntry.children, [
        { id: nested.id, title: "nested", status: "open" },
        { id: sibling.id, title: "sibling", status: "open" },
      ]);
      assert.deepStrictEqual(
        ancestors[0]!.children.map((c: Json) => c.id),
        [leaf.id],
      );
      assert.notProperty(ancestors[0], "goals");
      assert.notProperty(ancestors[0], "comments");

      const top = yield* run("show", { ids: [root.id] });
      assert.notProperty(top.items[0], "ancestor_ids");
      assert.notProperty(top.items[0], "parent_ids");
      assert.notProperty(top, "ancestors");
    }));

  test("sends each ancestor once however many items name it, in the order first named", () =>
    Effect.gen(function* () {
      const root = yield* approvedPlan("root", { body: "Root context" });
      const nested = yield* approvedPlan("nested", { body: "Nested context" });
      yield* parent(nested.id, root.id);
      const one = yield* task("one", nested.id);
      const two = yield* task("two", nested.id);
      const other = yield* task("other", root.id);
      const result = yield* run("show", { ids: [one.id, two.id, other.id, root.id] });
      assert.deepStrictEqual(
        (result.items as Array<Json>).map((item) => item.ancestor_ids),
        [[nested.id, root.id], [nested.id, root.id], [root.id], undefined],
      );
      assert.deepStrictEqual(
        (result.ancestors as Array<Json>).map((a) => a.id),
        [nested.id, root.id],
      );
    }));

  test("ancestors come with ancestor_ids: fields without it send none", () =>
    Effect.gen(function* () {
      const root = yield* approvedPlan("root");
      const leaf = yield* task("leaf", root.id);
      const bare = yield* run("show", { ids: [leaf.id], fields: ["id", "parent_ids"] });
      assert.deepStrictEqual(bare, { items: [{ id: leaf.id, parent_ids: [root.id] }] });
      const named = yield* run("show", { ids: [leaf.id], fields: ["id", "ancestor_ids"] });
      assert.deepStrictEqual(named.items, [{ id: leaf.id, ancestor_ids: [root.id] }]);
      assert.deepStrictEqual(
        (named.ancestors as Array<Json>).map((a) => a.id),
        [root.id],
      );
    }));

  test("only child_of makes an ancestor, and an ancestor reached two ways is named once", () =>
    Effect.gen(function* () {
      const root = yield* create("root", { body: "shared body" });
      const left = yield* create("left");
      const right = yield* create("right");
      const shared = yield* create("shared");
      yield* parent(left.id, root.id);
      yield* parent(right.id, root.id);
      yield* parent(shared.id, left.id);
      yield* parent(shared.id, right.id);
      const result = yield* run("show", { ids: [shared.id] });
      assert.deepStrictEqual(result.items[0].parent_ids, [left.id, right.id]);
      assert.deepStrictEqual(result.items[0].ancestor_ids, [left.id, right.id, root.id]);
      assert.lengthOf(result.ancestors, 3);
      const tangential = yield* create("tangential");
      for (const type of ["relates_to", "blocks", "duplicate_of", "supersedes"]) {
        yield* run("link", { source: tangential.id, target: root.id, type });
      }
      const unrelated = yield* run("show", { ids: [tangential.id] });
      assert.notProperty(unrelated.items[0], "ancestor_ids");
      assert.notProperty(unrelated.items[0], "parent_ids");
      assert.notProperty(unrelated, "ancestors");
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
    const done = yield* createClosed("Finished");
    const canceled = yield* createClosed("Canceled", "canceled");
    yield* run("add_comment", {
      id: note.id,
      title: "commenttitletoken",
      body: "commentbodytoken",
    });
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
      const full = yield* run("list", {
        filter: { properties: { area: ["beta"] } },
        fields: thingFieldNames,
      });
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
      assert.deepStrictEqual(yield* listed({ status: ["open"] }), open);
      assert.deepStrictEqual(yield* listed({ status: ["done"] }), set(t.done));
      assert.deepStrictEqual(
        yield* listed({ status: ["done", "canceled"] }),
        set(t.done, t.canceled),
      );
      assert.deepStrictEqual(yield* listed({ type: ["task"] }), set(t.step));
      assert.deepStrictEqual(
        yield* listed({ type: ["plan", "task"] }),
        set(t.ready, t.blocked, t.step),
      );
      assert.deepStrictEqual(yield* listed({ subtype: ["question", "bug"] }), set(t.note, t.other));
      assert.deepStrictEqual(
        yield* listed({ type: ["plan"], subtype: ["milestone"] }),
        set(t.ready),
      );
      assert.deepStrictEqual(yield* listed({ frontier: ["ready"] }), set(t.ready));
      assert.deepStrictEqual(yield* listed({ frontier: ["blocked"] }), set(t.blocked, t.step));
      assert.deepStrictEqual(yield* listed({ frontier: ["done"] }), set());
      assert.deepStrictEqual(yield* listed({ status: ["done"], frontier: ["done"] }), set(t.done));
      assert.deepStrictEqual(
        yield* listed({ unparented: true }),
        set(t.note, t.other, t.ready, t.blocked),
      );
      assert.deepStrictEqual(
        yield* listed({ unparented: true, type: ["note"] }),
        set(t.note, t.other),
      );
      assert.deepStrictEqual(yield* listed({ unparented: false }), open);
    }));

  test("search matches every term, case-insensitively, each in a title, body, goal or comment", () =>
    Effect.gen(function* () {
      const t = yield* setup;
      for (const term of ["eXtEnSiOn", "bodytoken", "commentbodytoken", "commenttitletoken"]) {
        assert.deepStrictEqual(yield* listed({ search: term }), set(t.note));
      }
      assert.deepStrictEqual(yield* listed({ search: `${t.blocked.id}/1` }), set(t.blocked));
      assert.deepStrictEqual(yield* listed({ search: "VERIFICATION" }), set(t.ready, t.blocked));
      assert.deepStrictEqual(yield* listed({ search: "extension beta" }), set());
      assert.deepStrictEqual(
        yield* listed({ search: "extension bodytoken commentbodytoken" }),
        set(t.note),
      );
      assert.deepStrictEqual(yield* listed({ search: "extension not-present" }), set());
      assert.deepStrictEqual(
        yield* listed({ search: "plan verification" }),
        set(t.ready, t.blocked),
      );
      assert.deepStrictEqual(
        yield* listed({ search: "plan verification", subtype: ["milestone"] }),
        set(t.ready),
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
      assert.deepStrictEqual(yield* listed({ tags: ["api"], subtype: ["bug"] }), set(t.other));
      assert.deepStrictEqual(
        yield* listed({ properties: { area: ["alpha", "beta"] } }),
        set(t.note, t.other, t.ready),
      );
      assert.deepStrictEqual(yield* listed({ properties: { rank: [1] } }), set(t.note));
      assert.deepStrictEqual(yield* listed({ properties: { rank: ["1"] } }), set(t.other));
      assert.deepStrictEqual(
        yield* listed({ properties: { enabled: [true], area: ["alpha"] } }),
        set(t.note, t.ready),
      );
      assert.deepStrictEqual(yield* listed({ properties: { area: ["absent"] } }), set());
    }));

  test("refuses an invalid filter", () =>
    Effect.gen(function* () {
      for (const filter of [
        { status: "open" },
        { status: ["bogus"] },
        { status: [123] },
        { status: [] },
        { type: ["epic"] },
        { type: "plan" },
        { subtype: "bug" },
        { frontier: ["bogus"] },
        { frontier: "ready" },
        { properties: { area: "alpha" } },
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
      yield* refuse("list", { fields: ["id", "comments"] });
    }));

  test("stale keeps open things untouched for more than 14 days", () =>
    Effect.gen(function* () {
      const old = yield* create("old");
      const touched = yield* create("touched");
      const closed = yield* createClosed("closed");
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
        (yield* run("tree", { ids: [plan.id], depth: 1, fields: ["id"] })).items[0],
        { id: plan.id, children: [{ id: step.id, children: [] }] },
      );
      const all = (yield* run("tree", { ids: [plan.id], fields: thingFieldNames })).items[0];
      assert.deepInclude(all.children[0].children[0], {
        id: leaf.id,
        body: "leaf body",
        children: [],
      });
      yield* refuse("tree", { ids: [plan.id], fields: ["id", "children"] });
      yield* refuse("tree", { ids: [plan.id], depth: -1 });
      yield* refuse("tree", { ids: [plan.id], depth: 0 });
      yield* refuse("tree", { ids: [] });
      yield* run("unlink", { source: leaf.id, target: step.id, type: "child_of" });
      assert.deepStrictEqual((yield* run("tree", { ids: [step.id], fields: ["id"] })).items[0], {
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
      const order = Effect.map(run("tree", { ids: [root.id], fields: ["id"] }), (r) =>
        (r.items[0].children as Array<Json>).map((child) => child.id),
      );
      assert.deepStrictEqual(yield* order, [c.id, b.id, a.id]);
      const nested = yield* create("nested");
      yield* parent(nested.id, a.id);
      yield* tick;
      yield* run("add_comment", { id: nested.id, body: "newest activity" });
      assert.deepStrictEqual(yield* order, [a.id, c.id, b.id]);
      const step = yield* task("step", root.id);
      const plan = yield* create("child plan", { type: "plan" });
      yield* parent(plan.id, root.id);
      yield* run("close", { id: c.id, status: "done", message: "x" });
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
      const order = Effect.map(run("tree", { ids: [root.id], fields: ["id"] }), (r) =>
        (r.items[0].children as Array<Json>).map((child) => child.id),
      );
      // Newest first by default: third, second, first.
      assert.deepStrictEqual(yield* order, [third.id, second.id, first.id]);
      yield* run("link", { source: first.id, target: third.id, type: "blocks" });
      assert.deepStrictEqual(yield* order, [first.id, third.id, second.id]);
    }));
});

describe("parent_ids", () => {
  test("list and tree return a thing's child_of parents when asked, oldest first", () =>
    Effect.gen(function* () {
      const first = yield* create("first");
      const second = yield* create("second");
      const child = yield* create("child");
      yield* parent(child.id, second.id);
      yield* parent(child.id, first.id);
      const listed = yield* run("list", { fields: ["id", "parent_ids"] });
      assert.deepStrictEqual(listed.items, [
        { id: first.id },
        { id: second.id },
        { id: child.id, parent_ids: [first.id, second.id] },
      ]);
      assert.notProperty((yield* run("list", {})).items[2], "parent_ids");
      const tree = yield* run("tree", { ids: [first.id], fields: ["id", "parent_ids"] });
      assert.deepStrictEqual(tree.items[0], {
        id: first.id,
        children: [{ id: child.id, parent_ids: [first.id, second.id], children: [] }],
      });
    }));
});
