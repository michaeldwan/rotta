import "./list.css";
import { LineIcon } from "#components/Glyph";
import { indexThings, type ThingIndex } from "#domain/Thing";
import { relativeTime } from "#domain/Time";
import { isActivityView, ViewName, viewInfo } from "#domain/View";
import {
  cancelMessage,
  doneToast,
  refusedToast,
  seenOf,
  undoOf,
  Undo,
  WriteDone,
  WriteRefused,
  WriteRequest,
} from "#domain/Write";
import { SendWrite } from "#queries/SendWrite";
import { ThingList } from "#queries/ThingList";
import { keySubscription } from "#shell/keys";
import { Overlay, Shell, ShellAction } from "#shell/Shell";
import { Command, Component, UiSchema, type View } from "@effect/ui";
import { Html, HtmlCommand } from "@effect/ui/html";
import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { projectHref } from "../routes.ts";
import { ListKeys, type ListKeyId } from "./keys.ts";
import { RecentRow, RowRef, ThingRow, type RowLook, type RowMessages } from "./rows.ts";
import {
  expandable,
  inboxNotes,
  inboxSubtypes,
  liveClaimed,
  nextAfter,
  reviewablePlans,
  treeRows,
  viewCount,
  viewGroups,
  type PlanSort,
  type TreeRow,
  type ViewFilter,
} from "./views.ts";

// The list pane: the middle column on a laptop, the whole screen under the
// tab bar on a phone. It draws the open view's groups (views.ts) as rows
// (rows.ts): Needs you, Claimed and Ready with their groups and hints,
// Plans as a tree that expands in place, the Inbox by month with subtype
// filters, checkboxes and a batch bar, and Recent by day.
//
// The selection is the open thing (`h.reads.shell.thingId`): a click opens
// a row as a push, and the arrow keys ask the shell to select the next or
// previous row, replacing the history entry. Whenever the selection
// changes, the pane scrolls its row into view.
//
// Triage writes from the keys (M, T, X) and the batch bar: Move under a plan
// opens the shell's move picker; Make a task makes notes that already have a
// parent tasks, and opens the picker to choose one for notes that don't;
// Cancel cancels. The pane sends the write itself (#queries/SendWrite) and
// reports it to the shell's toast, with an Undo for a cancel. Once notes
// leave the Inbox, the selection moves to the next note (`nextAfter`),
// whichever area wrote: the pane follows the shell's `written`.

export const ListPaneProps = Schema.Struct({
  project: Schema.String,
  view: ViewName,
  overlay: Overlay,
});
export type ListPaneProps = typeof ListPaneProps.Type;

export const ListPaneModel = Schema.Struct({
  /** The Inbox's subtype filter: a subtype, `untyped`, or `all`. */
  subtype: Schema.String,
  /** Plans tree sort: `active` (subtree liveness) or `state`. */
  planSort: Schema.Literals(["active", "state"]),
  /** The notes ticked for the Inbox's batch bar. */
  picked: Schema.Array(Schema.Number),
  /** The rows open in the Plans tree. */
  expanded: Schema.Array(Schema.Number),
  /** The notes a write from this pane is under way for, which the keys leave alone until it lands. */
  writing: Schema.Array(Schema.Number),
  /** The last of the shell's `written` that the selection followed. */
  followed: Schema.NullOr(Schema.Number),
  /** The selection last scrolled into view. */
  shown: Schema.NullOr(Schema.Number),
});
export type ListPaneModel = typeof ListPaneModel.Type;

const ListKeyIdSchema = Schema.Literals(ListKeys.bindings.map((binding) => binding.id));

