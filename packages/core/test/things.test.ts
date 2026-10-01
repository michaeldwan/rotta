import { assert, describe } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import {
  approvedPlan,
  author,
  create,
  ids,
  insertClaim,
  insertGoal,
  parent,
  parents,
  refuse,
  run,
  runAs,
  show,
  T0,
  task,
  test,
  tick,
} from "./helpers.ts";

const iso = (ms: number) => new Date(ms).toISOString();

describe("new", () => {
  test("defaults to an open note recorded as the caller, with its agent", () =>
    Effect.gen(function* () {
      const note = yield* create("a note");
      assert.deepStrictEqual(note, {
        id: 1,
        title: "a note",
        status: "open",
        frontier: "open",
        type: "note",
        body: "",
        properties: { agent: "claude-code" },
        created_at: iso(T0),
        updated_at: iso(T0),
        created_by: author.actor,
        updated_by: author.actor,
      });
    }));

  test("keeps caller metadata, including its own agent and filed_from", () =>
    Effect.gen(function* () {
      const properties = { agent: "someone-else", filed_from: { cwd: "/repo" }, scope: ["x"] };
      const thing = yield* create("metadata", { properties });
      assert.deepStrictEqual(thing.properties, properties);
      const quiet = yield* runAs({ actor: "pi/1" }, "new", { title: "no agent", fields: "all" });
      assert.isUndefined(quiet.properties);
      assert.strictEqual(quiet.created_by, "pi/1");
    }));

  test("round-trips body, subtype, properties of every JSON type and normalized tags", () =>
    Effect.gen(function* () {
      const payload = {
        type: "plan",
        body: "line one\nline two",
        subtype: "milestone",
        tags: ["API", "  needs   review  ", "api"],
        properties: { rank: 3, rank_text: "3", enabled: false, nested: { values: [1, "two"] } },
      };
      const plan = yield* create("explicit plan", payload);
      const shown = yield* show(plan.id);
      for (const thing of [plan, shown]) {
        assert.strictEqual(thing.type, "plan");
        assert.strictEqual(thing.body, payload.body);
        assert.strictEqual(thing.subtype, "milestone");
        assert.deepStrictEqual(thing.tags, ["api", "needs-review"]);
        assert.deepStrictEqual(thing.properties, { ...payload.properties, agent: "claude-code" });
      }
      // A goalless plan is blocked on itself.
      assert.strictEqual(plan.frontier, "blocked");
      assert.deepStrictEqual(plan.frontier_reasons, [{ thing_id: plan.id, type: "no_goals" }]);
    }));

  test("refuses bad input without creating a row", () =>
    Effect.gen(function* () {
      for (const args of [
        {},
        { title: "" },
        { title: "bad\u0007title" },
        { title: "x", type: "epic" },
        { title: "x", status: "planned" },
        { title: "x", status: null },
        { title: "x", subtype: "  " },
        { title: "x", subtype: "tab\there" },
        { title: "x", priorty: "high" },
        { title: "x", properties: { tags: ["hidden"] } },
        { title: "x", properties: { created_by: "spoofed" } },
        { title: "x", body: { "@file": "/not-read" } },
        { title: "x", tags: ["a,b"] },
        { title: "x", tags: ["  "] },
        { title: "x", tags: ["rtl‮override"] },
        { title: "x", goals: [{ outcome: "only one half" }] },
        { title: "x", goals: [{ outcome: "one half", verification: " " }] },
        {
          title: "x",
          goals: [{ outcome: "o", verification: "v", stamp: { verdict: "approved" } }],
        },
        { title: "x", goals: [{ outcome: "o", verification: "v", id: 1 }] },
        { title: "x", fields: "bogus" },
        { title: "x", fields: "compact" },
      ]) {
        yield* refuse("new", args);
      }
      yield* refuse("new", { title: "root task", type: "task" }, "task_parent_required");
      assert.deepStrictEqual(
        ids(yield* run("list", { filter: { status: ["open", "done", "canceled"] } })),
        [],
      );
    }));

  test("a closed create needs a message, which lands as a comment; an open one's message is dropped", () =>
    Effect.gen(function* () {
      for (const status of ["done", "canceled"]) {
        for (const message of [undefined, "", "  "]) {
          yield* refuse("new", {
            title: "x",
            status,
            ...(message === undefined ? {} : { message }),
          });
        }
        const closed = yield* create(`closed ${status}`, { status, message: "imported" });
        assert.strictEqual(closed.status, status);
        const shown = yield* show(closed.id);
        assert.strictEqual(shown.comments.length, 1);
        assert.deepInclude(shown.comments[0], { body: "imported", to_status: status });
        assert.notProperty(shown.comments[0], "from_status");
      }
      const open = yield* create("open with message", { message: "not a transition" });
      assert.notProperty(yield* show(open.id), "comments");
    }));

  test("returns the working view by default, and honors slim and explicit fields", () =>
    Effect.gen(function* () {
      const created = yield* run("new", { title: "working view", body: "hidden" });
      assert.deepStrictEqual(created, {
        id: 1,
        title: "working view",
        status: "open",
        frontier: "open",
        type: "note",
      });
      assert.deepStrictEqual(yield* run("new", { title: "slim", fields: "slim" }), {
        id: 2,
        title: "slim",
        status: "open",
      });
      assert.deepStrictEqual(
        yield* run("new", {
          title: "dotted",
          properties: { a: { b: 1, c: 2 } },
          fields: "id,properties.a.b",
        }),
        { id: 3, properties: { a: { b: 1 } } },
      );
    }));
});

