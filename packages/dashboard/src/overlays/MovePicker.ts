import { StatusGlyph } from "#components/Glyph";
import { indexThings, thingState, type ListThing } from "#domain/Thing";
import {
  doneToast,
  moveUndo,
  refusedText,
  refusedToast,
  Seen,
  Undo,
  WriteDone,
  WriteRefused,
  WriteRequest,
} from "#domain/Write";
import { SendWrite } from "#queries/SendWrite";
import { ThingList } from "#queries/ThingList";
import { Shell, ShellAction } from "#shell/Shell";
import { Command, Component, UiSchema } from "@effect/ui";
import { Dialog } from "@effect/ui-kit";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { capturePlans } from "./Capture.ts";
import { ScrollHighlightIntoView } from "./Palette.ts";
import { markWords, queryWords } from "./paletteRows.ts";

// The move picker: choose an open plan to move one or several notes under.
// The lists and the thing page open it through the shell's
// `RequestedOpenMovePicker({ things })`. Type to filter the plans by title or
// id; up and down move the highlight, Enter or a click chooses, Escape
// closes.
//
// Choosing a plan moves the notes under it, or with `makeTask` makes them
// tasks under it, which is how a note in the inbox becomes a task. The
// picker stays open while the write is under way and closes once it lands,
// reporting it to the shell's toast with an Undo that moves the notes back;
// a refusal stays in the picker, so another plan can be chosen. The write
// names the notes with the status the page saw when it opened the picker,
// so a note another client deleted or closed meanwhile refuses it whole.

export const MovePickerProps = Schema.Struct({
  project: Schema.String,
  /** The notes to move, with the status the page saw. */
  things: Schema.Array(Seen),
  /** The plan chosen is where the notes become tasks, not only where they move. */
  makeTask: Schema.Boolean,
});
export type MovePickerProps = typeof MovePickerProps.Type;

export const MovePickerModel = Schema.Struct({
  query: Schema.String,
  highlight: Schema.Number,
  /** Why the last write was refused, or that one is under way. */
  notice: Schema.NullOr(Schema.String),
  /** A write is under way. */
  writing: Schema.Boolean,
});
export type MovePickerModel = typeof MovePickerModel.Type;

export const MovePickerMessage = UiSchema.TaggedEnum({
  UpdatedQuery: { value: Schema.String },
  PressedKey: { key: Schema.String },
  ChosePlan: { id: Schema.Number },
  RequestedCloseMovePicker: {},
  SucceededSendWrite: { request: WriteRequest, done: WriteDone, undo: Schema.NullOr(Undo) },
  FailedSendWrite: { request: WriteRequest, refused: WriteRefused },
});
export type MovePickerMessage = typeof MovePickerMessage.Type;

/** How many plans the picker lists at once. */
export const pickerLimit = 12;

/**
 * The plans that match a query: open plans by title words or by id (`12`
 * or `T12` matches ids starting 12), most recently changed first, at most
 * `pickerLimit`.
 */
export const matchPlans = (
  things: ReadonlyArray<ListThing>,
  query: string,
): ReadonlyArray<ListThing> => {
  const words = queryWords(query);
  const id = /^t?(\d+)$/iu.exec(query.trim())?.[1];
  return capturePlans(things)
    .filter(
      (plan) =>
        (id !== undefined && String(plan.id).startsWith(id)) ||
        words.every((word) => plan.title.toLowerCase().includes(word)),
    )
    .slice(0, pickerLimit);
};

/** The notes being moved, as the input's placeholder says them. */
export const movingWhat = (ids: ReadonlyArray<number>): string =>
  ids.length === 1 ? `T${ids[0]}` : `${ids.length} notes`;

/** What the picker asks: where the notes move, or where they become tasks. */
const idsOf = (props: MovePickerProps): Array<number> => props.things.map(({ id }) => id);

const question = (props: MovePickerProps): string =>
  props.makeTask
    ? `Make ${movingWhat(idsOf(props))} ${props.things.length === 1 ? "a task" : "tasks"} under which plan?`
    : `Move ${movingWhat(idsOf(props))} under which plan?`;

const listboxId = "move-results";
const optionId = (id: number) => `move-option-${id}`;

const MovePickerDef = Html.component({
  name: "MovePicker",
  props: MovePickerProps,
  model: MovePickerModel,
  message: MovePickerMessage,
  queries: {
    things: {
      query: ThingList,
      args: ({ props }) => ({ project: props.project }),
      restore: false,
    },
  },
  restore: false,
});

type MovePickerQueries = Parameters<Parameters<typeof MovePickerDef.make>[0]["view"]>[0]["queries"];

const plansOf = (model: MovePickerModel, queries: MovePickerQueries) => {
  const list = AsyncResult.value(queries.things);
  return list._tag === "Some" ? matchPlans(list.value.things, model.query) : [];
};