export const ListPaneMessage = UiSchema.TaggedEnum({
  PressedKey: { id: ListKeyIdSchema },
  ToggledCaret: { id: Schema.Number },
  ClickedExpandAll: {},
  ClickedCollapseAll: {},
  SelectedPlanSort: { sort: Schema.Literals(["active", "state"]) },
  ToggledPick: { id: Schema.Number, checked: Schema.Boolean },
  ClickedSubtype: { subtype: Schema.String },
  ClickedSelectAll: {},
  ClickedClearPicked: {},
  ClickedBatchMove: {},
  ClickedBatchTask: {},
  ClickedBatchCancel: {},
  ChangedShell: {},
  SucceededSendWrite: {
    request: WriteRequest,
    done: WriteDone,
    undo: Schema.NullOr(Undo),
    from: Schema.NullOr(Schema.Number),
    next: Schema.NullOr(Schema.Number),
  },
  FailedSendWrite: { request: WriteRequest, refused: WriteRefused },
  LoadedThings: {},
  CompletedScrollToRow: { id: Schema.Number, found: Schema.Boolean },
});
export type ListPaneMessage = typeof ListPaneMessage.Type;

/** What each view's rows show besides the common parts. */
const looks: Readonly<Record<ViewName, RowLook>> = {
  activity: { parent: true, type: true, pick: false },
  "needs-you": { parent: true, type: true, pick: false },
  claimed: { parent: true, type: true, pick: false },
  ready: { parent: true, type: true, pick: false },
  plans: { parent: false, type: false, pick: false },
  inbox: { parent: false, type: false, pick: true },
  recent: { parent: false, type: false, pick: false },
};

/** Kept once, so `h.lazy` sees the same value every render. */
const rowMessages: RowMessages<ListPaneMessage> = {
  toggledCaret: (id) => ListPaneMessage.ToggledCaret({ id }),
  toggledPick: (id, checked) => ListPaneMessage.ToggledPick({ id, checked }),
};

const initial: ListPaneModel = {
  subtype: "all",
  planSort: "active",
  picked: [],
  expanded: [],
  writing: [],
  followed: null,
  shown: null,
};

const filterOf = (model: ListPaneModel): ViewFilter => ({
  subtype: model.subtype,
  planSort: model.planSort,
});

/** The row ids the view shows, top to bottom: what the arrow keys walk. */
export const rowIds = (
  view: ViewName,
  index: ThingIndex,
  model: ListPaneModel,
  now: number,
): ReadonlyArray<number> =>
  view === "plans"
    ? treeRows(index, new Set(model.expanded), model.planSort).map((row) => row.thing.id)
    : viewGroups(view, index, now, filterOf(model)).flatMap((group) =>
        group.things.map((thing) => thing.id),
      );

/**
 * The tree's rows with a line after each expanded row's open things for the
 * closed things under it, once the rows deeper than it end.
 */
const treeWithClosed = (
  rows: ReadonlyArray<TreeRow>,
): ReadonlyArray<{ readonly _tag: "Row" | "Closed"; readonly row: TreeRow }> => {
  const out: Array<{ readonly _tag: "Row" | "Closed"; readonly row: TreeRow }> = [];
  const pending: Array<TreeRow> = [];
  const flush = (depth: number) => {
    while (pending.length > 0 && pending[pending.length - 1]!.depth >= depth)
      out.push({ _tag: "Closed", row: pending.pop()! });
  };
  for (const row of rows) {
    flush(row.depth);
    out.push({ _tag: "Row", row });
    if (row.closed > 0) pending.push(row);
  }
  flush(0);
  return out;
};

/** The ticked notes still in the inbox. */
const pickedNotes = (index: ThingIndex, model: ListPaneModel): ReadonlyArray<number> => {
  const inbox = new Set(inboxNotes(index).map((note) => note.id));
  return model.picked.filter((id) => inbox.has(id));
};

const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);

const ListPaneDef = Html.component({
  name: "ListPane",
  props: ListPaneProps,
  model: ListPaneModel,
  message: ListPaneMessage,
  reads: {
    shell: {
      owner: Shell,
      onChange: () => ListPaneMessage.ChangedShell(),
    },
  },
  queries: {
    things: {
      query: ThingList,
      args: ({ props }) => ({ project: props.project }),
      restore: false,
      onChange: (result) =>
        AsyncResult.isSuccess(result) ? ListPaneMessage.LoadedThings() : undefined,
    },
  },
  restore: (model) => ({ ...model, writing: [], shown: null }),
});

