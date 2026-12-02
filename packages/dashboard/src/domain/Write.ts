import { Schema } from "effect";
import type { ListThing } from "./Thing.ts";

// What the dashboard asks the write API to do, what came back, and how a
// toast says it. The Command that sends a write is `SendWrite`
// (#queries/SendWrite); the areas issue it and report the outcome to the
// shell, which shows it in the one toast and runs its Undo.

const Status = Schema.Literals(["open", "done", "canceled"]);
const ThingType = Schema.Literals(["note", "task", "plan"]);

/** A thing a write names, with the status the page saw: the server refuses the write if it changed. */
export const Seen = Schema.Struct({ id: Schema.Number, from: Status });
export type Seen = typeof Seen.Type;

/**
 * A write, one case per route of the write API (packages/server/src/dashboard.ts):
 *
 * - `Move`: make `parent` each thing's only parent, or none (the inbox).
 * - `MakeTask`: make each a task, under `parent` when one is given.
 * - `Close`: close each done or canceled, with the message as its comment.
 * - `Reopen`: reopen each, one request per thing.
 * - `Approve`: approve a plan's goals, or only those named.
 * - `Comment`, `Release`: comment on a thing, drop its claim.
 * - `Create`: a new note, task or plan.
 */
export const WriteRequest = Schema.TaggedUnion({
  Move: { things: Schema.Array(Seen), parent: Schema.NullOr(Schema.Number) },
  MakeTask: { things: Schema.Array(Seen), parent: Schema.NullOr(Schema.Number) },
  Close: {
    things: Schema.Array(Seen),
    status: Schema.Literals(["done", "canceled"]),
    message: Schema.String,
  },
  Reopen: { things: Schema.Array(Seen) },
  Approve: { id: Schema.Number, from: Status, goals: Schema.NullOr(Schema.Array(Schema.Number)) },
  Comment: { id: Schema.Number, body: Schema.String },
  Release: { id: Schema.Number },
  Create: {
    title: Schema.String,
    type: ThingType,
    body: Schema.String,
    parent: Schema.NullOr(Schema.Number),
    subtype: Schema.String,
  },
});
export type WriteRequest = typeof WriteRequest.Type;

/** A thing as a write left it. */
export const WrittenThing = Schema.Struct({
  id: Schema.Number,
  title: Schema.String,
  type: ThingType,
  status: Status,
});
export type WrittenThing = typeof WrittenThing.Type;

/**
 * What a write did: the things it names as it left them, in the order sent
 * (the new thing for `Create`), the open notes a plan's close took out of
 * it to the inbox, the things a close also closed under it, and for
 * `Approve` how many goals it left alone.
 */
export const WriteDone = Schema.Struct({
  things: Schema.Array(WrittenThing),
  movedNotes: Schema.Array(Schema.Number),
  cascaded: Schema.Array(Schema.Number),
  skipped: Schema.Number,
});
export type WriteDone = typeof WriteDone.Type;

/** A 409 `conflict`'s detail: the status sent, the one the thing has now, and which thing. */
export const Conflict = Schema.Struct({
  expected: Status,
  current: Status,
  thing_id: Schema.optionalKey(Schema.Number),
});

/**
 * A write the server refused, or that failed on the way: the server's
 * reason (`message`) and code, the HTTP status, and for a stale `from` what
 * changed. A refusal writes nothing: a batch is all or nothing.
 */
export class WriteRefused extends Schema.TaggedError<WriteRefused>()("WriteRefused", {
  message: Schema.String,
  code: Schema.String,
  status: Schema.optionalKey(Schema.Number),
  conflict: Schema.optionalKey(Conflict),
}) {}

/**
 * A second write that reverses a first, and what to add when saying it
 * landed: a close's Undo reopens the thing, but the notes the close moved
 * to the inbox stay there.
 */
export const Undo = Schema.Struct({ write: WriteRequest, after: Schema.String });
export type Undo = typeof Undo.Type;

