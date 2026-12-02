import "./list.css";
import { ThingList } from "#queries/ThingList";
import { Overlay, Shell } from "#shell/Shell";
import { keySubscription } from "#shell/keys";
import { Component } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { StatusGlyph } from "#components/Glyph";
import { indexThings, thingState } from "#domain/Thing";
import { ViewName, viewInfo } from "#domain/View";
import { projectHref } from "../routes.ts";
import { ListKeys } from "./keys.ts";
import { viewCount, viewThings } from "./views.ts";

// The list pane: the middle column on a laptop, the whole screen under the
// tab bar on a phone. A PLACEHOLDER the list views task (T1304) replaces:
// it shows the view's header and its rows as plain links. README.md says
// how this area reads data, asks the shell and declares keys.
//
// Props: the open project, its view, and what is open over the page
// (`overlay`, for `keySubscription`). Read the rest from the shell
// (`h.reads.shell`): the open thing (`thingId`, the selected row), the clock
// (`now`), what is open over the page and whether the layout is narrow.

export const ListPaneProps = Schema.Struct({
  project: Schema.String,
  view: ViewName,
  overlay: Overlay,
});
export type ListPaneProps = typeof ListPaneProps.Type;

export const ListPaneNoDeps = Html.component({
  name: "ListPane",
  props: ListPaneProps,
  model: Schema.Null,
  message: Schema.Never,
  reads: { shell: Shell },
  queries: {
    things: { query: ThingList, args: ({ props }) => ({ project: props.project }), restore: false },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  subscriptions: ({ props }) => [keySubscription(ListKeys, props.overlay, () => undefined)],
  view: (h) => {
    const { project, view } = h.props;
    const info = viewInfo[view];
    const index = AsyncResult.value(h.queries.things);
    const things = index._tag === "Some" ? indexThings(index.value.things) : undefined;
    const count = things === undefined ? undefined : viewCount(view, things);
    return h.section
      .class("list")
      .attr("aria-label", "work list")
      .children(
        h.header
          .class("lh")
          .children(
            h.h1(info.label, count === undefined ? null : h.span(String(count))),
            h.p(info.blurb),
          ),
        h.div.class("rows").children(
          things === undefined
            ? h.p
                .class("empty")
                .children(
                  AsyncResult.isFailure(h.queries.things)
                    ? "The list couldn't be loaded."
                    : "Loading…",
                )
            : h.ul.class("placeholder-rows").children(
                viewThings(view, things).map((thing) =>
                  h.li.key(String(thing.id)).children(
                    h.a
                      .class("r", h.reads.shell.thingId === thing.id && "on")
                      .attr("href", projectHref(project, view, thing.id))
                      .children(
                        StatusGlyph(h, thingState(thing)),
                        h.span.class("t").children(thing.title),
                      ),
                  ),
                ),
              ),
        ),
      );
  },
});

export const ListPane = ListPaneNoDeps.pipe(Component.provide(ThingList.layer));
