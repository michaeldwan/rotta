// Core behavior the MCP suite can't see: rows a delete or a comment removal
// tombstones, reads that skip deleted rows, and the reparent_notes_to, move
// and cancel cases the suite leaves out.
import { assert, describe } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import {
  actorSelect,
  approvedPlan,
  close,
  create,
  goal,
  ids,
  type Json,
  parent,
  parents,
  parseActors,
  plan,
  readyIds,
  refuse,
  run,
  runAs,
  show,
  T0,
  task,
  test,
  tick,
} from "./helpers.ts";

/** The deleted_at of every row in a table matching a condition, in rowid order. */
const deletedAt = (table: string, where: string, ...params: Array<number>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const rows = yield* sql.unsafe<{ readonly deleted_at: number | null }>(
      `SELECT deleted_at FROM ${table} WHERE ${where}`,
      params,
    );
    return rows.map((row) => row.deleted_at);
  });

const edgeDeletedAt = (source: number, target: number) =>
  Effect.map(
    deletedAt("edges", "source_id = ? AND target_id = ?", source, target),
    (rows) => rows[0],
  );

const listed = (filter: Json = {}) => Effect.map(run("list", { filter }), ids);

const sortedParents = (id: number) => Effect.map(parents(id), (list) => list.toSorted());

const sweepEffects = (result: Json) =>
  new Map(
    ((result.effects ?? []) as Array<Json>)
      .filter((effect) => effect.relation === "reparented_note")
      .map((effect) => [effect.record.id as number, effect.record as Json]),
  );

describe("delete", () => {
  test("tombstones what the thing owns and every edge it is an end of, leaving linked things live", () =>
    Effect.gen(function* () {
      const thing = yield* create("delete me", {
        goals: [goal("own")],
        properties: { area: "sync" },
      });
      const child = yield* create("child plan", { goals: [goal("child")] });
      yield* parent(child.id, thing.id);
      const blocker = yield* create("blocker");
      const target = yield* approvedPlan("target");
      yield* run("link", { source: blocker.id, target: thing.id, type: "blocks" });
      yield* run("link", { source: thing.id, target: target.id, type: "blocks" });
      yield* run("add_comment", { id: thing.id, body: "a note" });
      assert.notInclude(yield* readyIds(), target.id);
      yield* tick;

      yield* runAs({ actor: { agent: "pi", session: "deleter" } }, "delete", { id: thing.id });
      const at = T0 + 1000;
      for (const id of [thing.id, child.id]) {
        assert.deepStrictEqual(yield* deletedAt("things", "id = ?", id), [at]);
        assert.deepStrictEqual(yield* deletedAt("goals", "thing_id = ?", id), [at]);
      }
      assert.deepStrictEqual(yield* deletedAt("properties", "thing_id = ?", thing.id), [at]);
      assert.deepStrictEqual(yield* deletedAt("comments", "thing_id = ?", thing.id), [at]);
      assert.strictEqual(yield* edgeDeletedAt(blocker.id, thing.id), at);
      assert.strictEqual(yield* edgeDeletedAt(thing.id, target.id), at);
      assert.strictEqual(yield* edgeDeletedAt(child.id, thing.id), at);
      const sql = yield* SqlClient;
      const [row] = yield* sql<Json>`
        SELECT ${sql.literal(actorSelect("deleted_by"))} FROM things WHERE id = ${thing.id}
      `;
      assert.deepStrictEqual(parseActors(row).deleted_by, { agent: "pi", session: "deleter" });

      // Linked things stay, and a deleted blocker no longer blocks.
      assert.strictEqual((yield* show(blocker.id)).status, "open");
      assert.strictEqual((yield* show(target.id)).frontier, "ready");
      assert.include(yield* readyIds(), target.id);
    }));

  test("a delete that fails partway leaves every row as it was", () =>
    Effect.gen(function* () {
      const thing = yield* create("atomic", { properties: { area: "sync" } });
      const sql = yield* SqlClient;
      // The delete tombstones the thing and its properties before it reaches
      // comments, so this makes it fail after those writes.
      yield* sql`DROP TABLE comments`;
      assert.isTrue(Exit.isFailure(yield* Effect.exit(run("delete", { id: thing.id }))));
      assert.deepStrictEqual(yield* deletedAt("things", "id = ?", thing.id), [null]);
      assert.deepStrictEqual(yield* deletedAt("properties", "thing_id = ?", thing.id), [null]);
    }));

  test("cascades through the subtree it owns and stops at a shared child, keeping what is under it", () =>
    Effect.gen(function* () {
      const root = yield* create("root");
      const child = yield* create("child");
      const grandchild = yield* create("grandchild");
      const outside = yield* create("outside");
      const shared = yield* create("shared");
      const under = yield* create("under shared");
      yield* parent(child.id, root.id);
      yield* parent(grandchild.id, child.id);
      yield* parent(shared.id, root.id);
      yield* parent(shared.id, outside.id);
      yield* parent(under.id, shared.id);

      const deleted = yield* run("delete", { id: root.id });
      assert.deepStrictEqual(
        (deleted.effects as Array<Json>).map((e) => [e.relation, e.record.id]),
        [
          ["cascaded_descendant", child.id],
          ["cascaded_descendant", grandchild.id],
          ["preserved_boundary", shared.id],
        ],
      );
      assert.isNotNull(yield* edgeDeletedAt(child.id, root.id));
      assert.isNotNull(yield* edgeDeletedAt(grandchild.id, child.id));
      assert.isNotNull(yield* edgeDeletedAt(shared.id, root.id));
      assert.isNull(yield* edgeDeletedAt(shared.id, outside.id));
      assert.deepStrictEqual(yield* parents(shared.id), [outside.id]);
      assert.deepStrictEqual(yield* parents(under.id), [shared.id]);
      assert.strictEqual((yield* show(under.id)).status, "open");
    }));
});

