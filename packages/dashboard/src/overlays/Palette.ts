import { StatusGlyph } from "#components/Glyph";
import { StateLabel } from "#components/Thing";
import { isClosed, stateLabel, thingState } from "#domain/Thing";
import { relativeTime } from "#domain/Time";
import type { ViewName } from "#domain/View";
import { SearchThings } from "#queries/SearchThings";
import { ThingList } from "#queries/ThingList";
import { Shell, ShellAction } from "#shell/Shell";
import { Component, Mount, UiSchema } from "@effect/ui";
import { Dialog } from "@effect/ui-kit";
import { Html } from "@effect/ui/html";
import { Effect, Schema, Stream } from "effect";
import { AsyncResult } from "effect/reactivity";
import {
  markWords,
  type PaletteActionId,
  paletteList,
  type PaletteGroup,
  type PaletteRow,
  paletteScope,
  queryWords,
  rowKey,
  searchText,
} from "./paletteRows.ts";

// The palette, on Cmd-K and /: search titles and ids through the server's
// search, or run an action. Before anything is typed it lists the things
// changed most recently. After, it lists what the search found, the things
// under the plan being viewed first, with a line saying when the server cut
// the results off, then the actions whose names hold every word. Up and down
// move the highlight, Enter opens it, and Escape closes the palette.
//
// The input keeps focus; the rows are a listbox it points into with
// `aria-activedescendant`.

export const PaletteProps = Schema.Struct({ project: Schema.String });
export type PaletteProps = typeof PaletteProps.Type;

export const PaletteModel = Schema.Struct({
  query: Schema.String,
  /** The highlighted row, by its place in the list as drawn. */
  highlight: Schema.Number,
});
export type PaletteModel = typeof PaletteModel.Type;

export const PaletteMessage = UiSchema.TaggedEnum({
  UpdatedQuery: { value: Schema.String },
  PressedKey: { key: Schema.String },
  ChoseRow: { index: Schema.Number },
  RequestedClosePalette: {},
});
export type PaletteMessage = typeof PaletteMessage.Type;

const listboxId = "palette-results";
const optionId = (i: number) => `palette-option-${i}`;

/** Keeps the highlighted row in view as the highlight moves. */
export const ScrollHighlightIntoView = Mount.make(
  "ScrollHighlightIntoView",
  { args: { highlight: Schema.Number } },
  (node: HTMLElement, _args, changes) =>
    Stream.runForEach(changes, () =>
      Effect.sync(() =>
        node.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" }),
      ),
    ).pipe(Effect.as(Component.noop)),
);

/**
 * The shell actions that run a palette action, in order. One that leaves the
 * palette over the page closes it first.
 */
export const actionSends = (
  id: PaletteActionId,
  thingId: number | null,
): readonly [ShellAction, ...Array<ShellAction>] => {
  const close = ShellAction.RequestedCloseOverlay();
  if (id === "graph") return [ShellAction.RequestedOpenGraph({ id: thingId })];
  if (id === "project") return [ShellAction.RequestedOpenProjectSwitcher()];
  if (id === "projects") return [ShellAction.RequestedOpenProjects()];
  if (id === "capture") return [ShellAction.RequestedOpenCapture({ parent: null })];
  if (id === "theme") return [close, ShellAction.RequestedNextTheme()];
  return [close, ShellAction.RequestedOpenView({ view: id.slice("view:".length) as ViewName })];
};

/** What choosing a row sends the shell: open the thing, or run the action. */
const rowSends = (row: PaletteRow, thingId: number | null) =>
  row._tag === "Thing"
    ? ([ShellAction.RequestedOpenThing({ id: row.thing.id })] as const)
    : actionSends(row.action.id, thingId);

const PaletteDef = Html.component({
  name: "Palette",
  props: PaletteProps,
  model: PaletteModel,
  message: PaletteMessage,
  reads: { shell: Shell },
  queries: {
    found: {
      query: SearchThings,
      debounce: "120 millis",
      args: ({ props, model }) => ({ project: props.project, q: searchText(model.query) }),
    },
    things: {
      query: ThingList,
      args: ({ props }) => ({ project: props.project }),
      restore: false,
    },
  },
  restore: false,
});

type PaletteQueries = Parameters<Parameters<typeof PaletteDef.make>[0]["view"]>[0]["queries"];

/** The palette's list as the Model and the query results give it. */
const listOf = (model: PaletteModel, queries: PaletteQueries, thingId: number | null) => {
  const found = AsyncResult.value(queries.found);
  const things = AsyncResult.value(queries.things);
  return paletteList({
    query: model.query,
    found: found._tag === "Some" ? found.value : undefined,
    scope: paletteScope(things._tag === "Some" ? things.value.things : undefined, thingId),
  });
};

