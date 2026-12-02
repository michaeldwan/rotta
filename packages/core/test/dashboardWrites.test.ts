import { assert, describe } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { Caller } from "../src/Caller.ts";
import {
  addComment,
  ApiError,
  approveGoals,
  BatchWriteResponse,
  closeThings,
  Comment,
  createFromDashboard,
  makeTasks,
  moveThings,
  releaseClaim,
  ReleaseResponse,
  reopenThing,
  writeStatus,
  type WriteError,
} from "../src/dashboard/index.ts";
import { toRefusal } from "../src/errors.ts";
import {
  close,
  create,
  insertClaim,
  parent,
  parents,
  plan,
  run,
  show,
  stamp,
  task,
  test,
  type Json,
} from "./helpers.ts";

// The dashboard's writes: each lands as its MCP tool lands, as agent web and
// the person, all or nothing, refusing a write whose `from` is stale.

const web = { actor: { agent: "web", user: "md" } };
const asWeb = <A, R>(write: Effect.Effect<A, WriteError, R>) =>
  Effect.provideService(write, Caller, web);

/** The body the dashboard answers a refusal with. */
const body = (error: WriteError) => ({
  error: error.message,
  code: error.code,
  ...(Object.keys(error.detail).length === 0 ? {} : { detail: error.detail }),
});

const status = (id: number) => Effect.map(show(id), (thing) => thing.status as string);