/** What a toast says, and its Undo, if it has one. `ids` are the things a write took away from where they were, for the list to move its selection past. */
export const Toast = Schema.Struct({
  text: Schema.String,
  tone: Schema.Literals(["done", "refused", "info"]),
  undo: Schema.NullOr(Undo),
  ids: Schema.Array(Schema.Number),
});
export type Toast = typeof Toast.Type;

/** The message a cancel from the dashboard leaves as its comment. */
export const cancelMessage = "Canceled in triage from the dashboard.";
/** The message closing a reviewed plan leaves as its comment. */
export const closePlanMessage = "Closed after review in the dashboard.";

const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);

/** The things a write names, as a toast says them: `T12`, or `3 notes`. */
const whatOf = (ids: ReadonlyArray<number>, noun = "notes"): string =>
  ids.length === 1 ? `T${ids[0]}` : `${ids.length} ${noun}`;

/** What to call several written things: notes, tasks or plans when they share a type. */
const nounOf = (things: ReadonlyArray<WrittenThing>): string => {
  const type = things[0]?.type;
  return type !== undefined && things.every((thing) => thing.type === type) ? `${type}s` : "things";
};

const idsOf = (things: ReadonlyArray<{ readonly id: number }>) => things.map((thing) => thing.id);

/** The things a write names, by id. */
export const writeIds = (request: WriteRequest): ReadonlyArray<number> => {
  switch (request._tag) {
    case "Move":
    case "MakeTask":
    case "Close":
    case "Reopen":
      return idsOf(request.things);
    case "Approve":
    case "Comment":
    case "Release":
      return [request.id];
    case "Create":
      return [];
  }
};

/** What a landed write did, as its toast says it. */
export const doneText = (request: WriteRequest, done: WriteDone): string => {
  const ids = writeIds(request);
  switch (request._tag) {
    case "Move":
      return request.parent === null
        ? `Moved ${whatOf(ids)} to the inbox`
        : `Moved ${whatOf(ids)} under T${request.parent}`;
    case "MakeTask": {
      const what = whatOf(ids);
      const under = request.parent === null ? "" : ` under T${request.parent}`;
      return ids.length === 1 ? `${what} is a task now${under}` : `${what} are tasks now${under}`;
    }
    case "Close": {
      const verb = request.status === "done" ? "Closed" : "Canceled";
      const what = whatOf(ids, nounOf(done.things));
      const moved =
        done.movedNotes.length > 0
          ? `. ${done.movedNotes.length} open ${plural(done.movedNotes.length, "note", "notes")} moved to the inbox`
          : "";
      const cascaded =
        done.cascaded.length > 0
          ? `. ${done.cascaded.length} ${plural(done.cascaded.length, "thing", "things")} under it closed too`
          : "";
      return `${verb} ${what}${moved}${cascaded}`;
    }
    case "Reopen":
      return `Reopened ${whatOf(ids, nounOf(done.things))}`;
    case "Approve": {
      if (request.goals !== null)
        return `Approved goal ${request.goals.join(", ")} of T${request.id}`;
      return done.skipped > 0
        ? `Approved the goals of T${request.id}; ${done.skipped} left as they were`
        : `Approved the goals of T${request.id}`;
    }
    case "Comment":
      return `Comment added to T${request.id}`;
    case "Release":
      return `Released the claim on T${request.id}`;
    case "Create": {
      const id = done.things[0]?.id;
      const where = request.parent === null ? " in the inbox" : ` under T${request.parent}`;
      return `Saved ${id === undefined ? "it" : `T${id}`}${request.type === "note" || request.parent !== null ? where : ""}`;
    }
  }
};

/** What a write would have done, as a refusal says it: "Couldn't cancel T12". */
const tried = (request: WriteRequest): string => {
  const ids = writeIds(request);
  switch (request._tag) {
    case "Move":
      return `move ${whatOf(ids)}`;
    case "MakeTask":
      return `make ${whatOf(ids)} ${plural(ids.length, "a task", "tasks")}`;
    case "Close":
      return `${request.status === "done" ? "close" : "cancel"} ${whatOf(ids, "things")}`;
    case "Reopen":
      return `reopen ${whatOf(ids, "things")}`;
    case "Approve":
      return `approve the goals of T${request.id}`;
    case "Comment":
      return `comment on T${request.id}`;
    case "Release":
      return `release the claim on T${request.id}`;
    case "Create":
      return `save the ${request.type}`;
  }
};

