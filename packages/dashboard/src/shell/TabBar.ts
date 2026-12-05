import { icons, LineIcon } from "#components/Glyph";
import { indexThings } from "#domain/Thing";
import { isActivityView, ViewName, viewInfo, views } from "#domain/View";
import { ProjectMeta } from "#queries/ProjectMeta";
import { ThingList } from "#queries/ThingList";
import { Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { reviewablePlans, viewCount } from "../list/views.ts";
import { projectHref } from "../routes.ts";
import { devPill } from "./footer.ts";
import { ProjectSwitcher } from "./ProjectSwitcher.ts";
import { Shell, ShellAction } from "./Shell.ts";

// The phone's top bar, under 900px wide, where the sidebar is hidden: the
// project's square (the switcher), the views and Graph in a row that
// scrolls sideways, then Search and Capture. The stylesheet hides it on a
// laptop.

export const TabBarProps = Schema.Struct({
  project: Schema.String,
  view: ViewName,
  host: Schema.String,
});
export type TabBarProps = typeof TabBarProps.Type;

export const TabBarMessage = UiSchema.TaggedEnum({
  ClickedSearch: {},
  ClickedCapture: {},
  ClickedGraph: {},
});
export type TabBarMessage = typeof TabBarMessage.Type;

export const TabBarNoDeps = Html.component({
  name: "TabBar",
  props: TabBarProps,
  model: Schema.Null,
  message: TabBarMessage,
  reads: { shell: Shell },
  queries: {
    things: { query: ThingList, args: ({ props }) => ({ project: props.project }), restore: false },
    meta: { query: ProjectMeta, args: ({ props }) => ({ project: props.project }) },
  },
  restore: false,
}).make({
  init: () => null,
  update: {
    ClickedSearch: ($) => $.send(Shell, ShellAction.RequestedOpenPalette()),
    ClickedCapture: ($) => $.send(Shell, ShellAction.RequestedOpenCapture({ parent: null })),
    ClickedGraph: ($) => $.send(Shell, ShellAction.RequestedOpenGraph({ id: null })),
  },
  view: (h) => {
    const { project, view, host } = h.props;
    const { narrow, overlay } = h.reads.shell;
    const things = Option.map(AsyncResult.value(h.queries.things), ({ things }) =>
      indexThings(things),
    );
    const pill = devPill(
      import.meta.env.DEV,
      Option.getOrUndefined(AsyncResult.value(h.queries.meta))?.store,
    );
    return h.nav
      .class("tabs")
      .attr("aria-label", "Views")
      .children(
        ProjectSwitcher(h, {
          props: {
            project,
            host,
            compact: true,
            open: overlay._tag === "ProjectSwitcher" && narrow,
          },
        }),
        h.div.class("tscroll").children(
          views.map((name) => {
            const count = Option.getOrUndefined(
              Option.map(things, (index) => viewCount(name, index)),
            );
            const active = name === "activity" ? isActivityView(view) : view === name;
            const hasReviewable = Option.getOrElse(
              Option.map(things, (index) => reviewablePlans(index).length > 0),
              () => false,
            );
            const badgeTone =
              name === "activity" && count !== undefined && count > 0
                ? "agent"
                : name === "needs-you" && count !== undefined && count > 0
                  ? hasReviewable
                    ? "hot"
                    : "soft-you"
                  : undefined;
            return h.a
              .key(name)
              .class("nav", active && "on")
              .attr("href", projectHref(project, name, h.reads.shell.thingId ?? undefined))
              .attr("aria-current", active ? "page" : undefined)
              .children(
                viewInfo[name].label,
                count !== undefined && h.span.class("n", badgeTone).children(String(count)),
              );
          }),
          h.button.class("nav").on("click", TabBarMessage.ClickedGraph()).children("Graph"),
        ),
        pill !== undefined &&
          h.span
            .class("pill", pill.live && "real")
            .attr("title", `${pill.text}: ${pill.title}`)
            .children(pill.live ? "REAL" : "dev"),
        h.button
          .class("tb")
          .attr("aria-label", "Search or jump")
          .on("click", TabBarMessage.ClickedSearch())
          .children(LineIcon(h, icons.search)),
        h.button
          .class("tb")
          .attr("aria-label", "Capture")
          .on("click", TabBarMessage.ClickedCapture())
          .children(LineIcon(h, icons.capture)),
      );
  },
});

export const TabBar = TabBarNoDeps.pipe(Component.provide([ThingList.layer, ProjectMeta.layer]));