describe("update", () => {
  test("edits the fields it names and leaves the rest", () =>
    Effect.gen(function* () {
      const thing = yield* create("original", {
        body: "original body",
        subtype: "question",
        tags: ["old"],
        properties: { area: "keep" },
      });
      yield* tick;
      const renamed = yield* runAs({ actor: "pi/editor" }, "update", {
        id: thing.id,
        title: "renamed",
        fields: "all",
      });
      assert.deepInclude(renamed, {
        title: "renamed",
        body: "original body",
        subtype: "question",
        tags: ["old"],
        created_by: author.actor,
        created_at: thing.created_at,
        updated_by: "pi/editor",
        updated_at: iso(T0 + 1000),
      });
      yield* run("update", { id: thing.id, body: "new body", subtype: "spike", tags: ["New Tag"] });
      assert.deepInclude(yield* show(thing.id), {
        body: "new body",
        subtype: "spike",
        tags: ["new-tag"],
        properties: { area: "keep", agent: "claude-code" },
      });
      yield* run("update", { id: thing.id, body: null, subtype: null, tags: [] });
      const cleared = yield* show(thing.id);
      assert.strictEqual(cleared.body, "");
      assert.notProperty(cleared, "subtype");
      assert.notProperty(cleared, "tags");
      yield* run("update", { id: `#${thing.id}`, subtype: "back", body: "" });
      assert.strictEqual((yield* show(thing.id)).subtype, "back");
    }));

  test("refuses an empty or invalid patch and leaves the row as it was", () =>
    Effect.gen(function* () {
      const thing = yield* create("stable");
      const before = yield* show(thing.id);
      yield* refuse("update", { id: thing.id }, "empty_update");
      yield* refuse("update", { id: thing.id, message: "only a message" }, "empty_update");
      for (const patch of [
        { status: "planned" },
        { subtype: " " },
        { properties: { tags: [] } },
        { properties: null },
        { title: null },
        { status: null },
        { title: "x", fields: "bogus" },
        { title: "x", created_by: "forged" },
        { id: null, title: "x" },
      ]) {
        yield* refuse("update", { id: thing.id, ...patch });
      }
      yield* refuse("update", { title: "no id" });
      yield* refuse("update", { id: "", title: "x" });
      yield* refuse("update", { id: 999, title: "x" }, "not_found");
      assert.deepStrictEqual(yield* show(thing.id), before);
    }));

  test("merges properties by key: null deletes, a nested object replaces", () =>
    Effect.gen(function* () {
      const thing = yield* create("props", {
        properties: { keep: "same", edit: "old", drop: "x", nested: { old: true, shared: 1 } },
      });
      yield* run("update", {
        id: thing.id,
        properties: { edit: "new", drop: null, add: ["one", 2], nested: { shared: 2 } },
      });
      const properties = (yield* show(thing.id)).properties;
      assert.deepStrictEqual(properties, {
        agent: "claude-code",
        keep: "same",
        edit: "new",
        add: ["one", 2],
        nested: { shared: 2 },
      });
      yield* run("update", { id: thing.id, properties: { absent: null } });
      assert.deepStrictEqual((yield* show(thing.id)).properties, properties);
      // A reserved key may be deleted, for a row that carries one from before.
      yield* run("update", { id: thing.id, properties: { tags: null } });
    }));

  test("a close needs a message, narrates the transition, and can be reopened", () =>
    Effect.gen(function* () {
      for (const status of ["done", "canceled"]) {
        const note = yield* create(`closing ${status}`);
        yield* refuse("update", { id: note.id, status });
        yield* refuse("update", { id: note.id, status, message: " " });
        assert.strictEqual((yield* show(note.id)).status, "open");
        yield* run("update", { id: note.id, status, message: "because" });
        const closed = yield* show(note.id);
        assert.strictEqual(closed.status, status);
        assert.strictEqual(closed.frontier, status);
        assert.strictEqual(closed.comments.length, 1);
        assert.deepInclude(closed.comments[0], {
          body: "because",
          from_status: "open",
          to_status: status,
        });
        yield* run("update", { id: note.id, title: "renamed while closed" });
        assert.strictEqual((yield* show(note.id)).status, status);
        yield* run("update", { id: note.id, status: "open" });
        assert.strictEqual((yield* show(note.id)).status, "open");
      }
    }));

  test("a close drops the claim", () =>
    Effect.gen(function* () {
      const note = yield* create("claimed");
      yield* insertClaim(note.id);
      assert.isTrue((yield* show(note.id)).claimed);
      yield* run("update", { id: note.id, status: "done", message: "finished" });
      assert.notProperty(yield* show(note.id), "claimed");
    }));

  test("comments merge removes only what it names, once each, homed on the thing", () =>
    Effect.gen(function* () {
      const note = yield* create("home");
      const other = yield* create("elsewhere");
      const first = yield* run("comment", { id: note.id, body: "removedtoken first" });
      const second = yield* run("comment", { id: note.id, body: "removedtoken second" });
      const keep = yield* run("comment", { id: note.id, body: "remaining" });
      const foreign = yield* run("comment", { id: other.id, body: "foreign" });
      yield* run("update", { id: note.id, comments: [] });
      assert.strictEqual((yield* show(note.id)).comments.length, 3);
      const before = yield* show(note.id);
      for (const comments of [
        [
          { id: first.id, remove: true },
          { id: foreign.id, remove: true },
        ],
        [
          { id: first.id, remove: true },
          { id: first.id, remove: true },
        ],
        [{ id: first.id }],
        [{ id: first.id, remove: false }],
        [{ id: first.id, remove: true, body: "edited" }],
        [{ body: "append attempt" }],
        [{ id: "nope", remove: true }],
      ]) {
        yield* refuse("update", { id: note.id, title: "must roll back", comments });
        assert.deepStrictEqual(yield* show(note.id), before);
      }
      yield* run("update", {
        id: note.id,
        comments: [
          { id: first.id, remove: true },
          { id: String(second.id), remove: true },
        ],
      });
      assert.deepStrictEqual(
        (yield* show(note.id)).comments.map((c: { id: number }) => c.id),
        [keep.id],
      );
      assert.deepStrictEqual(ids(yield* run("list", { filter: { search: "removedtoken" } })), []);
      yield* refuse("update", { id: note.id, comments: [{ id: first.id, remove: true }] });
    }));
});