export const MovePickerNoDeps = MovePickerDef.make({
  init: () => ({ query: "", highlight: 0, notice: null, writing: false }),
  update: {
    UpdatedQuery: ($, { value }) => $.evolve({ query: value, highlight: 0, notice: null }),
    PressedKey: ($, { key }) => {
      const last = Math.max(plansOf($.model, $.queries).length - 1, 0);
      const at = Math.min($.model.highlight, last);
      if (key === "ArrowDown") return $.evolve({ highlight: Math.min(at + 1, last) });
      return $.evolve({ highlight: Math.max(at - 1, 0) });
    },
    ChosePlan: ($, { id }) => {
      const list = AsyncResult.value($.queries.things);
      if ($.model.writing || list._tag === "None") return $.model;
      const index = indexThings(list.value.things);
      const { things } = $.props;
      if (things.length === 0) return $.model;
      const ids = idsOf($.props);
      const notes = ids.flatMap((note) => index.byId.get(note) ?? []);
      const request = $.props.makeTask
        ? WriteRequest.cases.MakeTask.make({ things, parent: id })
        : WriteRequest.cases.Move.make({ things, parent: id });
      // Undo moves them back, to the parents the list shows; making a task
      // has no second write that reverses it.
      const undo = $.props.makeTask || notes.length !== ids.length ? null : moveUndo(notes, ids);
      return $.evolve({
        writing: true,
        notice: $.props.makeTask ? `Making tasks under T${id}…` : `Moving under T${id}…`,
      }).run(
        SendWrite.make({ project: $.props.project, request }).pipe(
          Command.match({
            onSuccess: (done) => MovePickerMessage.SucceededSendWrite({ request, done, undo }),
            onFailure: (refused) => MovePickerMessage.FailedSendWrite({ request, refused }),
          }),
        ),
      );
    },
    RequestedCloseMovePicker: ($) => $.send(Shell, ShellAction.RequestedCloseOverlay()),
    SucceededSendWrite: ($, { request, done, undo }) =>
      $.evolve({ writing: false, notice: null })
        .send(Shell, ShellAction.RequestedToast({ toast: doneToast(request, done, undo) }))
        .send(Shell, ShellAction.RequestedCloseOverlay()),
    FailedSendWrite: ($, { request, refused }) =>
      $.evolve({ writing: false, notice: refusedText(request, refused) }).send(
        Shell,
        ShellAction.RequestedToast({ toast: refusedToast(request, refused) }),
      ),
  },
  view: (h, model) => {
    const plans = plansOf(model, h.queries);
    const highlight = Math.min(model.highlight, Math.max(plans.length - 1, 0));
    const chosen = plans[highlight];
    const list = AsyncResult.value(h.queries.things);
    const index = list._tag === "Some" ? indexThings(list.value.things) : undefined;
    const words = queryWords(model.query);
    return Dialog(h, {
      props: { open: true },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: () => MovePickerMessage.RequestedCloseMovePicker(),
        Settled: () => undefined,
      },
      view: (dialog) =>
        h.div.class("overlay").children(
          dialog.portal(h.div)?.children(
            dialog.backdrop(h.div.class("scrim")),
            dialog.viewport(h.div.class("ovp")).children(
              dialog
                .popup(h.div.class("pal"))
                .attr(
                  "aria-label",
                  h.props.makeTask
                    ? `Make ${movingWhat(idsOf(h.props))} a task under a plan`
                    : `Move ${movingWhat(idsOf(h.props))} under a plan`,
                )
                .children(
                  dialog
                    .initialFocus(h.input)
                    .attr("placeholder", question(h.props))
                    .attr("aria-label", "Find a plan by title or id")
                    .attr("autocomplete", "off")
                    .attr("spellcheck", "false")
                    .attr("role", "combobox")
                    .attr("aria-autocomplete", "list")
                    .attr("aria-controls", listboxId)
                    .attr("aria-expanded", plans.length > 0 ? "true" : "false")
                    .attr(
                      "aria-activedescendant",
                      chosen === undefined ? undefined : optionId(chosen.id),
                    )
                    .value(model.query)
                    .on("input", ({ value }) => MovePickerMessage.UpdatedQuery({ value }))
                    .on(
                      "keydown",
                      ({ key, composing }) =>
                        composing
                          ? undefined
                          : key === "Enter"
                            ? chosen === undefined
                              ? undefined
                              : MovePickerMessage.ChosePlan({ id: chosen.id })
                            : key === "ArrowDown" || key === "ArrowUp"
                              ? MovePickerMessage.PressedKey({ key })
                              : undefined,
                      { preventDefault: true },
                    ),
                  h.div
                    .class("pres")
                    .id(listboxId)
                    .attr("role", "listbox")
                    .attr("aria-label", "Plans")
                    .onMount(ScrollHighlightIntoView({ highlight }))
                    .children(
                      plans.map((plan, i) =>
                        h.div
                          .key(String(plan.id))
                          .id(optionId(plan.id))
                          .class("po", i === highlight && "on")
                          .attr("role", "option")
                          .attr("aria-selected", i === highlight ? "true" : "false")
                          .attr(
                            "aria-label",
                            index === undefined
                              ? `T${plan.id} ${plan.title}`
                              : `T${plan.id} ${plan.title}, ${index.children(plan.id).length} under it`,
                          )
                          .on("click", MovePickerMessage.ChosePlan({ id: plan.id }))
                          .children(
                            h.span.class("pog").children(StatusGlyph(h, thingState(plan))),
                            h.span.class("poid").children(`T${plan.id}`),
                            h.span
                              .class("pot")
                              .children(
                                markWords(plan.title, words).map((part) =>
                                  part.marked ? h.mark(part.text) : part.text,
                                ),
                              ),
                            h.span
                              .class("poa")
                              .children(
                                index === undefined
                                  ? ""
                                  : `${index.children(plan.id).length} under it`,
                              ),
                          ),
                      ),
                      list._tag === "Some" &&
                        plans.length === 0 &&
                        h.p
                          .class("pmiss")
                          .children(h.b("No open plan matches"), "Try fewer words, or an id."),
                      AsyncResult.isFailure(h.queries.things) &&
                        h.p
                          .class("pmiss")
                          .attr("role", "alert")
                          .children("The plans couldn't be loaded."),
                    ),
                  model.notice !== null &&
                    h.p.class("pstatus").attr("role", "status").children(model.notice),
                ),
            ),
          ),
        ),
    });
  },
});

export const MovePicker = MovePickerNoDeps.pipe(
  Component.provide([ThingList.layer, SendWrite.layer]),
);