describe("dashboard writes", () => {
  test("move and make-task land as move and update do, recorded as web", () =>
    Effect.gen(function* () {
      const work = yield* plan("work", "approved");
      const a = yield* create("a");
      const b = yield* create("b");
      const moved = yield* asWeb(
        moveThings({
          things: [
            { id: a.id, from: "open" },
            { id: b.id, from: "open" },
          ],
          parent: work.id,
        }),
      );
      yield* Schema.encodeEffect(BatchWriteResponse)(moved);
      assert.deepStrictEqual(yield* parents(a.id), [work.id]);
      assert.deepStrictEqual(yield* parents(b.id), [work.id]);
      assert.deepStrictEqual((yield* show(a.id)).updated_by, web.actor);

      yield* asWeb(makeTasks({ things: [{ id: a.id, from: "open" }] }));
      const made = yield* show(a.id);
      assert.strictEqual(made.type, "task");
      assert.deepStrictEqual(made.updated_by, web.actor);

      // An inbox note needs a parent to become a task; one given lands with it.
      const c = yield* create("c");
      const refused = yield* Effect.flip(
        asWeb(makeTasks({ things: [{ id: c.id, from: "open" }] })),
      );
      assert.strictEqual(refused.code, "task_parent_required");
      assert.strictEqual((yield* show(c.id)).type, "note");
      yield* asWeb(makeTasks({ things: [{ id: c.id, from: "open" }], parent: work.id }));
      assert.strictEqual((yield* show(c.id)).type, "task");
      assert.deepStrictEqual(yield* parents(c.id), [work.id]);

      yield* asWeb(moveThings({ things: [{ id: b.id, from: "open" }], parent: null }));
      assert.deepStrictEqual(yield* parents(b.id), []);
    }));

  test("a batch is all or nothing: a missing id or a stale from changes nothing", () =>
    Effect.gen(function* () {
      const notes = [yield* create("one"), yield* create("two"), yield* create("three")];
      const seen = notes.map((note) => ({ id: note.id as number, from: "open" as const }));

      const missing = yield* Effect.flip(
        asWeb(
          closeThings({
            things: [...seen, { id: 999, from: "open" }],
            status: "canceled",
            message: "triaged",
          }),
        ),
      );
      assert.strictEqual(missing.code, "not_found");
      for (const note of notes) assert.strictEqual(yield* status(note.id), "open");

      // Core lets a cancel re-cancel a closed thing; the batch's from notices it.
      yield* close(notes[1]!.id, "canceled");
      const stale = yield* Effect.flip(
        asWeb(closeThings({ things: seen, status: "canceled", message: "triaged" })),
      );
      assert.strictEqual(stale.code, "conflict");
      assert.deepStrictEqual(stale.detail, {
        expected: "open",
        current: "canceled",
        thing_id: notes[1]!.id,
      });
      assert.strictEqual(yield* status(notes[0]!.id), "open");

      const named = yield* Effect.flip(
        asWeb(moveThings({ things: [seen[0]!, seen[0]!], parent: null })),
      );
      assert.strictEqual(named.code, "validation");

      const done = yield* asWeb(
        closeThings({ things: [seen[0]!, seen[2]!], status: "canceled", message: "triaged" }),
      );
      assert.deepStrictEqual(
        done.items.map((item) => item.status),
        ["canceled", "canceled"],
      );
      const closed = yield* show(notes[0]!.id);
      assert.deepStrictEqual(closed.updated_by, web.actor);
      const comment = (closed.comments as Array<Json>).at(-1)!;
      assert.strictEqual(comment.body, "triaged");
      assert.deepStrictEqual(comment.created_by, web.actor);
    }));

  test("closing a plan takes its open notes out of it, at any depth", () =>
    Effect.gen(function* () {
      const work = yield* plan("work", "approved");
      const step = yield* task("step", work.id);
      const top = yield* create("top", { parent: work.id });
      const deep = yield* create("deep", { parent: step.id });
      const other = yield* plan("other", "approved");
      const shared = yield* create("shared", { parent: work.id });
      yield* parent(shared.id, other.id);
      const old = yield* create("old", { parent: work.id });
      yield* close(old.id, "canceled");
      yield* close(step.id);
      yield* stamp(work.id, "achieved");

      // A refused close leaves the notes where they were.
      const unfinished = yield* plan("unfinished", "approved");
      const kept = yield* create("kept", { parent: unfinished.id });
      const refused = yield* Effect.flip(
        asWeb(
          closeThings({
            things: [{ id: unfinished.id, from: "open" }],
            status: "done",
            message: "done",
          }),
        ),
      );
      assert.strictEqual(refused.code, "unachieved_goals");
      assert.deepStrictEqual(yield* parents(kept.id), [unfinished.id]);

      // With no notes in the way, the refusal is the one MCP close gives.
      const bare = yield* plan("bare", "approved");
      const fromWeb = yield* Effect.flip(
        asWeb(
          closeThings({ things: [{ id: bare.id, from: "open" }], status: "done", message: "done" }),
        ),
      );
      const fromTool = toRefusal(
        yield* Effect.flip(run("close", { id: bare.id, status: "done", message: "done" })),
      );
      assert.strictEqual(fromWeb.code, fromTool.code);
      assert.strictEqual(fromWeb.message, fromTool.message);

      const closed = yield* asWeb(
        closeThings({
          things: [{ id: work.id, from: "open" }],
          status: "done",
          message: "shipped",
        }),
      );
      assert.strictEqual(closed.items[0]!.status, "done");
      assert.deepStrictEqual(
        closed.items[0]!.effects?.filter((effect) => effect.relation === "reparented_note")
          .map((effect) => effect.record.id)
          .toSorted(),
        [top.id, deep.id, shared.id].toSorted(),
      );
      assert.deepStrictEqual(yield* parents(top.id), []);
      assert.deepStrictEqual(yield* parents(deep.id), []);
      assert.deepStrictEqual(yield* parents(shared.id), [other.id]);
      assert.deepStrictEqual(yield* parents(old.id), [work.id]);
      assert.strictEqual(yield* status(top.id), "open");
      // Each moved note records the close's write, as a move does.
      for (const id of [top.id, deep.id, shared.id]) {
        assert.deepStrictEqual((yield* show(id)).updated_by, web.actor);
      }
    }));

  test("a plan's close won't carry open work under a note out of it", () =>
    Effect.gen(function* () {
      const work = yield* plan("work", "approved");
      const note = yield* create("note", { parent: work.id });
      const elsewhere = yield* plan("elsewhere", "approved");
      const held = yield* task("held", elsewhere.id);
      yield* parent(held.id, note.id);
      const refused = yield* Effect.flip(
        asWeb(
          closeThings({
            things: [{ id: work.id, from: "open" }],
            status: "canceled",
            message: "dropped",
          }),
        ),
      );
      assert.strictEqual(refused.code, "validation");
      assert.deepStrictEqual(yield* parents(note.id), [work.id]);
      assert.strictEqual(yield* status(work.id), "open");
    }));

  test("the status write takes a closing plan's notes out of it too", () =>
    Effect.gen(function* () {
      const work = yield* plan("work");
      const note = yield* create("note", { parent: work.id });
      yield* asWeb(
        writeStatus(String(work.id), { from: "open", status: "canceled", message: "no" }),
      );
      assert.strictEqual(yield* status(work.id), "canceled");
      assert.deepStrictEqual(yield* parents(note.id), []);
      assert.deepStrictEqual((yield* show(work.id)).updated_by, web.actor);
    }));

  test("reopen, approve, comment and create land as their tools do", () =>
    Effect.gen(function* () {
      const note = yield* create("note");
      yield* close(note.id, "canceled");
      const stale = yield* Effect.flip(asWeb(reopenThing(String(note.id), { from: "open" })));
      assert.strictEqual(stale.code, "conflict");
      yield* asWeb(reopenThing(String(note.id), { from: "canceled", message: "back" }));
      assert.strictEqual(yield* status(note.id), "open");

      const declared = yield* plan("declared");
      const approved = yield* asWeb(approveGoals(String(declared.id), { from: "open" }));
      assert.strictEqual(approved.goals![0]!.state, "approved");
      const again = yield* asWeb(approveGoals(String(declared.id), { from: "open" }));
      assert.deepStrictEqual(again.skipped, [{ id: 1, reason: "approved" }]);
      assert.deepStrictEqual(
        ((yield* show(declared.id)).goals as Array<Json>)[0]!.stamp_actor,
        web.actor,
      );

      const commented = yield* asWeb(addComment(String(note.id), { body: "a thought" }));
      assert.strictEqual(commented.body, "a thought");
      assert.deepStrictEqual(commented.created_by, web.actor);
      yield* Schema.encodeEffect(Comment)(commented, { onExcessProperty: "error" });
      assert.deepStrictEqual((yield* show(note.id)).updated_by, web.actor);
      const blank = yield* Effect.flip(asWeb(addComment(String(note.id), { body: " " })));
      assert.strictEqual(blank.code, "validation");

      const work = yield* plan("work", "approved");
      const created = yield* asWeb(
        createFromDashboard({ title: "new", type: "task", parent: work.id, subtype: "bug" }),
      );
      const shown = yield* show(created.id);
      assert.strictEqual(shown.type, "task");
      assert.strictEqual(shown.subtype, "bug");
      assert.deepStrictEqual(yield* parents(created.id), [work.id]);
      assert.deepStrictEqual(shown.created_by, web.actor);
      const orphan = yield* Effect.flip(asWeb(createFromDashboard({ title: "t", type: "task" })));
      assert.strictEqual(orphan.code, "task_parent_required");
    }));

  test("release drops a live claim and records who released it", () =>
    Effect.gen(function* () {
      const work = yield* plan("work", "approved");
      const claimed = yield* run("claim", { ids: [work.id] });
      assert.isString(claimed.items[0].token);
      const released = yield* asWeb(releaseClaim(String(work.id)));
      yield* Schema.encodeEffect(ReleaseResponse)(released);
      assert.isDefined(released.released);
      const shown = yield* show(work.id);
      assert.isUndefined(shown.claim);
      assert.deepStrictEqual(shown.updated_by, web.actor);
      const comment = (shown.comments as Array<Json>).at(-1)!;
      assert.deepStrictEqual(comment.created_by, web.actor);
      assert.match(
        comment.body as string,
        /^Released the claim held by user md, agent claude-code/u,
      );

      // Nothing to release: nothing written.
      const before = (yield* show(work.id)).comments.length;
      const none = yield* asWeb(releaseClaim(String(work.id)));
      assert.isUndefined(none.released);
      assert.strictEqual((yield* show(work.id)).comments.length, before);

      // A claim with no recorded holder is released all the same.
      const other = yield* create("other");
      yield* insertClaim(other.id);
      assert.isDefined((yield* asWeb(releaseClaim(String(other.id)))).released);
      const note = ((yield* show(other.id)).comments as Array<Json>).at(-1)!;
      assert.match(note.body as string, /^Released the claim, taken /u);
    }));

  test("each refusal's body is an ApiError", () =>
    Effect.gen(function* () {
      const isApiError = Schema.is(ApiError);
      const work = yield* plan("work", "approved");
      const note = yield* create("note", { parent: work.id });
      const refusals: Array<WriteError> = [
        yield* Effect.flip(
          asWeb(closeThings({ things: [{ id: 999, from: "open" }], status: "done", message: "x" })),
        ),
        yield* Effect.flip(
          asWeb(
            closeThings({ things: [{ id: note.id, from: "done" }], status: "done", message: "x" }),
          ),
        ),
        yield* Effect.flip(
          asWeb(
            closeThings({ things: [{ id: work.id, from: "open" }], status: "done", message: "x" }),
          ),
        ),
        yield* Effect.flip(asWeb(writeStatus(String(note.id), { from: "open", status: "done" }))),
        yield* Effect.flip(
          asWeb(moveThings({ things: [{ id: work.id, from: "open" }], parent: note.id })),
        ),
        yield* Effect.flip(asWeb(createFromDashboard({ title: "t", type: "task" }))),
      ];
      assert.deepStrictEqual(
        refusals.map((error) => error.code),
        [
          "not_found",
          "conflict",
          "unachieved_goals",
          "validation",
          "cycle",
          "task_parent_required",
        ],
      );
      for (const error of refusals)
        assert.isTrue(isApiError(body(error)), JSON.stringify(body(error)));
    }));
});