describe("reads skip deleted rows", () => {
  test("ancestor children, tree children, ready and ancestors leave out a deleted thing", () =>
    Effect.gen(function* () {
      const root = yield* approvedPlan("root", { body: "root body" });
      const me = yield* task("me", root.id);
      const keep = yield* task("keep", root.id);
      const drop = yield* task("drop", root.id);
      yield* run("delete", { id: drop.id });

      assert.deepStrictEqual(
        ((yield* run("show", { ids: [me.id] })).ancestors[0].children as Array<Json>).map(
          (c) => c.id,
        ),
        [me.id, keep.id],
      );
      const tree = yield* run("tree", { ids: [root.id], fields: ["id"] });
      assert.sameMembers(
        (tree.items[0].children as Array<Json>).map((c) => c.id),
        [me.id, keep.id],
      );
      const ready = yield* readyIds();
      assert.includeMembers(ready, [me.id, keep.id]);
      assert.notInclude(ready, drop.id);

      // A deleted ancestor in the middle of a chain is left out of the ancestors.
      const middle = yield* create("middle", { body: "middle body" });
      const leaf = yield* create("leaf");
      yield* parent(middle.id, root.id);
      yield* parent(leaf.id, middle.id);
      const sql = yield* SqlClient;
      yield* sql`UPDATE things SET deleted_at = ${T0} WHERE id = ${middle.id}`;
      const shownLeaf = yield* run("show", { ids: [leaf.id] });
      assert.notInclude(shownLeaf.items[0].ancestor_ids ?? [], middle.id);
      assert.notInclude(
        ((shownLeaf.ancestors ?? []) as Array<Json>).map((a) => a.id),
        middle.id,
      );
    }));

  test("a property removed with null stops matching a filter, and setting it again brings it back", () =>
    Effect.gen(function* () {
      const thing = yield* create("keep", { properties: { junk: "here" } });
      assert.deepStrictEqual(yield* listed({ properties: { junk: ["here"] } }), [thing.id]);
      yield* run("update", { id: thing.id, properties: { junk: null } });
      assert.deepStrictEqual(yield* listed({ properties: { junk: ["here"] } }), []);
      assert.notProperty((yield* show(thing.id)).properties ?? {}, "junk");
      yield* run("update", { id: thing.id, properties: { junk: "back" } });
      assert.deepStrictEqual(yield* listed({ properties: { junk: ["back"] } }), [thing.id]);
      assert.strictEqual((yield* show(thing.id)).properties.junk, "back");
    }));
});

