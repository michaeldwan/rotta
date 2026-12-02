import { assert, describe, it } from "@effect/vitest";
import {
  doneText,
  moveUndo,
  refusedText,
  undoneText,
  undoOf,
  WriteRefused,
  WriteRequest,
  type WriteDone,
} from "./Write.ts";

const note = (id: number) => ({
  id,
  title: `Note ${id}`,
  type: "note" as const,
  status: "open" as const,
});
const done = (fields: Partial<WriteDone> = {}): WriteDone => ({
  things: [],
  movedNotes: [],
  cascaded: [],
  skipped: 0,
  ...fields,
});
const open = (id: number) => ({ id, from: "open" as const });

const cancel = WriteRequest.cases.Close.make({
  things: [open(1), open(2), open(3)],
  status: "canceled",
  message: "m",
});
const closePlan = WriteRequest.cases.Close.make({
  things: [open(9)],
  status: "done",
  message: "m",
});

describe("Write", () => {
  it("says what a write did, naming one thing by id and several by count", () => {
    const canceled = { ...note(1), status: "canceled" as const };
    assert.strictEqual(
      doneText(
        cancel,
        done({ things: [canceled, { ...canceled, id: 2 }, { ...canceled, id: 3 }] }),
      ),
      "Canceled 3 notes",
    );
    assert.strictEqual(
      doneText(closePlan, done({ movedNotes: [4, 5] })),
      "Closed T9. 2 open notes moved to the inbox",
    );
    assert.strictEqual(
      doneText(WriteRequest.cases.Move.make({ things: [open(1)], parent: 7 }), done()),
      "Moved T1 under T7",
    );
    assert.strictEqual(
      doneText(
        WriteRequest.cases.Create.make({
          title: "t",
          type: "note",
          body: "",
          parent: null,
          subtype: "",
        }),
        done({ things: [note(40)] }),
      ),
      "Saved T40 in the inbox",
    );
  });

  it("says what changed underneath for a conflict, and the server's reason otherwise", () => {
    const conflict = new WriteRefused({
      message: "status conflict",
      code: "conflict",
      status: 409,
      conflict: { expected: "open", current: "done", thing_id: 2 },
    });
    assert.strictEqual(
      refusedText(cancel, conflict),
      "T2 changed underneath this page: it is done now, not open. Nothing was written.",
    );
    const refusal = new WriteRefused({
      message: "a task needs a parent",
      code: "task_parent_required",
    });
    assert.strictEqual(
      refusedText(WriteRequest.cases.MakeTask.make({ things: [open(1)], parent: null }), refusal),
      "Couldn't make T1 a task: a task needs a parent",
    );
  });

  it("undoes a cancel or close by reopening, and says a plan's notes stay in the inbox", () => {
    const undo = undoOf(cancel, done());
    assert.deepStrictEqual(
      undo?.write,
      WriteRequest.cases.Reopen.make({
        things: [1, 2, 3].map((id) => ({ id, from: "canceled" as const })),
      }),
    );
    const planUndo = undoOf(closePlan, done({ movedNotes: [4, 5] }))!;
    assert.strictEqual(
      undoneText(planUndo, done({ things: [{ ...note(9), type: "plan" }] })),
      "Undone. Reopened T9. Its 2 open notes stay in the inbox.",
    );
    // A reopen leaves what the close also closed under it closed, so there's no Undo.
    assert.strictEqual(undoOf(closePlan, done({ cascaded: [10] })), null);
    assert.strictEqual(undoOf(WriteRequest.cases.Comment.make({ id: 1, body: "b" }), done()), null);
  });

  it("undoes a move back to the one parent the notes shared, or offers none", () => {
    assert.deepStrictEqual(
      moveUndo([{ id: 1 }, { id: 2 }], [1, 2])?.write,
      WriteRequest.cases.Move.make({ things: [open(1), open(2)], parent: null }),
    );
    assert.deepStrictEqual(
      moveUndo([{ id: 1, parent_ids: [5] }], [1])?.write,
      WriteRequest.cases.Move.make({ things: [open(1)], parent: 5 }),
    );
    assert.strictEqual(moveUndo([{ id: 1, parent_ids: [5] }, { id: 2 }], [1, 2]), null);
    assert.strictEqual(moveUndo([{ id: 1, parent_ids: [5, 6] }], [1]), null);
  });
});