export const PaletteNoDeps = PaletteDef.make({
  init: () => ({ query: "", highlight: 0 }),
  update: {
    UpdatedQuery: ($, { value }) => $.evolve({ query: value, highlight: 0 }),
    PressedKey: ($, { key }) => {
      const { rows } = listOf($.model, $.queries, $.reads.shell.thingId);
      const last = Math.max(rows.length - 1, 0);
      const at = Math.min($.model.highlight, last);
      if (key === "ArrowDown") return $.evolve({ highlight: Math.min(at + 1, last) });
      return $.evolve({ highlight: Math.max(at - 1, 0) });
    },
    ChoseRow: ($, { index }) => {
      const row = listOf($.model, $.queries, $.reads.shell.thingId).rows[index];
      if (row === undefined) return $.model;
      const [first, ...rest] = rowSends(row, $.reads.shell.thingId);
      return rest.reduce((step, action) => step.send(Shell, action), $.send(Shell, first));
    },
    RequestedClosePalette: ($) => $.send(Shell, ShellAction.RequestedCloseOverlay()),
  },
  view: (h, model) => {
    const { rows, groups, cutOff } = listOf(model, h.queries, h.reads.shell.thingId);
    const highlight = Math.min(model.highlight, Math.max(rows.length - 1, 0));
    const words = queryWords(model.query);
    const typed = words.length > 0;
    const now = h.reads.shell.now;
    const found = h.queries.found;
    const shown = AsyncResult.value(found);
    const failed = AsyncResult.isFailure(found);
    const settled = AsyncResult.isSuccess(found) && !found.waiting;
    const indexOf = new Map(rows.map((row, i) => [row, i]));

    const option = (row: PaletteRow) => {
      const i = indexOf.get(row) ?? 0;
      const on = i === highlight;
      const title = (text: string) =>
        h.span
          .class("pot")
          .children(
            markWords(text, words).map((part) => (part.marked ? h.mark(part.text) : part.text)),
          );
      const base = h.div
        .key(rowKey(row))
        .id(optionId(i))
        .class("po", on && "on")
        .attr("role", "option")
        .attr("aria-selected", on ? "true" : "false")
        .on("click", PaletteMessage.ChoseRow({ index: i }));
      if (row._tag === "Action")
        return base
          .attr(
            "aria-label",
            row.action.key === undefined
              ? row.action.label
              : `${row.action.label} (${row.action.key})`,
          )
          .children(
            h.span.class("pog").attr("aria-hidden", "true").children("›"),
            h.span.class("poid"),
            title(row.action.label),
            h.span
              .class("poa")
              .children(row.action.key === undefined ? null : h.kbd(row.action.key)),
          );
      const thing = row.thing;
      const state = thingState(thing);
      const when = isClosed(thing) ? stateLabel[state] : relativeTime(thing.updated_at, now);
      return base
        .attr("aria-label", `R${thing.id} ${thing.title}, ${when}`)
        .children(
          h.span.class("pog").children(StatusGlyph(h, state)),
          h.span.class("poid").children(`R${thing.id}`),
          title(thing.title),
          h.span.class("poa").children(isClosed(thing) ? StateLabel(h, state) : when),
        );
    };

    const group = (entry: PaletteGroup<PaletteRow>) =>
      h.div
        .key(entry.heading)
        .attr("role", "group")
        .attr("aria-label", entry.heading)
        .children(
          h.div.class("pgh").attr("aria-hidden", "true").children(h.b(entry.heading), h.i),
          entry.rows.map(option),
        );

    const thingGroups = groups.filter((entry) => entry.heading !== "Actions");
    const actionGroups = groups.filter((entry) => entry.heading === "Actions");
    const count = shown._tag === "Some" ? shown.value.items.length : 0;

    return Dialog(h, {
      props: { open: true },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: () => PaletteMessage.RequestedClosePalette(),
        Settled: () => undefined,
      },
      view: (dialog) =>
        h.div.class("overlay").children(
          dialog.portal(h.div)?.children(
            dialog.backdrop(h.div.class("scrim")),
            dialog.viewport(h.div.class("ovp")).children(
              dialog
                .popup(h.div.class("pal"))
                .attr("aria-label", "Search or jump")
                .children(
                  dialog
                    .initialFocus(h.input)
                    .attr("placeholder", "Search titles, or type an id like R1225")
                    .attr("aria-label", "Search titles and ids")
                    .attr("autocomplete", "off")
                    .attr("spellcheck", "false")
                    .attr("role", "combobox")
                    .attr("aria-autocomplete", "list")
                    .attr("aria-controls", listboxId)
                    .attr("aria-expanded", rows.length > 0 ? "true" : "false")
                    .attr(
                      "aria-activedescendant",
                      rows.length > 0 ? optionId(highlight) : undefined,
                    )
                    .value(model.query)
                    .on("input", ({ value }) => PaletteMessage.UpdatedQuery({ value }))
                    .on(
                      "keydown",
                      ({ key, composing }) =>
                        composing
                          ? undefined
                          : key === "Enter"
                            ? PaletteMessage.ChoseRow({ index: highlight })
                            : key === "ArrowDown" || key === "ArrowUp"
                              ? PaletteMessage.PressedKey({ key })
                              : undefined,
                      { preventDefault: true },
                    ),
                  h.div
                    .class("pres")
                    .id(listboxId)
                    .attr("role", "listbox")
                    .attr("aria-label", "Results")
                    .onMount(ScrollHighlightIntoView({ highlight }))
                    .children(
                      thingGroups.map(group),
                      cutOff &&
                        h.p
                          .class("pcut")
                          .children(
                            `Showing the first ${count} matches. Add words to narrow them.`,
                          ),
                      failed &&
                        h.p
                          .class("pmiss")
                          .attr("role", "alert")
                          .children("The search failed. Try again."),
                      typed &&
                        settled &&
                        thingGroups.length === 0 &&
                        h.p
                          .class("pmiss")
                          .children(h.b("No match"), "Titles and ids only. Try fewer words."),
                      actionGroups.map(group),
                    ),
                  h.div
                    .class("pfoot")
                    .attr("aria-hidden", "true")
                    .children(
                      h.span.children(h.kbd("↑"), h.kbd("↓"), " move"),
                      h.span.children(h.kbd("↵"), " open"),
                      h.span.children(h.kbd("esc"), " close"),
                    ),
                ),
            ),
          ),
        ),
    });
  },
});

export const Palette = PaletteNoDeps.pipe(Component.provide([SearchThings.layer, ThingList.layer]));