describe("show and list", () => {
  test("parents and an ancestor's children are ordered by creation", () =>
    Effect.gen(function* () {
      const first = yield* create("first parent");
      const second = yield* create("second parent");
      const self = yield* create("self");
      const later = yield* create("created later");
      const earlier = yield* create("created earlier");
      yield* parent(self.id, second.id);
      yield* parent(self.id, first.id);
      yield* parent(later.id, first.id);
      yield* parent(earlier.id, first.id);
      const sql = yield* SqlClient;
      yield* sql`UPDATE things SET created_at = ${T0 - 1000} WHERE id = ${earlier.id}`;
      const result = yield* run("show", { ids: [self.id] });
      assert.deepStrictEqual(result.items[0].parent_ids, [first.id, second.id]);
      assert.deepStrictEqual(
        (result.ancestors[0].children as Array<Json>).map((c) => c.id),
        [earlier.id, self.id, later.id],
      );
    }));

  test("a frontier filter of ready lists what ready lists; an empty filter list is refused", () =>
    Effect.gen(function* () {
      const ready = yield* approvedPlan("ready");
      const blocker = yield* approvedPlan("blocker");
      const blocked = yield* approvedPlan("blocked");
      yield* run("link", { source: blocker.id, target: blocked.id, type: "blocks" });
      yield* create("a note");
      const byFrontier = yield* listed({ frontier: ["ready"] });
      assert.sameMembers(byFrontier, yield* readyIds());
      assert.sameMembers(byFrontier, [ready.id, blocker.id]);
      yield* refuse("list", { filter: { frontier: [] } });
      yield* refuse("list", { filter: { status: [] } });
    }));

  test("a thing whose child_of edge was removed reads as unparented", () =>
    Effect.gen(function* () {
      const top = yield* create("parent");
      const child = yield* create("child");
      yield* parent(child.id, top.id);
      assert.deepStrictEqual(yield* listed({ unparented: true }), [top.id]);
      yield* run("unlink", { source: child.id, target: top.id, type: "child_of" });
      assert.deepStrictEqual(yield* listed({ unparented: true }), [top.id, child.id]);
    }));

  test("tags collapse whitespace runs, refuse tabs and line breaks, and are stored unescaped", () =>
    Effect.gen(function* () {
      const thing = yield* create("tagged", {
        tags: ["web   platform", "  Foo  Bar  ", "r&d<review>"],
      });
      assert.deepStrictEqual(thing.tags, ["foo-bar", "r&d<review>", "web-platform"]);
      const sql = yield* SqlClient;
      const stored = Effect.map(
        sql<{ readonly tags: string }>`SELECT tags FROM things WHERE id = ${thing.id}`,
        (rows) => rows[0]!.tags,
      );
      assert.strictEqual(yield* stored, `["foo-bar","r&d<review>","web-platform"]`);
      yield* run("update", { id: thing.id, tags: ["a>b"] });
      assert.strictEqual(yield* stored, `["a>b"]`);
      for (const tag of ["\t", "line\nbreak"]) {
        yield* refuse("create", { title: "x", tags: [tag] });
      }
    }));
});

describe("add_comment and delete_comment", () => {
  test("adding or removing a comment records the write on its thing", () =>
    Effect.gen(function* () {
      const thing = yield* create("thing");
      yield* tick;
      const comment = yield* runAs(
        { actor: { agent: "pi", session: "commenter" } },
        "add_comment",
        {
          id: thing.id,
          body: "a finding",
        },
      );
      assert.deepInclude(yield* show(thing.id), {
        updated_at: new Date(T0 + 1000).toISOString(),
        updated_by: { agent: "pi", session: "commenter" },
      });
      yield* tick;
      yield* runAs({ actor: { agent: "pi", session: "remover" } }, "delete_comment", {
        id: comment.id,
      });
      assert.deepInclude(yield* show(thing.id), {
        updated_at: new Date(T0 + 2000).toISOString(),
        updated_by: { agent: "pi", session: "remover" },
      });
    }));

  test("a removed comment's row records who removed it and when", () =>
    Effect.gen(function* () {
      const thing = yield* create("thing");
      const comment = yield* run("add_comment", { id: thing.id, body: "stale guidance" });
      yield* tick;
      yield* runAs({ actor: { agent: "pi", session: "remover" } }, "delete_comment", {
        id: comment.id,
      });
      const sql = yield* SqlClient;
      const [row] = yield* sql<Json>`
        SELECT deleted_at, ${sql.literal(actorSelect("deleted_by"))}, updated_at,
               ${sql.literal(actorSelect("updated_by"))}
        FROM comments WHERE id = ${comment.id}
      `;
      assert.deepStrictEqual(parseActors(row), {
        deleted_at: T0 + 1000,
        deleted_by: { agent: "pi", session: "remover" },
        updated_at: T0 + 1000,
        updated_by: { agent: "pi", session: "remover" },
      });
    }));
});

/** A done close of `id` that sweeps its open notes to `destination`. */
const closing = (id: number, destination: number) => ({
  id,
  status: "done",
  message: "accepted",
  reparent_notes_to: destination,
});