describe("type invariants", () => {
  test("a task needs a live plan or task parent, judged on the final state of the write", () =>
    Effect.gen(function* () {
      const plan = yield* approvedPlan("plan");
      const step = yield* create("step");
      yield* refuse("update", { id: step.id, type: "task" }, "task_parent_required");
      const note = yield* create("note parent");
      yield* parent(step.id, note.id);
      yield* refuse("update", { id: step.id, type: "task" }, "task_parent_required");
      assert.strictEqual((yield* show(step.id)).type, "note");
      // Retype and reparent together land on where the row ends up.
      const moved = yield* run("update", {
        id: step.id,
        type: "task",
        reparent_to: plan.id,
        fields: "type,effects",
      });
      assert.strictEqual(moved.type, "task");
      assert.deepStrictEqual(moved.effects, [
        {
          record: { id: note.id, title: "note parent", status: "open", type: "note" },
          relation: "removed_parent",
        },
      ]);
      const nested = yield* task("nested", step.id);
      // Retyping the parent away from task strands its task child.
      yield* refuse("update", { id: step.id, type: "note" }, "task_parent_required");
      // Closing a task takes it out of the rule; reopening puts it back in.
      yield* run("update", { id: nested.id, status: "done", message: "done" });
      yield* run("update", { id: step.id, type: "note" });
      yield* refuse("update", { id: nested.id, status: "open" }, "task_parent_required");
      // Unparenting a task is refused atomically.
      yield* run("update", { id: step.id, type: "task" });
      for (const destination of [null, note.id]) {
        yield* refuse("update", { id: step.id, reparent_to: destination }, "task_parent_required");
        assert.deepStrictEqual(yield* parents(step.id), [plan.id]);
      }
      yield* run("update", { id: step.id, type: "note", reparent_to: null });
      assert.deepStrictEqual(yield* parents(step.id), []);
    }));

  test("live goals need type plan: demoting a plan with goals is refused", () =>
    Effect.gen(function* () {
      const plan = yield* create("plan", { type: "plan" });
      yield* insertGoal(plan.id);
      const error = yield* refuse("update", { id: plan.id, type: "note" }, "goals_require_plan");
      assert.deepStrictEqual("detail" in error ? error.detail : undefined, {
        thing_id: plan.id,
        type: "note",
        goal_ids: [1],
      });
      assert.strictEqual((yield* show(plan.id)).type, "plan");
      // A write that doesn't touch type or goals doesn't revalidate stored rows.
      const sql = yield* SqlClient;
      yield* sql`UPDATE things SET type = 'note' WHERE id = ${plan.id}`;
      yield* run("update", { id: plan.id, body: "fixing prose lands" });
    }));
});