/** The `$` every handler gets, for the helpers below that several share. */
const anyUpdate = ListPaneDef.update(($) => $.model);
type Update = Parameters<typeof anyUpdate>[0];

/** The project's index, once the list has loaded. */
const indexOf = ($: Pick<Update, "queries">): ThingIndex | undefined => {
  const result = AsyncResult.value($.queries.things);
  return result._tag === "Some" ? indexThings(result.value.things) : undefined;
};

/** Scrolls the selected row into view when the selection isn't the one last shown, with `patch` to the Model. */
const showSelection = ($: Update, patch: Partial<ListPaneModel> = {}) => {
  const id = $.reads.shell.thingId;
  if (id === $.model.shown) return Object.keys(patch).length === 0 ? $.model : $.evolve(patch);
  if (id === null) return $.evolve({ ...patch, shown: null });
  return $.evolve({ ...patch, shown: id }).run(
    HtmlCommand.scrollIntoView(
      RowRef.at(id),
      ({ found }) => ListPaneMessage.CompletedScrollToRow({ id, found }),
      { block: "nearest" },
    ),
  );
};

const pressedKey = ($: Update, key: ListKeyId) => {
  const index = indexOf($);
  if (index === undefined) return $.model;
  const { view } = $.props;
  const { thingId, now } = $.reads.shell;
  const selected = thingId === null ? undefined : index.byId.get(thingId);
  const openNote = selected !== undefined && selected.type === "note" && selected.status === "open";
  switch (key) {
    case "next":
    case "previous": {
      const rows = rowIds(view, index, $.model, now);
      if (rows.length === 0) return $.model;
      const at = thingId === null ? -1 : rows.indexOf(thingId);
      const target =
        at === -1
          ? rows[0]!
          : rows[key === "next" ? Math.min(at + 1, rows.length - 1) : Math.max(at - 1, 0)]!;
      return target === thingId
        ? $.model
        : $.send(Shell, ShellAction.RequestedSelectThing({ id: target }));
    }
    case "expand":
    case "collapse": {
      if (view !== "plans" || thingId === null) return $.model;
      const rows = treeRows(index, new Set($.model.expanded), $.model.planSort);
      const at = rows.findIndex((row) => row.thing.id === thingId);
      const row = rows[at];
      if (row === undefined) return $.model;
      if (key === "expand")
        return row.openChildren > 0 && !row.expanded
          ? $.evolve({ expanded: (ids) => [...ids, thingId] })
          : $.model;
      if (row.expanded) return $.evolve({ expanded: (ids) => ids.filter((id) => id !== thingId) });
      // A collapsed row's Left goes up to the row it is under.
      const parent = rows.slice(0, at).findLast((other) => other.depth === row.depth - 1);
      return parent === undefined
        ? $.model
        : $.send(Shell, ShellAction.RequestedSelectThing({ id: parent.thing.id }));
    }
    case "move":
    case "task":
    case "cancel": {
      if (!openNote) return $.model;
      const picked = view === "inbox" ? pickedNotes(index, $.model) : [];
      return triage($, index, key, picked.length > 0 ? picked : [selected.id]);
    }
    case "pick": {
      if (view !== "inbox" || !openNote) return $.model;
      if (!inboxNotes(index).some((note) => note.id === selected.id)) return $.model;
      return $.evolve({
        picked: (ids) =>
          ids.includes(selected.id)
            ? ids.filter((id) => id !== selected.id)
            : [...ids, selected.id],
      });
    }
  }
};

/**
 * Triage on notes: open the move picker, make them tasks, or cancel them.
 * Notes with no parent become tasks under a plan chosen in the picker. A
 * write names the status each note had when the page saw it, so one that
 * changed underneath is refused, and remembers the note to select once
 * they leave the Inbox.
 */