const statusWord = { open: "open", done: "done", canceled: "canceled" } as const;

/**
 * A refusal, as its toast says it: a thing that changed underneath the page
 * names what it is now, and anything else gives the server's reason.
 */
export const refusedText = (request: WriteRequest, refused: WriteRefused): string => {
  if (refused.conflict !== undefined) {
    const ids = writeIds(request);
    const id = refused.conflict.thing_id ?? (ids.length === 1 ? ids[0] : undefined);
    const which = id === undefined ? "A thing" : `T${id}`;
    return `${which} changed underneath this page: it is ${statusWord[refused.conflict.current]} now, not ${statusWord[refused.conflict.expected]}. Nothing was written.`;
  }
  return `Couldn't ${tried(request)}: ${refused.message}`;
};

/**
 * The second write that reverses a move: back to the parent every note had
 * before, which is none for notes from the inbox. None when they had
 * different parents, or more than one, since a move leaves a single parent.
 */
export const moveUndo = (
  things: ReadonlyArray<Pick<ListThing, "id" | "parent_ids">>,
  ids: ReadonlyArray<number>,
): Undo | null => {
  const parents = things.map((thing) => thing.parent_ids ?? []);
  if (parents.some((each) => each.length > 1)) return null;
  const first = parents[0]?.[0] ?? null;
  if (parents.some((each) => (each[0] ?? null) !== first)) return null;
  return {
    write: WriteRequest.cases.Move.make({
      things: ids.map((id) => ({ id, from: "open" as const })),
      parent: first,
    }),
    after: "",
  };
};

/**
 * The Undo a landed write offers, if a second write truly reverses it:
 * a move goes back to the earlier parent (`before`, from what the page saw),
 * and a cancel or close is reopened. A close that also closed things under
 * it has none, since a reopen leaves them closed; a plan's close is
 * reopened, but the notes it moved to the inbox stay there, and the toast
 * after Undo says so.
 */
export const undoOf = (
  request: WriteRequest,
  done: WriteDone,
  before: Undo | null = null,
): Undo | null => {
  switch (request._tag) {
    case "Move":
      return before;
    case "Close": {
      if (done.cascaded.length > 0) return null;
      const moved = done.movedNotes.length;
      return {
        write: WriteRequest.cases.Reopen.make({
          things: request.things.map((thing) => ({ id: thing.id, from: request.status })),
        }),
        after:
          moved > 0
            ? `${plural(moved, "Its open note", `Its ${moved} open notes`)} ${plural(moved, "stays", "stay")} in the inbox.`
            : "",
      };
    }
    default:
      return null;
  }
};

/** What an Undo did, as its toast says it. */
export const undoneText = (undo: Undo, done: WriteDone): string => {
  const text = doneText(undo.write, done);
  return undo.after === "" ? `Undone. ${text}.` : `Undone. ${text}. ${undo.after}`;
};

/** The toast for a landed write. */
export const doneToast = (request: WriteRequest, done: WriteDone, undo: Undo | null): Toast => ({
  text: doneText(request, done),
  tone: "done",
  undo,
  ids: request._tag === "Create" || request._tag === "Comment" ? [] : writeIds(request),
});

/** The toast for a refused write. */
export const refusedToast = (request: WriteRequest, refused: WriteRefused): Toast => ({
  text: refusedText(request, refused),
  tone: "refused",
  undo: null,
  ids: [],
});

/** A toast that only says something, such as a copy. */
export const infoToast = (text: string): Toast => ({ text, tone: "info", undo: null, ids: [] });

/** The notes a triage write names, with the status the page saw. */
export const seenOf = (things: ReadonlyArray<Pick<ListThing, "id" | "status">>): Array<Seen> =>
  things.map((thing) => ({ id: thing.id, from: thing.status }));