describe("reparent_to", () => {
  test("replaces every parent, reports the removed ones, and leaves descendants in place", () =>
    Effect.gen(function* () {
      const a = yield* create("a", { type: "plan" });
      const b = yield* create("b", { type: "plan" });
      const c = yield* create("c", { type: "plan" });
      const note = yield* create("note");
      const below = yield* create("below");
      yield* parent(note.id, a.id);
      yield* parent(note.id, b.id);
      yield* parent(below.id, note.id);
      const moved = yield* run("update", { id: note.id, reparent_to: c.id, fields: "effects" });
      assert.deepStrictEqual(
        moved.effects.map((e: { relation: string; record: { id: number } }) => [
          e.relation,
          e.record.id,
        ]),
        [
          ["removed_parent", a.id],
          ["removed_parent", b.id],
        ],
      );
      assert.deepStrictEqual(yield* parents(note.id), [c.id]);
      assert.deepStrictEqual(yield* parents(below.id), [note.id]);
      yield* run("update", { id: note.id, reparent_to: null });
      assert.deepStrictEqual(yield* parents(note.id), []);
      yield* refuse("update", { id: note.id, reparent_to: 999 }, "not_found");
      yield* refuse("update", { id: note.id, reparent_to: note.id });
      yield* refuse("update", { id: note.id, reparent_to: below.id }, "cycle");
    }));

  test("keeps an existing destination edge as it was, and accepts a closed destination", () =>
    Effect.gen(function* () {
      const destination = yield* create("destination");
      const note = yield* create("note");
      yield* parent(note.id, destination.id);
      const before = (yield* show(note.id)).edges;
      yield* tick;
      const unchanged = yield* runAs({ actor: "pi/x" }, "update", {
        id: note.id,
        reparent_to: destination.id,
        fields: "effects",
      });
      assert.deepStrictEqual(unchanged, {});
      assert.deepStrictEqual((yield* show(note.id)).edges, before);
      const closed = yield* create("closed", { status: "canceled", message: "dismissed" });
      yield* run("update", { id: note.id, reparent_to: closed.id });
      assert.deepStrictEqual(yield* parents(note.id), [closed.id]);
    }));
});