const triage = (
  $: Update,
  index: ThingIndex,
  kind: "move" | "task" | "cancel",
  ids: ReadonlyArray<number>,
) => {
  const notes = ids.flatMap((id) => index.byId.get(id) ?? []);
  if (notes.length === 0 || notes.some((note) => $.model.writing.includes(note.id))) return $.model;
  const noteIds = notes.map((note) => note.id);
  const orphans = notes.some((note) => (note.parent_ids ?? []).length === 0);
  if (kind === "move" || (kind === "task" && orphans))
    return $.send(
      Shell,
      ShellAction.RequestedOpenMovePicker({ things: seenOf(notes), makeTask: kind === "task" }),
    );
  const request =
    kind === "task"
      ? WriteRequest.cases.MakeTask.make({ things: seenOf(notes), parent: null })
      : WriteRequest.cases.Close.make({
          things: seenOf(notes),
          status: "canceled",
          message: cancelMessage,
        });
  const { thingId, now } = $.reads.shell;
  const next =
    $.props.view === "inbox"
      ? nextAfter(rowIds("inbox", index, $.model, now), thingId, noteIds)
      : null;
  return $.evolve({ writing: (writing) => [...writing, ...noteIds] }).run(
    SendWrite.make({ project: $.props.project, request }).pipe(
      Command.match({
        onSuccess: (done) =>
          ListPaneMessage.SucceededSendWrite({
            request,
            done,
            undo: request._tag === "Close" ? undoOf(request, done) : null,
            from: thingId,
            next,
          }),
        onFailure: (refused) => ListPaneMessage.FailedSendWrite({ request, refused }),
      }),
    ),
  );
};

/**
 * After the shell changed: moves the selection past notes a write took out
 * of the Inbox, when the shell reports a new one (`written`) and the
 * selected note was one of them; else scrolls the selection into view.
 */
const changedShell = ($: Update) => {
  const { written, thingId, now } = $.reads.shell;
  if (written === null || written.seq === $.model.followed) return showSelection($);
  const followed = { followed: written.seq };
  const index = indexOf($);
  if ($.props.view !== "inbox" || index === undefined || thingId === null)
    return showSelection($, followed);
  if (!written.ids.includes(thingId)) return showSelection($, followed);
  const rows = rowIds("inbox", index, $.model, now);
  // The list may already hold what the write left; then where the note was is lost.
  if (!rows.includes(thingId)) return showSelection($, followed);
  const next = nextAfter(rows, thingId, written.ids);
  return next === null
    ? $.evolve(followed).send(Shell, ShellAction.RequestedCloseThing())
    : $.evolve(followed).send(Shell, ShellAction.RequestedSelectThing({ id: next }));
};

/** The batch bar's notes, or the step that does nothing when none are ticked. */
const batch = ($: Update, then: (ids: ReadonlyArray<number>) => ReturnType<typeof pressedKey>) => {
  const index = indexOf($);
  const ids = index === undefined ? [] : pickedNotes(index, $.model);
  return ids.length === 0 ? $.model : then(ids);
};