describe("reparent_notes_to", () => {
  /** A target plan with an achieved member plan under it, the member being what closes. */
  const members = Effect.gen(function* () {
    const target = yield* plan("target", "approved");
    const member = yield* plan("member", "achieved");
    yield* parent(member.id, target.id);
    return { target, member };
  });

  test("a note under two steps of the closing thing moves once, reporting both removed parents", () =>
    Effect.gen(function* () {
      const { target, member } = yield* members;
      const stepA = yield* task("step a", member.id);
      const stepB = yield* task("step b", member.id);
      const note = yield* create("observation");
      yield* parent(note.id, stepA.id);
      yield* parent(note.id, stepB.id);
      // A task closes over its open notes, which the plan's close then sweeps.
      yield* close(stepA.id);
      yield* close(stepB.id);
      const result = yield* run("close", {
        id: member.id,
        status: "done",
        message: "accepted",
        reparent_notes_to: target.id,
      });
      assert.deepStrictEqual(result.effects, [
        {
          relation: "reparented_note",
          record: {
            id: note.id,
            title: "observation",
            status: "open",
            type: "note",
            removed_parents: [stepA.id, stepB.id],
            linked_to: target.id,
          },
        },
      ]);
      assert.deepStrictEqual(yield* parents(note.id), [target.id]);
      // Work is never swept, only notes.
      assert.deepStrictEqual(yield* parents(stepA.id), [member.id]);
    }));

  test("a nested note also parented to the closing thing only loses that edge", () =>
    Effect.gen(function* () {
      const { target, member } = yield* members;
      const outer = yield* create("outer");
      const inner = yield* create("inner");
      yield* parent(outer.id, member.id);
      yield* parent(inner.id, outer.id);
      yield* parent(inner.id, member.id);
      const moved = sweepEffects(yield* run("close", closing(member.id, target.id)));
      assert.deepInclude(moved.get(outer.id), {
        removed_parents: [member.id],
        linked_to: target.id,
      });
      assert.deepStrictEqual(moved.get(inner.id)!.removed_parents, [member.id]);
      assert.notProperty(moved.get(inner.id), "linked_to");
      assert.deepStrictEqual(yield* parents(outer.id), [target.id]);
      assert.deepStrictEqual(yield* parents(inner.id), [outer.id]);
    }));

  test("a foreign parent refuses the sweep even when the note's other parent is moving", () =>
    Effect.gen(function* () {
      const { target, member } = yield* members;
      const outer = yield* create("outer");
      yield* parent(outer.id, member.id);
      const elsewhere = yield* create("elsewhere", { type: "plan" });
      const shared = yield* create("shared");
      yield* parent(shared.id, outer.id);
      yield* parent(shared.id, elsewhere.id);
      const error = yield* refuse("close", closing(member.id, target.id), "foreign_note_parent");
      assert.deepStrictEqual("detail" in error ? error.detail : undefined, {
        note_id: shared.id,
        parent_id: elsewhere.id,
        destination_id: target.id,
      });
      assert.deepStrictEqual(yield* parents(outer.id), [member.id]);
      assert.deepStrictEqual(yield* sortedParents(shared.id), [outer.id, elsewhere.id].toSorted());
    }));

  test("open work under a nested note refuses the sweep; closed work rides along", () =>
    Effect.gen(function* () {
      const { target, member } = yield* members;
      const outer = yield* create("outer");
      const inner = yield* create("inner");
      const work = yield* create("work", { type: "plan" });
      yield* parent(outer.id, member.id);
      yield* parent(inner.id, outer.id);
      yield* parent(work.id, inner.id);
      const error = yield* refuse("close", closing(member.id, target.id));
      assert.include(error.message, `#${outer.id}`);
      assert.include(error.message, `#${work.id}`);
      assert.deepStrictEqual(yield* parents(outer.id), [member.id]);

      yield* close(work.id, "canceled");
      yield* run("close", closing(member.id, target.id));
      assert.deepStrictEqual(yield* parents(outer.id), [target.id]);
      assert.deepStrictEqual(yield* parents(work.id), [inner.id]);
    }));

  test("unlinks a parent that survives the close when it lies between the closing thing and the note", () =>
    Effect.gen(function* () {
      const { target, member } = yield* members;
      const outside = yield* create("outside", { type: "plan" });
      const shared = yield* plan("shared", "achieved");
      yield* parent(shared.id, member.id);
      yield* parent(shared.id, outside.id);
      yield* close(shared.id);
      const note = yield* create("note under shared");
      yield* parent(note.id, shared.id);
      yield* refuse(
        "close",
        { id: member.id, status: "done", message: "accepted" },
        "open_descendants",
      );

      const closed = yield* run("close", closing(member.id, target.id));
      assert.strictEqual(closed.status, "done");
      assert.deepInclude(sweepEffects(closed).get(note.id), {
        removed_parents: [shared.id],
        linked_to: target.id,
      });
      assert.deepStrictEqual(yield* parents(note.id), [target.id]);
      assert.deepStrictEqual(yield* sortedParents(shared.id), [member.id, outside.id].toSorted());
    }));

  test("runs with nothing to move, and beside a move in the same apply", () =>
    Effect.gen(function* () {
      const { target, member } = yield* members;
      yield* refuse("close", closing(member.id, 999), "not_found");
      const nothing = yield* run("close", closing(member.id, target.id));
      assert.strictEqual(nothing.status, "done");
      assert.notProperty(nothing, "effects");

      // A task's own note swept to one plan as it closes, then the task moves to another.
      const notesDestination = yield* plan("notes destination", "approved");
      const oldParent = yield* plan("old parent", "approved");
      yield* parent(oldParent.id, notesDestination.id);
      const newParent = yield* plan("new parent", "approved");
      const step = yield* task("step", oldParent.id);
      const note = yield* create("observation on the step");
      yield* parent(note.id, step.id);
      const [closed, moved] = (yield* run("apply", {
        ops: [
          { op: "close", ...closing(step.id, notesDestination.id) },
          { op: "move", id: step.id, parent: newParent.id },
        ],
      })).items as Array<Json>;
      assert.deepInclude(closed, {
        status: "done",
        type: "task",
        effects: [
          {
            relation: "reparented_note",
            record: {
              id: note.id,
              title: "observation on the step",
              status: "open",
              type: "note",
              removed_parents: [step.id],
              linked_to: notesDestination.id,
            },
          },
        ],
      });
      assert.deepStrictEqual(moved!.effects, [
        {
          relation: "removed_parent",
          record: { id: oldParent.id, title: "old parent", status: "open", type: "plan" },
        },
      ]);
      assert.deepStrictEqual(yield* parents(note.id), [notesDestination.id]);
      assert.deepStrictEqual(yield* parents(step.id), [newParent.id]);
    }));
});

