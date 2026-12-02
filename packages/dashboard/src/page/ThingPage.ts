import "./page.css";
import { ThingDetail } from "#queries/ThingDetail";
import { ThingList } from "#queries/ThingList";
import { Overlay, Shell, ShellAction } from "#shell/Shell";
import { keySubscription } from "#shell/keys";
import { Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { StateBadge, ThingId } from "#components/Thing";
import { thingState } from "#domain/Thing";
import { PageKeys } from "./keys.ts";

// The thing page: the right column on a laptop; on a phone it covers the
// list (the shell's layout does that while a thing is open). A PLACEHOLDER
// the thing page task (T1305) replaces: it shows the thing's id, title and
// state from the detail read, and a Back control on a phone.
//
// Props: the open project, the open thing's integer id, or null when none
// is open, and what is open over the page (`overlay`, for
// `keySubscription`). README.md says how this area reads data, asks the
// shell and declares keys. Read the rest from the shell (`h.reads.shell`): `narrow` for the
// phone layout, `now` for relative times.

export const ThingPageProps = Schema.Struct({
  project: Schema.String,
  thingId: Schema.NullOr(Schema.Number),
  overlay: Overlay,
});
export type ThingPageProps = typeof ThingPageProps.Type;

export const ThingPageMessage = UiSchema.TaggedEnum({ ClickedBack: {} });
export type ThingPageMessage = typeof ThingPageMessage.Type;

export const ThingPageNoDeps = Html.component({
  name: "ThingPage",
  props: ThingPageProps,
  model: Schema.Null,
  message: ThingPageMessage,
  reads: { shell: Shell },
  queries: {
    detail: {
      query: ThingDetail,
      args: ({ props }) =>
        props.thingId === null ? undefined : { project: props.project, ref: String(props.thingId) },
    },
    things: { query: ThingList, args: ({ props }) => ({ project: props.project }), restore: false },
  },
}).make({
  init: () => null,
  update: {
    ClickedBack: ($) => $.send(Shell, ShellAction.RequestedCloseThing()),
  },
  subscriptions: ({ props }) => [keySubscription(PageKeys, props.overlay, () => undefined)],
  view: (h) =>
    h.main
      .class("doc")
      .attr("tabindex", "-1")
      .children(
        h.props.thingId === null
          ? h.div.class("none").children("Choose something in the list to read it here.")
          : h.article.class("dw").children(
              h.div
                .class("crumbs")
                .children(
                  h.button
                    .class("back")
                    .on("click", ThingPageMessage.ClickedBack())
                    .children("‹ Back"),
                  ThingId(h, h.props.thingId),
                ),
              AsyncResult.match(h.queries.detail, {
                onInitial: () => h.p.class("loading").children("Loading…"),
                onFailure: () =>
                  h.p.attr("role", "alert").children(`T${h.props.thingId} couldn't be loaded.`),
                onSuccess: ({ value: thing }) =>
                  h.div.children(
                    h.h1.class("title").children(thing.title),
                    h.div.class("stl").children(StateBadge(h, thingState(thing))),
                  ),
              }),
            ),
      ),
});

export const ThingPage = ThingPageNoDeps.pipe(
  Component.provide([ThingDetail.layer, ThingList.layer]),
);
