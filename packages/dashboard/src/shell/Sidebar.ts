import { icons, LineIcon } from "#components/Glyph";
import { ThemeChoice } from "#domain/Theme";
import { indexThings } from "#domain/Thing";
import { graphIcon, ViewName, viewInfo, views } from "#domain/View";
import { projectBackup } from "#domain/Project";
import { ProjectChanges } from "#queries/ProjectChanges";
import { ProjectMeta } from "#queries/ProjectMeta";
import { ServerStatus } from "#queries/ServerStatus";
import { ThingList } from "#queries/ThingList";
import { Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { viewCount } from "../list/views.ts";
import { projectHref } from "../routes.ts";
import { backupLine, devPill, type FooterLine, syncLine } from "./footer.ts";
import { ProjectSwitcher } from "./ProjectSwitcher.ts";
import { Shell, ShellAction } from "./Shell.ts";

// The laptop's left column: the project switcher, Search and Capture, the
// views with their counts, Graph, and the footer (sync state, backup age,
// theme, keys, and the dev build's data pill). Under 900px the stylesheet
// hides it and the tab bar (TabBar.ts) stands in.

export const SidebarProps = Schema.Struct({
  project: Schema.String,
  view: ViewName,
  host: Schema.String,
  theme: ThemeChoice,
});
export type SidebarProps = typeof SidebarProps.Type;

export const SidebarMessage = UiSchema.TaggedEnum({
  ClickedSearch: {},
  ClickedCapture: {},
  ClickedGraph: {},
  ClickedTheme: {},
  ClickedKeys: {},
});
export type SidebarMessage = typeof SidebarMessage.Type;

const SidebarDef = Html.component({
  name: "Sidebar",
  props: SidebarProps,
  model: Schema.Null,
  message: SidebarMessage,
  reads: { shell: Shell },
  queries: {
    things: { query: ThingList, args: ({ props }) => ({ project: props.project }), restore: false },
    meta: { query: ProjectMeta, args: ({ props }) => ({ project: props.project }) },
    status: { query: ServerStatus, args: () => ({}) },
    changes: {
      query: ProjectChanges,
      args: ({ props }) => ({ project: props.project }),
      restore: false,
    },
  },
  restore: false,
});

const footerRow = <M>(h: Html.H<M>, line: FooterLine | undefined, dot = false) =>
  line === undefined
    ? null
    : h.div
        .class("row", line.warn === true && "warn")
        .attr("title", line.title)
        .children(
          dot && h.span.class("live", line.warn === true && "lost").attr("aria-hidden", "true"),
          line.text,
        );

export const SidebarNoDeps = SidebarDef.make({
  init: () => null,
  update: {
    ClickedSearch: ($) => $.send(Shell, ShellAction.RequestedOpenPalette()),
    ClickedCapture: ($) => $.send(Shell, ShellAction.RequestedOpenCapture({ parent: null })),
    ClickedGraph: ($) => $.send(Shell, ShellAction.RequestedOpenGraph({ id: null })),
    ClickedTheme: ($) => $.send(Shell, ShellAction.RequestedNextTheme()),
    ClickedKeys: ($) => $.send(Shell, ShellAction.RequestedOpenHelp()),
  },
  view: (h) => {
    const { project, view, host, theme } = h.props;
    const { now, narrow, overlay } = h.reads.shell;
    const things = Option.map(AsyncResult.value(h.queries.things), ({ things }) =>
      indexThings(things),
    );
    const status = Option.getOrUndefined(AsyncResult.value(h.queries.status));
    const meta = Option.getOrUndefined(AsyncResult.value(h.queries.meta));
    const sync = Option.getOrUndefined(AsyncResult.value(h.queries.changes));
    const pill = devPill(import.meta.env.DEV, meta?.store);
    const navLink = (name: ViewName) => {
      const info = viewInfo[name];
      const count = Option.getOrUndefined(Option.map(things, (index) => viewCount(name, index)));
      return h.a
        .key(name)
        .class("nav", view === name && "on")
        .attr("href", projectHref(project, name, h.reads.shell.thingId ?? undefined))
        .attr("aria-current", view === name ? "page" : undefined)
        .children(
          LineIcon(h, info.icon),
          info.label,
          count !== undefined &&
            h.span.class("n", name === "needs-you" && count > 0 && "hot").children(String(count)),
        );
    };
    return h.aside
      .class("side")
      .attr("aria-label", "Project")
      .children(
        ProjectSwitcher(h, {
          props: {
            project,
            host,
            compact: false,
            open: overlay._tag === "ProjectSwitcher" && !narrow,
          },
        }),
        h.button
          .class("cmd")
          .on("click", SidebarMessage.ClickedSearch())
          .children(LineIcon(h, icons.search), "Search or jump", h.kbd("⌘K")),
        h.button
          .class("cmd")
          .on("click", SidebarMessage.ClickedCapture())
          .children(LineIcon(h, icons.capture), "Capture", h.kbd("C")),
        h.nav.attr("aria-label", "Views").children(
          h.div.class("navh").children("Queues"),
          views.filter((name) => viewInfo[name].section === "Queues").map(navLink),
          h.div.class("navh").children("Browse"),
          views.filter((name) => viewInfo[name].section === "Browse").map(navLink),
          h.button
            .class("nav")
            .on("click", SidebarMessage.ClickedGraph())
            .children(LineIcon(h, graphIcon), "Graph", h.span.class("n").children(h.kbd("G"))),
        ),
        h.div.class("foot").children(
          footerRow(h, syncLine(sync, now), true),
          footerRow(h, backupLine(projectBackup(status, project), now)),
          h.div
            .class("row")
            .children(
              h.button.on("click", SidebarMessage.ClickedTheme()).children(`Theme: ${theme}`),
              "·",
              h.button.on("click", SidebarMessage.ClickedKeys()).children("Keys"),
            ),
          pill !== undefined &&
            h.div.class("row").children(
              h.span
                .class("pill", pill.live && "real")
                .attr("title", pill.title)
                .children(pill.text),
            ),
        ),
      );
  },
});

export const Sidebar = SidebarNoDeps.pipe(
  Component.provide([ThingList.layer, ProjectMeta.layer, ServerStatus.layer, ProjectChanges.layer]),
);