describe("move", () => {
  test("a destination already among several parents stays; only the others are removed", () =>
    Effect.gen(function* () {
      const other = yield* create("other parent");
      const destination = yield* create("destination");
      const note = yield* create("note");
      yield* parent(note.id, other.id);
      yield* parent(note.id, destination.id);
      const moved = yield* run("move", { id: note.id, parent: destination.id });
      assert.deepStrictEqual(
        (moved.effects as Array<Json>).map((e) => [e.relation, e.record.id]),
        [["removed_parent", other.id]],
      );
      assert.deepStrictEqual(yield* parents(note.id), [destination.id]);
    }));
});

describe("cancel cascade", () => {
  test("leaves an open note under a canceled task, which still holds the plan above from done", () =>
    Effect.gen(function* () {
      const root = yield* plan("root", "achieved");
      const step = yield* task("step", root.id);
      const sub = yield* task("sub", step.id);
      const note = yield* create("observation");
      yield* parent(note.id, step.id);
      const canceled = yield* run("close", {
        id: step.id,
        status: "canceled",
        message: "not needed",
      });
      assert.deepStrictEqual(
        (canceled.effects as Array<Json>).map((e) => [e.relation, e.record.id]),
        [["cascaded_descendant", sub.id]],
      );
      assert.strictEqual((yield* show(note.id)).status, "open");
      const error = yield* refuse(
        "close",
        { id: root.id, status: "done", message: "landing it" },
        "open_descendants",
      );
      assert.deepStrictEqual("detail" in error ? error.detail : undefined, {
        open_descendants: [{ id: note.id, title: "observation", status: "open" }],
      });
    }));

  test("does not reach through a shared child to what is under it", () =>
    Effect.gen(function* () {
      const root = yield* approvedPlan("root");
      const outside = yield* approvedPlan("outside");
      const shared = yield* task("shared", root.id);
      yield* parent(shared.id, outside.id);
      const under = yield* task("under shared", shared.id);
      const canceled = yield* run("close", {
        id: root.id,
        status: "canceled",
        message: "drop it",
      });
      assert.deepStrictEqual(
        (canceled.effects as Array<Json>).map((e) => [e.relation, e.record.id]),
        [["preserved_boundary", shared.id]],
      );
      assert.strictEqual((yield* show(shared.id)).status, "open");
      assert.strictEqual((yield* show(under.id)).status, "open");
    }));
});