describe("cancel cascade", () => {
  test("cancels open work it owns with a comment each, keeps shared work and notes, and drops claims", () =>
    Effect.gen(function* () {
      const root = yield* approvedPlan("root");
      const outside = yield* approvedPlan("outside");
      const child = yield* task("child", root.id);
      const grandchild = yield* task("grandchild", child.id);
      const finished = yield* task("finished", root.id);
      yield* run("update", { id: finished.id, status: "done", message: "earlier" });
      const shared = yield* task("shared", root.id);
      yield* parent(shared.id, outside.id);
      const note = yield* create("retained discovery");
      yield* parent(note.id, root.id);
      yield* insertClaim(child.id);

      const canceled = yield* run("update", {
        id: root.id,
        status: "canceled",
        message: "drop the work",
        fields: "status,effects",
      });
      assert.strictEqual(canceled.status, "canceled");
      assert.deepStrictEqual(
        canceled.effects.map((e: { relation: string; record: { id: number; status: string } }) => [
          e.relation,
          e.record.id,
          e.record.status,
        ]),
        [
          ["cascaded_descendant", child.id, "canceled"],
          ["cascaded_descendant", grandchild.id, "canceled"],
          ["preserved_boundary", shared.id, "open"],
        ],
      );
      for (const id of [child.id, grandchild.id]) {
        const shown = yield* show(id);
        assert.strictEqual(shown.status, "canceled");
        assert.notProperty(shown, "claimed");
        assert.strictEqual(shown.comments.length, 1);
        assert.deepInclude(shown.comments[0], {
          body: `Canceled because ancestor #${root.id} was canceled.`,
          from_status: "open",
          to_status: "canceled",
        });
      }
      assert.strictEqual((yield* show(finished.id)).status, "done");
      assert.strictEqual((yield* show(shared.id)).status, "open");
      assert.strictEqual((yield* show(note.id)).status, "open");
      assert.deepStrictEqual(yield* parents(note.id), [root.id]);
    }));
});

describe("comment", () => {
  test("homes one comment on a live thing, with a title, a body or both", () =>
    Effect.gen(function* () {
      const note = yield* create("home");
      const full = yield* runAs({ actor: "pi/commenter" }, "comment", {
        id: `#${note.id}`,
        title: "decision",
        body: "the prose",
        fields: "all",
      });
      assert.deepStrictEqual(full, {
        id: 1,
        thing_id: note.id,
        title: "decision",
        body: "the prose",
        created_at: iso(T0),
        updated_at: iso(T0),
        created_by: "pi/commenter",
        updated_by: "pi/commenter",
      });
      assert.deepStrictEqual(yield* run("comment", { id: note.id, body: "default view" }), {
        id: 2,
        thing_id: note.id,
        body: "default view",
        created_at: iso(T0),
        created_by: author.actor,
      });
      assert.deepStrictEqual(
        yield* run("comment", { id: note.id, title: "title only", fields: "slim" }),
        {
          id: 3,
          thing_id: note.id,
          body: "",
        },
      );
      for (const args of [
        { id: note.id },
        { id: note.id, body: " " },
        { id: note.id, body: "x", status: "open" },
        { id: note.id, body: "x", fields: "type" },
        { id: note.id, title: "bad\u0007", body: "x" },
        { body: "homeless" },
      ]) {
        yield* refuse("comment", args);
      }
      yield* refuse("comment", { id: 999, body: "x" }, "not_found");
      const shown = yield* show(note.id);
      assert.strictEqual(shown.comments.length, 3);
      assert.notProperty(shown, "edges");
    }));
});