export const ListPaneNoDeps = ListPaneDef.make({
  init: () => initial,
  update: {
    PressedKey: ($, { id }) => pressedKey($, id),
    ToggledCaret: ($, { id }) =>
      $.evolve({
        expanded: (ids) => (ids.includes(id) ? ids.filter((other) => other !== id) : [...ids, id]),
      }),
    ClickedExpandAll: ($) => {
      const index = indexOf($);
      return index === undefined ? $.model : $.evolve({ expanded: [...expandable(index)] });
    },
    ClickedCollapseAll: ($) => $.evolve({ expanded: [] }),
    SelectedPlanSort: ($, { sort }) => $.evolve({ planSort: sort }),
    ToggledPick: ($, { id, checked }) =>
      $.evolve({
        picked: (ids) =>
          checked ? (ids.includes(id) ? ids : [...ids, id]) : ids.filter((other) => other !== id),
      }),
    ClickedSubtype: ($, { subtype }) => $.evolve({ subtype }),
    ClickedSelectAll: ($) => {
      const index = indexOf($);
      if (index === undefined) return $.model;
      const shown = rowIds("inbox", index, $.model, $.reads.shell.now);
      return $.evolve({ picked: (ids) => [...ids, ...shown.filter((id) => !ids.includes(id))] });
    },
    ClickedClearPicked: ($) => $.evolve({ picked: [] }),
    ClickedBatchMove: ($) => batch($, (ids) => triage($, indexOf($)!, "move", ids)),
    ClickedBatchTask: ($) => batch($, (ids) => triage($, indexOf($)!, "task", ids)),
    ClickedBatchCancel: ($) => batch($, (ids) => triage($, indexOf($)!, "cancel", ids)),
    ChangedShell: ($) => changedShell($),
    SucceededSendWrite: ($, { request, done, undo, from, next }) => {
      const ids = new Set(done.things.map((thing) => thing.id));
      const step = $.evolve({
        writing: (writing) => writing.filter((id) => !ids.has(id)),
        picked: (picked) => picked.filter((id) => !ids.has(id)),
      });
      const toast = ShellAction.RequestedToast({ toast: doneToast(request, done, undo) });
      // The selection moves first, so the shell's `written` finds it past the notes already.
      // Only while the note the write started from is still the one selected.
      if ($.props.view !== "inbox" || from === null || !ids.has(from))
        return step.send(Shell, toast);
      if ($.reads.shell.thingId !== from) return step.send(Shell, toast);
      return step
        .send(
          Shell,
          next === null
            ? ShellAction.RequestedCloseThing()
            : ShellAction.RequestedSelectThing({ id: next }),
        )
        .send(Shell, toast);
    },
    FailedSendWrite: ($, { request, refused }) => {
      const ids = new Set(
        request._tag === "Close" || request._tag === "MakeTask"
          ? request.things.map((thing) => thing.id)
          : [],
      );
      return $.evolve({ writing: (writing) => writing.filter((id) => !ids.has(id)) }).send(
        Shell,
        ShellAction.RequestedToast({ toast: refusedToast(request, refused) }),
      );
    },
    LoadedThings: ($) => showSelection($),
    // A row that wasn't drawn yet (the list still loading) is scrolled to once it is.
    CompletedScrollToRow: ($, { id, found }) =>
      !found && $.model.shown === id ? $.evolve({ shown: null }) : $.model,
  },
  subscriptions: ({ props }) => [
    keySubscription(ListKeys, props.overlay, (id) => {
      if ((id === "expand" || id === "collapse") && props.view !== "plans") return undefined;
      if (id === "pick" && props.view !== "inbox") return undefined;
      return ListPaneMessage.PressedKey({ id });
    }),
  ],
  view: (h, model) => {
    const { project, view } = h.props;
    const { thingId, now } = h.reads.shell;
    const info = viewInfo[view];
    const loaded = AsyncResult.value(h.queries.things);
    const index = loaded._tag === "Some" ? indexThings(loaded.value.things) : undefined;
    const count = index === undefined ? undefined : viewCount(view, index);
    const picked = index === undefined ? [] : pickedNotes(index, model);
    const pickedSet = new Set(picked);
    const look = looks[view];

    const row = (thing: Parameters<typeof ThingRow>[1], tree?: Parameters<typeof ThingRow>[9]) =>
      h.lazy(
        ThingRow<ListPaneMessage>,
        thing,
        index!,
        look,
        thing.id === thingId,
        pickedSet.has(thing.id),
        now,
        project,
        view,
        tree,
        rowMessages,
      );

    const empty = (title: string, text?: string, more?: View.Input<ListPaneMessage>) =>
      h.div
        .class("empty")
        .children(h.b(title), text !== undefined && text, more !== undefined && h.p.children(more));

    const inboxPart = () => {
      if (index === undefined) return null;
      const subtypes = inboxSubtypes(index);
      return [
        subtypes[0]!.count > 0 &&
          h.div
            .key("chips")
            .class("chips")
            .attr("role", "group")
            .attr("aria-label", "Filter by subtype")
            .children(
              subtypes.map(({ subtype, count }) =>
                h.button
                  .key(subtype)
                  .class("chip", model.subtype === subtype && "on")
                  .attr("aria-pressed", model.subtype === subtype ? "true" : "false")
                  .on("click", ListPaneMessage.ClickedSubtype({ subtype }))
                  .children(`${subtype} ${count}`),
              ),
            ),
        picked.length > 0
          ? h.div
              .key("batch")
              .class("batch")
              .attr("role", "toolbar")
              .attr("aria-label", "Selected notes")
              .children(
                h.b(`${picked.length} selected`),
                h.button
                  .class("ib")
                  .on("click", ListPaneMessage.ClickedBatchMove())
                  .children("Move under a plan…"),
                h.button
                  .class("ib")
                  .on("click", ListPaneMessage.ClickedBatchTask())
                  .children("Make tasks"),
                h.button
                  .class("ib")
                  .on("click", ListPaneMessage.ClickedBatchCancel())
                  .children("Cancel"),
                h.span.class("sp"),
                h.button
                  .class("tlink")
                  .on("click", ListPaneMessage.ClickedClearPicked())
                  .children("Clear"),
              )
          : subtypes[0]!.count > 0 &&
            h.p
              .key("keys")
              .class("keys")
              .children(
                h.span.children(h.kbd("↓"), " next"),
                h.span.children(h.kbd("M"), " move"),
                h.span.children(h.kbd("T"), " make a task"),
                h.span.children(h.kbd("X"), " cancel"),
                h.span.children(h.kbd("space"), " select several"),
                h.button
                  .class("tlink")
                  .on("click", ListPaneMessage.ClickedSelectAll())
                  .children("Select all shown"),
              ),
      ];
    };

    const activitySlices = () => {
      if (index === undefined) return null;
      const claimedCount = liveClaimed(index).length;
      const slice = (target: ViewName, label: string) =>
        h.a
          .key(target)
          .class("chip", view === target && "on")
          .attr("aria-current", view === target ? "page" : undefined)
          .attr("href", projectHref(project, target, thingId ?? undefined))
          .children(label);
      return h.div
        .key("activity-slices")
        .class("chips")
        .attr("role", "navigation")
        .attr("aria-label", "Activity filter")
        .children(
          slice("activity", "All"),
          slice("claimed", claimedCount > 0 ? `Claimed ${claimedCount}` : "Claimed"),
          slice("recent", "Feed"),
        );
    };

    const planSortButton = (sort: PlanSort, label: string) =>
      h.button
        .class("tlink", model.planSort === sort && "on")
        .attr("aria-pressed", model.planSort === sort ? "true" : "false")
        .on("click", ListPaneMessage.SelectedPlanSort({ sort }))
        .children(label);

    const body = () => {
      if (index === undefined)
        return AsyncResult.isFailure(h.queries.things)
          ? h.p.class("empty").attr("role", "alert").children("The list couldn't be loaded.")
          : h.p.class("empty").children("Loading…");

      if (view === "plans") {
        const rows = treeRows(index, new Set(model.expanded), model.planSort);
        if (rows.length === 0)
          return empty("No open plans", "Capture one with C, or ask an agent to plan.");
        const roots = rows.filter((entry) => entry.depth === 0).length;
        return [
          h.div
            .key("plans-head")
            .class("gh")
            .children(
              h.b(`${roots} ${plural(roots, "root plan", "root plans")}`),
              h.i,
              planSortButton("active", "Active"),
              planSortButton("state", "State"),
              model.expanded.length > 0
                ? h.button
                    .class("tlink")
                    .on("click", ListPaneMessage.ClickedCollapseAll())
                    .children("Collapse all")
                : h.button
                    .class("tlink")
                    .on("click", ListPaneMessage.ClickedExpandAll())
                    .children("Expand all"),
            ),
          ...treeWithClosed(rows).map((entry) =>
            entry._tag === "Row"
              ? row(entry.row.thing, entry.row)
              : h.div
                  .key(`closed-${entry.row.thing.id}`)
                  .class("gh", "closed")
                  .style({ paddingLeft: `${58 + entry.row.depth * 20}px` })
                  .children(
                    h.a
                      .class("tlink")
                      .attr("href", projectHref(project, view, entry.row.thing.id))
                      .children(`${entry.row.closed} closed · open it to see them`),
                  ),
          ),
        ];
      }

      const reviewable = view === "activity" ? reviewablePlans(index) : [];
      const lead =
        reviewable.length > 0
          ? [
              h.a
                .key("review-nudge")
                .class("rnudge")
                .attr(
                  "href",
                  reviewable.length === 1
                    ? projectHref(project, "needs-you", reviewable[0]!.id)
                    : projectHref(project, "needs-you"),
                )
                .children(
                  h.span.class("pdot", "you").attr("aria-hidden", "true"),
                  h.span.children(
                    `${reviewable.length} ${plural(reviewable.length, "plan", "plans")} ready to review`,
                  ),
                  h.span.class("rgo").children("Open →"),
                ),
            ]
          : [];

      const groups = viewGroups(view, index, now, filterOf(model));
      const rows = groups.flatMap((group) => {
        const useRecentRow = view === "recent" || (view === "activity" && group.key !== "running");
        return [
          h.h2
            .key(`g-${group.key}`)
            .class("gh")
            .children(h.b(group.label), useRecentRow ? null : ` ${group.things.length}`, h.i),
          group.hint !== undefined &&
            h.p.key(`hint-${group.key}`).class("ghint").children(group.hint),
          ...group.things.map((thing) =>
            useRecentRow
              ? h.lazy(
                  RecentRow<ListPaneMessage>,
                  thing,
                  index,
                  thing.id === thingId,
                  now,
                  project,
                  view,
                )
              : row(thing),
          ),
        ];
      });

      const inbox = inboxNotes(index);
      const tail =
        view === "needs-you" && inbox.length > 0
          ? [
              h.h2.key("not-counted").class("gh").children(h.b("Not counted above"), h.i),
              h.a
                .key("inbox-link")
                .class("inl")
                .attr("href", projectHref(project, "inbox"))
                .children(
                  LineIcon(h, viewInfo.inbox.icon),
                  h.span.children(
                    h.b(`${inbox.length} ${plural(inbox.length, "note", "notes")} in the inbox`),
                    h.br,
                    `The oldest was last changed ${relativeTime(inbox[inbox.length - 1]!.updated_at, now)}. Triage them when you have time.`,
                  ),
                ),
            ]
          : [];

      if (rows.length > 0) return [...lead, ...rows, ...tail];
      const emptyState = (() => {
        switch (view) {
          case "activity":
            return empty(
              "No activity yet",
              "Capture a note, task or plan with C, or ask an agent to start.",
            );
          case "needs-you":
            return empty("Nothing needs you", "No plan is waiting for review, approval or goals.");
          case "claimed": {
            const ready = viewCount("ready", index) ?? 0;
            return empty(
              "No agent holds anything",
              `${ready} ${plural(ready, "thing is", "things are")} ready to hand off.`,
              h.a
                .class("btn")
                .attr("href", projectHref(project, "ready"))
                .children("See what’s ready"),
            );
          }
          case "ready":
            return empty(
              "Nothing is ready",
              "Everything open is blocked, claimed or waiting on you.",
            );
          case "inbox":
            return empty("The inbox is empty", "Every open note is under a plan.");
          default:
            return empty("Nothing here");
        }
      })();
      return [...lead, emptyState, ...tail];
    };

    return h.section
      .class("list")
      .attr("aria-label", "work list")
      .children(
        h.header
          .class("lh")
          .children(
            h.h1(info.label, count === undefined ? null : h.span(String(count))),
            h.p(info.blurb),
            isActivityView(view) && activitySlices(),
            view === "inbox" && inboxPart(),
          ),
        h.div.class("rows").children(body()),
      );
  },
});

export const ListPane = ListPaneNoDeps.pipe(Component.provide([ThingList.layer, SendWrite.layer]));
