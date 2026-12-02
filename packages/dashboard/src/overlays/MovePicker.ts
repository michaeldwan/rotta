import { StatusGlyph } from "#components/Glyph";
import { indexThings, thingState, type ListThing } from "#domain/Thing";
import { ThingList } from "#queries/ThingList";
import { Shell, ShellAction } from "#shell/Shell";
import { Component, UiSchema } from "@effect/ui";
import { Dialog } from "@effect/ui-kit";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { capturePlans } from "./Capture.ts";
import { ScrollHighlightIntoView } from "./Palette.ts";
import { markWords, queryWords } from "./paletteRows.ts";

// The move picker: choose an open plan to move one or several notes under.
// The lists and the thing page open it through the shell's
// `RequestedOpenMovePicker({ ids })`. Type to filter the plans by title or
// id; up and down move the highlight, Enter or a click chooses, Escape
// closes.
//
// Moving is the actions task's (T1308): until then choosing a plan says
// what the move would do.

export const MovePickerProps = Schema.Struct({
  project: Schema.String,
  /** The notes to move. */
  ids: Schema.Array(Schema.Number),
});
export type MovePickerProps = typeof MovePickerProps.Type;

export const MovePickerModel = Schema.Struct({
  query: Schema.String,
  highlight: Schema.Number,
  /** What choosing a plan did, or would do. */
  notice: Schema.NullOr(Schema.String),
});
export type MovePickerModel = typeof MovePickerModel.Type;

export const MovePickerMessage = UiSchema.TaggedEnum({
  UpdatedQuery: { value: Schema.String },
  PressedKey: { key: Schema.String },
  ChosePlan: { id: Schema.Number },
  RequestedCloseMovePicker: {},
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
  init: () => ({ query: "", highlight: 0, notice: null }),
  update: {
    UpdatedQuery: ($, { value }) => $.evolve({ query: value, highlight: 0, notice: null }),
    PressedKey: ($, { key }) => {
      const last = Math.max(plansOf($.model, $.queries).length - 1, 0);
      const at = Math.min($.model.highlight, last);
      if (key === "ArrowDown") return $.evolve({ highlight: Math.min(at + 1, last) });
      return $.evolve({ highlight: Math.max(at - 1, 0) });
    },
    ChosePlan: ($, { id }) =>
      $.evolve({
        notice: `Moving comes with the write wiring. This would move ${movingWhat($.props.ids)} under T${id}.`,
      }),
    RequestedCloseMovePicker: ($) => $.send(Shell, ShellAction.RequestedCloseOverlay()),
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
                .attr("aria-label", `Move ${movingWhat(h.props.ids)} under a plan`)
                .children(
                  dialog
                    .initialFocus(h.input)
                    .attr("placeholder", `Move ${movingWhat(h.props.ids)} under which plan?`)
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

export const MovePicker = MovePickerNoDeps.pipe(Component.provide(ThingList.layer));
