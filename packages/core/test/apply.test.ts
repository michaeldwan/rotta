import { assert, describe } from "@effect/vitest";
import { Effect } from "effect";
import {
  create,
  importedIds,
  ids,
  type Json,
  parents,
  refuse,
  refuseApply,
  run,
  show,
  test,
} from "./helpers.ts";

/** Every thing, open or closed, by id. */
const everything = Effect.map(
  run("list", { filter: { status: ["open", "done", "canceled"] }, fields: "id" }),
  ids,
);

describe("apply", () => {
  test("runs every op kind in order, with $refs standing for earlier new ops' ids", () =>
    Effect.gen(function* () {
      const { items } = yield* run("apply", {
        fields: "id,title,body,source_id,target_id,type",
        ops: [
          { op: "new", ref: "$a", title: "a", body: "first" },
          { op: "new", ref: "$b", title: "b" },
          { op: "update", id: "$a", title: "a edited" },
          { op: "link", source: "$a", target: "$b", type: "relates_to" },
          { op: "unlink", source: "$a", target: "$b", type: "relates_to" },
          { op: "delete", id: "$b" },
        ],
      });
      assert.deepStrictEqual(items, [
        { id: 1, title: "a", type: "note", body: "first" },
        { id: 2, title: "b", type: "note", body: "" },
        { id: 1, title: "a edited", type: "note", body: "first" },
        { source_id: 1, target_id: 2, type: "relates_to" },
        { source_id: 1, target_id: 2, type: "relates_to" },
        { id: 2, title: "b", type: "note", body: "" },
      ]);
      assert.deepStrictEqual(yield* everything, [1]);
    }));

  test("a new task and its parent link land together; the invariants judge the end state", () =>
    Effect.gen(function* () {
      const { items } = yield* run("apply", {
        fields: "id,type,effects",
        ops: [
          { op: "new", ref: "$plan", title: "plan", type: "plan" },
          { op: "new", ref: "$step", title: "step", type: "task" },
          { op: "link", source: "$step", target: "$plan", type: "child_of" },
          { op: "update", id: "$plan", status: "canceled", message: "dropped" },
        ],
      });
      assert.deepStrictEqual(items[3], {
        id: 1,
        type: "plan",
        effects: [
          {
            relation: "cascaded_descendant",
            record: { id: 2, title: "step", status: "canceled", type: "task" },
          },
        ],
      });
      const refusal = yield* Effect.flip(
        run("apply", {
          ops: [
            { op: "new", title: "orphan plan", type: "plan" },
            { op: "new", title: "orphan task", type: "task" },
          ],
        }),
      );
      assert.strictEqual("code" in refusal ? refusal.code : "", "task_parent_required");
      assert.deepStrictEqual(yield* everything, [1, 2]);
    }));

  test("a refused op rolls back every op before it and names its position", () =>
    Effect.gen(function* () {
      const a = yield* create("a");
      const b = yield* create("b");
      yield* run("link", { source: a.id, target: b.id, type: "relates_to" });
      const before = yield* show(a.id);
      const line = yield* refuseApply(
        [
          { op: "new", ref: "$n", title: "must not survive" },
          { op: "update", id: a.id, title: "must not survive" },
          { op: "unlink", source: a.id, target: b.id, type: "relates_to" },
          { op: "link", source: "$n", target: a.id, type: "child_of" },
          { op: "delete", id: 99 },
        ],
        "not_found",
      );
      assert.match(line.error, /^op 5 \("delete"\): thing not found: 99$/);
      assert.deepStrictEqual(line.detail, { kind: "thing", id: "99" });
      assert.deepStrictEqual(yield* show(a.id), before);
      assert.deepStrictEqual(yield* everything, [a.id, b.id]);
    }));

  test("refuses forward, undeclared and duplicate refs", () =>
    Effect.gen(function* () {
      for (const ops of [
        [
          { op: "update", id: "$later", title: "x" },
          { op: "new", ref: "$later", title: "later" },
        ],
        [
          { op: "new", title: "x" },
          { op: "delete", id: "$missing" },
        ],
        [
          { op: "new", ref: "$same", title: "one" },
          { op: "new", ref: "$same", title: "two" },
        ],
        [
          { op: "new", ref: "$p", title: "p", type: "plan" },
          { op: "update", id: "$p", reparent_notes_to: "$q" },
        ],
      ]) {
        const line = yield* refuseApply(ops, "validation");
        assert.strictEqual(line.detail.field, "ref");
      }
      for (const args of [
        { ops: [] },
        { ops: [{ op: "new", ref: "no-dollar", title: "x" }] },
        { ops: [{ op: "merge", title: "x" }] },
        { ops: [{ op: "new", title: "x" }], fields: "bogus" },
      ]) {
        yield* refuse("apply", args);
      }
      assert.deepStrictEqual(yield* everything, []);
    }));

  test("results match the singular tools, projection included", () =>
    Effect.gen(function* () {
      for (const fields of [undefined, "slim", "all"]) {
        const extra = fields === undefined ? {} : { fields };
        const peer = yield* create("peer");
        const single = yield* run("new", { title: "same", properties: { k: 1 }, ...extra });
        const batch = (yield* run("apply", {
          ...extra,
          ops: [
            { op: "new", ref: "$n", title: "same", properties: { k: 1 } },
            { op: "update", id: "$n", body: "edited" },
            { op: "link", source: "$n", target: peer.id, type: "relates_to" },
            { op: "delete", id: "$n" },
          ],
        })).items as Array<Json>;
        const strip = (thing: Json) => {
          const { id: _id, created_at: _c, updated_at: _u, ...rest } = thing;
          return rest;
        };
        assert.deepStrictEqual(strip(batch[0]!), strip(single));
        const updated = yield* run("update", { id: single.id, body: "edited", ...extra });
        assert.deepStrictEqual(strip(batch[1]!), strip(updated));
        const edge = yield* run("link", {
          source: single.id,
          target: peer.id,
          type: "relates_to",
          ...extra,
        });
        assert.deepStrictEqual(Object.keys(batch[2]!), Object.keys(edge));
        const deleted = yield* run("delete", { id: single.id, ...extra });
        assert.deepStrictEqual(strip(batch[3]!), strip(deleted));
      }
    }));

  test("resolves reparent_to and reparent_notes_to refs", () =>
    Effect.gen(function* () {
      const member = yield* create("member", {
        goals: [{ outcome: "o", verification: "v" }],
      });
      yield* run("update", { id: member.id, goals: [{ id: 1, stamp: { verdict: "achieved" } }] });
      const note = yield* create("note");
      yield* run("link", { source: note.id, target: member.id, type: "child_of" });
      const { items } = yield* run("apply", {
        fields: "id,status",
        ops: [
          { op: "new", ref: "$home", title: "home", type: "plan" },
          { op: "update", id: member.id, reparent_to: "$home" },
          {
            op: "update",
            id: member.id,
            status: "done",
            message: "accepted",
            reparent_notes_to: "$home",
          },
        ],
      });
      const home = (items as Array<Json>)[0]!.id as number;
      assert.deepStrictEqual(yield* parents(member.id), [home]);
      assert.deepStrictEqual(yield* parents(note.id), [home]);
      assert.strictEqual((yield* show(member.id)).status, "done");
    }));

  test("takes an old id's prefix wherever it takes a thing id", () =>
    Effect.gen(function* () {
      const member = yield* create("member", {
        goals: [{ outcome: "o", verification: "v" }],
      });
      yield* run("update", { id: member.id, goals: [{ id: 1, stamp: { verdict: "achieved" } }] });
      const note = yield* create("note");
      const home = yield* create("home", { type: "plan" });
      const other = yield* create("other");
      yield* importedIds(
        ["aaaa000000000000", member.id],
        ["bbbb000000000000", note.id],
        ["cccc000000000000", home.id],
        ["dddd000000000000", other.id],
      );
      yield* run("apply", {
        ops: [
          { op: "link", source: "bbbb", target: "AAAA", type: "child_of" },
          { op: "link", source: "dddd0000", target: "bbbb", type: "relates_to" },
          { op: "unlink", source: "dddd0000", target: "bbbb", type: "relates_to" },
          { op: "update", id: "aaaa", reparent_to: "cccc" },
          {
            op: "update",
            id: "aaaa",
            status: "done",
            message: "accepted",
            reparent_notes_to: "cccc",
          },
          { op: "delete", id: "dddd" },
        ],
      });
      assert.deepStrictEqual(yield* parents(member.id), [home.id]);
      assert.deepStrictEqual(yield* parents(note.id), [home.id]);
      assert.strictEqual((yield* show(member.id)).status, "done");

      yield* run("update", { id: note.id, properties: { thing_oid: "cccc111111111111" } });
      const refused = yield* refuseApply(
        [{ op: "link", source: "aaaa", target: "cccc", type: "relates_to" }],
        "ambiguous_prefix",
      );
      assert.deepStrictEqual(refused.detail, {
        prefix: "cccc",
        matches: [
          { id: home.id, alias: "cccc000000000000", title: "home" },
          { id: note.id, alias: "cccc111111111111", title: "note" },
        ],
        count: 2,
      });
    }));
});
