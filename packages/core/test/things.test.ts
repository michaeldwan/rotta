import { assert, describe } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import {
  approvedPlan,
  author,
  create,
  createClosed,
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
  whole,
} from "./helpers.ts";

const iso = (ms: number) => new Date(ms).toISOString();

describe("create", () => {
  test("defaults to an open note recorded as the caller", () =>
    Effect.gen(function* () {
      const note = yield* create("a note");
      assert.deepStrictEqual(note, {
        id: 1,
        title: "a note",
        status: "open",
        frontier: "open",
        type: "note",
        body: "",
        created_at: iso(T0),
        updated_at: iso(T0),
        created_by: author.actor,
        updated_by: author.actor,
      });
    }));

  test("keeps caller metadata, including an agent and filed_from", () =>
    Effect.gen(function* () {
      const properties = { agent: "someone-else", filed_from: { cwd: "/repo" }, scope: ["x"] };
      const thing = yield* create("metadata", { properties });
      assert.deepStrictEqual(thing.properties, properties);
      const quiet = yield* whole(
        yield* runAs({ actor: { user: "someone" } }, "create", { title: "no agent" }),
      );
      assert.isUndefined(quiet.properties);
      assert.deepStrictEqual(quiet.created_by, { user: "someone" });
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
        assert.deepStrictEqual(thing.properties, payload.properties);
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
        { title: "x", status: "open" },
        { title: "x", message: "a closed create" },
        { title: "x", parent: "1" },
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
        { title: "x", fields: ["id"] },
        { title: "x", fields: "all" },
      ]) {
        yield* refuse("create", args);
      }
      yield* refuse("create", { title: "root task", type: "task" }, "task_parent_required");
      yield* refuse("create", { title: "lost", parent: 999 }, "not_found");
      assert.deepStrictEqual(
        ids(yield* run("list", { filter: { status: ["open", "done", "canceled"] } })),
        [],
      );
    }));

  test("parent files the thing under it with the create, so a task lands in one call", () =>
    Effect.gen(function* () {
      const plan = yield* approvedPlan("plan");
      const step = yield* create("step", { type: "task", parent: plan.id });
      assert.strictEqual(step.frontier, "ready");
      assert.deepStrictEqual(yield* parents(step.id), [plan.id]);
      const note = yield* create("aside", { parent: step.id });
      assert.deepStrictEqual(yield* parents(note.id), [step.id]);
      // A task's parent must be a plan or a task, judged as any write is.
      yield* refuse(
        "create",
        { title: "under a note", type: "task", parent: note.id },
        "task_parent_required",
      );
    }));

  test("returns the working view", () =>
    Effect.gen(function* () {
      const created = yield* run("create", { title: "working view", body: "hidden" });
      assert.deepStrictEqual(created, {
        id: 1,
        title: "working view",
        status: "open",
        frontier: "open",
        type: "note",
      });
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
      const renamed = yield* whole(
        yield* runAs({ actor: { agent: "pi", session: "editor" } }, "update", {
          id: thing.id,
          title: "renamed",
        }),
      );
      assert.deepInclude(renamed, {
        title: "renamed",
        body: "original body",
        subtype: "question",
        tags: ["old"],
        created_by: author.actor,
        created_at: thing.created_at,
        updated_by: { agent: "pi", session: "editor" },
        updated_at: iso(T0 + 1000),
      });
      yield* run("update", { id: thing.id, body: "new body", subtype: "spike", tags: ["New Tag"] });
      assert.deepInclude(yield* show(thing.id), {
        body: "new body",
        subtype: "spike",
        tags: ["new-tag"],
        properties: { area: "keep" },
      });
      yield* run("update", { id: thing.id, body: null, subtype: null, tags: [] });
      const cleared = yield* show(thing.id);
      assert.strictEqual(cleared.body, "");
      assert.notProperty(cleared, "subtype");
      assert.notProperty(cleared, "tags");
      yield* refuse("update", { id: `#${thing.id}`, subtype: "back" });
      yield* run("update", { id: thing.id, subtype: "back", body: "" });
      assert.strictEqual((yield* show(thing.id)).subtype, "back");
    }));

  test("refuses an empty or invalid patch and leaves the row as it was", () =>
    Effect.gen(function* () {
      const thing = yield* create("stable");
      const before = yield* show(thing.id);
      yield* refuse("update", { id: thing.id }, "empty_update");
      for (const patch of [
        { status: "done", message: "update closes nothing" },
        { goals: [] },
        { comments: [] },
        { reparent_to: null },
        { status: "planned" },
        { subtype: " " },
        { properties: { tags: [] } },
        { properties: null },
        { title: null },
        { status: null },
        { title: "x", fields: ["title"] },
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
});

describe("close and reopen", () => {
  test("a close needs a message, narrates the transition, and can be reopened", () =>
    Effect.gen(function* () {
      for (const status of ["done", "canceled"]) {
        const note = yield* create(`closing ${status}`);
        yield* refuse("close", { id: note.id, status });
        yield* refuse("close", { id: note.id, status, message: " " });
        yield* refuse("close", { id: note.id, status: "open", message: "not a close" });
        assert.strictEqual((yield* show(note.id)).status, "open");
        yield* run("close", { id: note.id, status, message: "because" });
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
        yield* run("reopen", { id: note.id });
        const reopened = yield* show(note.id);
        assert.strictEqual(reopened.status, "open");
        assert.strictEqual(reopened.comments.length, 1);
        yield* run("reopen", { id: note.id, message: "still open" });
        assert.deepInclude((yield* show(note.id)).comments[1], {
          body: "still open",
          from_status: "open",
          to_status: "open",
        });
      }
      yield* refuse("close", { id: 999, status: "done", message: "gone" }, "not_found");
      yield* refuse("reopen", { id: 999 }, "not_found");
    }));

  test("a close drops the claim", () =>
    Effect.gen(function* () {
      const note = yield* create("claimed");
      yield* insertClaim(note.id);
      assert.isTrue((yield* show(note.id)).claimed);
      yield* run("close", { id: note.id, status: "done", message: "finished" });
      assert.notProperty(yield* show(note.id), "claimed");
    }));
});

describe("comments", () => {
  test("delete_comment removes the one comment it names, once, and records the write", () =>
    Effect.gen(function* () {
      const note = yield* create("home");
      const other = yield* create("elsewhere");
      const first = yield* run("add_comment", { id: note.id, body: "removedtoken first" });
      const keep = yield* run("add_comment", { id: note.id, body: "remaining" });
      const foreign = yield* run("add_comment", { id: other.id, body: "foreign" });
      const before = yield* show(note.id);
      for (const args of [{}, { id: String(first.id) }, { id: first.id, thing: note.id }]) {
        yield* refuse("delete_comment", args);
      }
      yield* refuse("delete_comment", { id: 999 }, "not_found");
      assert.deepStrictEqual(yield* show(note.id), before);
      yield* tick;
      const deleted = yield* runAs(
        { actor: { agent: "pi", session: "remover" } },
        "delete_comment",
        { id: first.id },
      );
      assert.deepStrictEqual(deleted, {
        id: first.id,
        thing_id: note.id,
        body: "removedtoken first",
        created_at: first.created_at,
        created_by: author.actor,
      });
      const after = yield* show(note.id);
      assert.deepStrictEqual(
        after.comments.map((c: { id: number }) => c.id),
        [keep.id],
      );
      assert.deepStrictEqual(after.updated_by, { agent: "pi", session: "remover" });
      assert.strictEqual((yield* show(other.id)).comments[0].id, foreign.id);
      assert.deepStrictEqual(ids(yield* run("list", { filter: { search: "removedtoken" } })), []);
      yield* refuse("delete_comment", { id: first.id }, "not_found");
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
      // Retype and move together, in one apply, land on where the row ends up.
      const [, moved] = (yield* run("apply", {
        ops: [
          { op: "update", id: step.id, type: "task" },
          { op: "move", id: step.id, parent: plan.id },
        ],
      })).items;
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
      yield* run("close", { id: nested.id, status: "done", message: "done" });
      yield* run("update", { id: step.id, type: "note" });
      yield* refuse("reopen", { id: nested.id }, "task_parent_required");
      // Unparenting a task is refused atomically.
      yield* run("update", { id: step.id, type: "task" });
      for (const destination of [null, note.id]) {
        yield* refuse("move", { id: step.id, parent: destination }, "task_parent_required");
        assert.deepStrictEqual(yield* parents(step.id), [plan.id]);
      }
      yield* run("apply", {
        ops: [
          { op: "update", id: step.id, type: "note" },
          { op: "move", id: step.id, parent: null },
        ],
      });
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

describe("move", () => {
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
      const moved = yield* run("move", { id: note.id, parent: c.id });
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
      yield* run("move", { id: note.id, parent: null });
      assert.deepStrictEqual(yield* parents(note.id), []);
      yield* refuse("move", { id: note.id }, "validation");
      yield* refuse("move", { id: note.id, parent: 999 }, "not_found");
      yield* refuse("move", { id: note.id, parent: note.id });
      yield* refuse("move", { id: note.id, parent: below.id }, "cycle");
    }));

  test("keeps an existing destination edge as it was, and accepts a closed destination", () =>
    Effect.gen(function* () {
      const destination = yield* create("destination");
      const note = yield* create("note");
      yield* parent(note.id, destination.id);
      const before = (yield* show(note.id)).edges;
      yield* tick;
      const unchanged = yield* runAs({ actor: { agent: "pi", session: "x" } }, "move", {
        id: note.id,
        parent: destination.id,
      });
      assert.notProperty(unchanged, "effects");
      assert.deepStrictEqual((yield* show(note.id)).edges, before);
      const closed = yield* createClosed("closed", "canceled");
      yield* run("move", { id: note.id, parent: closed.id });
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
      yield* run("close", { id: finished.id, status: "done", message: "earlier" });
      const shared = yield* task("shared", root.id);
      yield* parent(shared.id, outside.id);
      const note = yield* create("retained discovery");
      yield* parent(note.id, root.id);
      yield* insertClaim(child.id);

      const canceled = yield* run("close", {
        id: root.id,
        status: "canceled",
        message: "drop the work",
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

describe("add_comment", () => {
  test("homes one comment on a live thing, with a title, a body or both", () =>
    Effect.gen(function* () {
      const note = yield* create("home");
      const full = yield* runAs({ actor: { agent: "pi", session: "commenter" } }, "add_comment", {
        id: note.id,
        title: "decision",
        body: "the prose",
      });
      assert.deepStrictEqual(full, {
        id: 1,
        thing_id: note.id,
        body: "the prose",
        created_at: iso(T0),
        created_by: { agent: "pi", session: "commenter" },
      });
      assert.deepStrictEqual(yield* run("add_comment", { id: note.id, body: "default view" }), {
        id: 2,
        thing_id: note.id,
        body: "default view",
        created_at: iso(T0),
        created_by: author.actor,
      });
      assert.deepInclude(yield* run("add_comment", { id: note.id, title: "title only" }), {
        id: 3,
        thing_id: note.id,
        body: "",
      });
      for (const args of [
        { id: note.id },
        { id: note.id, body: " " },
        { id: note.id, body: "x", status: "open" },
        { id: note.id, body: "x", fields: ["id"] },
        { id: `#${note.id}`, body: "x" },
        { id: note.id, title: "bad\u0007", body: "x" },
        { body: "homeless" },
      ]) {
        yield* refuse("add_comment", args);
      }
      yield* refuse("add_comment", { id: 999, body: "x" }, "not_found");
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
      const doneChild = yield* createClosed("done child");
      const outside = yield* create("outside");
      const shared = yield* create("shared");
      yield* parent(child.id, root.id);
      yield* parent(doneChild.id, root.id);
      yield* parent(shared.id, root.id);
      yield* parent(shared.id, outside.id);
      yield* run("add_comment", { id: root.id, body: "context" });
      yield* refuse("delete", { id: root.id, fields: ["id"] });
      assert.strictEqual((yield* show(root.id)).title, "root");
      yield* tick;

      const deleted = yield* run("delete", { id: root.id });
      assert.deepInclude(deleted, {
        id: root.id,
        title: "root",
        status: "open",
        frontier: "open",
        type: "note",
      });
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
        yield* refuse("show", { ids: [id] }, "not_found");
        yield* refuse("update", { id, title: "cannot resurrect" }, "not_found");
        yield* refuse("add_comment", { id, body: "x" }, "not_found");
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

  test("keeps the derived frontier in the snapshot, in the working view", () =>
    Effect.gen(function* () {
      const blocked = yield* create("blocked note", { type: "plan" });
      assert.strictEqual((yield* run("delete", { id: blocked.id })).frontier, "blocked");
      const slim = yield* create("slim");
      assert.deepStrictEqual(yield* run("delete", { id: slim.id }), {
        id: slim.id,
        title: "slim",
        status: "open",
        frontier: "open",
        type: "note",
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