describe("delete", () => {
  test("returns the thing as it was and removes the subtree only it holds", () =>
    Effect.gen(function* () {
      const root = yield* create("root", { properties: { area: "delete" } });
      const child = yield* create("child");
      const doneChild = yield* create("done child", { status: "done", message: "x" });
      const outside = yield* create("outside");
      const shared = yield* create("shared");
      yield* parent(child.id, root.id);
      yield* parent(doneChild.id, root.id);
      yield* parent(shared.id, root.id);
      yield* parent(shared.id, outside.id);
      yield* run("comment", { id: root.id, body: "context" });
      yield* refuse("delete", { id: root.id, fields: "not_a_field" });
      assert.strictEqual((yield* show(root.id)).title, "root");
      yield* tick;

      const deleted = yield* run("delete", { id: root.id, fields: "all" });
      assert.deepInclude(deleted, {
        id: root.id,
        title: "root",
        frontier: "open",
        properties: { area: "delete", agent: "claude-code" },
        created_at: iso(T0),
        updated_at: iso(T0 + 1000),
      });
      assert.notProperty(deleted, "edges");
      assert.deepStrictEqual(
        deleted.effects.map((e: { relation: string; record: { id: number } }) => [
          e.relation,
          e.record.id,
        ]),
        [
          ["cascaded_descendant", child.id],
          ["cascaded_descendant", doneChild.id],
          ["preserved_boundary", shared.id],
        ],
      );
      for (const id of [root.id, child.id, doneChild.id]) {
        yield* refuse("show", { ids: [id] }, "PartialFailure");
        yield* refuse("update", { id, title: "cannot resurrect" }, "not_found");
        yield* refuse("comment", { id, body: "x" }, "not_found");
        yield* refuse("delete", { id }, "not_found");
      }
      assert.deepStrictEqual(yield* parents(shared.id), [outside.id]);
      assert.deepStrictEqual(
        ids(yield* run("list", { filter: { status: ["open", "done", "canceled"] } })),
        [outside.id, shared.id],
      );
      // A deleted thing's number is never handed out again.
      assert.strictEqual((yield* create("next")).id, shared.id + 1);
    }));

  test("keeps the derived frontier in the snapshot and projects slim", () =>
    Effect.gen(function* () {
      const blocked = yield* create("blocked note", { type: "plan" });
      assert.strictEqual((yield* run("delete", { id: blocked.id })).frontier, "blocked");
      const slim = yield* create("slim");
      assert.deepStrictEqual(yield* run("delete", { id: slim.id, fields: "slim" }), {
        id: slim.id,
        title: "slim",
        status: "open",
      });
    }));

  test("refuses to strand a task held at the boundary by a note", () =>
    Effect.gen(function* () {
      const plan = yield* approvedPlan("plan");
      const note = yield* create("note");
      const step = yield* task("step", plan.id);
      yield* parent(step.id, note.id);
      yield* refuse("delete", { id: plan.id }, "task_parent_required");
      assert.strictEqual((yield* show(plan.id)).title, "plan");
      yield* run("delete", { id: note.id });
      assert.deepStrictEqual(yield* parents(step.id), [plan.id]);
    }));
});
