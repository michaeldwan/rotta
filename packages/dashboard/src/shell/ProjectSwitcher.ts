import { ProjectAvatar } from "#components/Project";
import { UpDownIcon } from "#components/Glyph";
import { backupNeedsYou, isQuietProject, matchProjects, projectBackup } from "#domain/Project";
import { timeAgo } from "#domain/Time";
import { ListProjects } from "#queries/ListProjects";
import { ServerStatus } from "#queries/ServerStatus";
import { Component, UiSchema } from "@effect/ui";
import { Popover } from "@effect/ui-kit";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Shell, ShellAction } from "./Shell.ts";

// The project switcher: the project's button at the top of the sidebar, or
// its square at the start of the phone's tab bar, and the popover it opens,
// with a search, each project's counts (the needs-you count, a dot while an
// agent holds something, a mark on a stale backup), All projects, and a note
// that a project comes from an agent's first write.
//
// The shell keeps whether it is open (the ProjectSwitcher overlay), so the P
// key opens it too. App draws one in the sidebar and one in the tab bar;
// `compact` says which, and only the one on screen opens.

export const ProjectSwitcherProps = Schema.Struct({
  project: Schema.String,
  host: Schema.String,
  compact: Schema.Boolean,
  open: Schema.Boolean,
});
export type ProjectSwitcherProps = typeof ProjectSwitcherProps.Type;

export const ProjectSwitcherModel = Schema.Struct({
  query: Schema.String,
  highlight: Schema.Number,
});
export type ProjectSwitcherModel = typeof ProjectSwitcherModel.Type;

export const ProjectSwitcherMessage = UiSchema.TaggedEnum({
  RequestedOpenSwitcher: {},
  RequestedCloseSwitcher: {},
  SettledSwitcher: { open: Schema.Boolean },
  UpdatedQuery: { value: Schema.String },
  PressedKey: { key: Schema.String },
  ClickedProject: { project: Schema.String },
  ClickedAllProjects: {},
});
export type ProjectSwitcherMessage = typeof ProjectSwitcherMessage.Type;

const closed: ProjectSwitcherModel = { query: "", highlight: 0 };

const ProjectSwitcherDef = Html.component({
  name: "ProjectSwitcher",
  props: ProjectSwitcherProps,
  model: ProjectSwitcherModel,
  message: ProjectSwitcherMessage,
  reads: { shell: Shell },
  queries: {
    projects: { query: ListProjects, args: ({ props }) => (props.open ? {} : undefined) },
    status: { query: ServerStatus, args: ({ props }) => (props.open ? {} : undefined) },
  },
  restore: false,
});

export const ProjectSwitcherNoDeps = ProjectSwitcherDef.make({
  init: () => closed,
  update: {
    RequestedOpenSwitcher: ($) => $.send(Shell, ShellAction.RequestedOpenProjectSwitcher()),
    RequestedCloseSwitcher: ($) => $.send(Shell, ShellAction.RequestedCloseOverlay()),
    SettledSwitcher: ($, { open }) => (open ? $.model : closed),
    UpdatedQuery: ($, { value }) => $.evolve({ query: value, highlight: 0 }),
    PressedKey: ($, { key }) => {
      const projects = AsyncResult.value($.queries.projects);
      const matches =
        projects._tag === "Some" ? matchProjects(projects.value.projects, $.model.query) : [];
      if (key === "ArrowDown")
        return $.evolve({ highlight: Math.min($.model.highlight + 1, matches.length - 1) });
      if (key === "ArrowUp") return $.evolve({ highlight: Math.max($.model.highlight - 1, 0) });
      const chosen = matches[$.model.highlight];
      return chosen === undefined
        ? $.model
        : $.send(Shell, ShellAction.RequestedOpenProject({ project: chosen.project }));
    },
    ClickedProject: ($, { project }) =>
      $.send(Shell, ShellAction.RequestedOpenProject({ project })),
    ClickedAllProjects: ($) => $.send(Shell, ShellAction.RequestedOpenProjects()),
  },
  view: (h, model) => {
    const { project, host, compact, open } = h.props;
    const now = h.reads.shell.now;
    return Popover(h, {
      props: { open, side: "bottom", align: "start", sideOffset: 6, collisionPadding: 8 },
      onEmit: {
        RequestedOpen: () => ProjectSwitcherMessage.RequestedOpenSwitcher(),
        RequestedClose: () => ProjectSwitcherMessage.RequestedCloseSwitcher(),
        Settled: ({ open }) => ProjectSwitcherMessage.SettledSwitcher({ open }),
      },
      view: (popover) =>
        h.div.class("switcher").children(
          popover
            .trigger({ element: h.button.class("projbtn", compact && "sm") })
            .attr("title", "Switch project (P)")
            .attr("aria-label", compact ? `${project}: switch project` : undefined)
            .children(
              ProjectAvatar(h, project),
              compact ? null : h.span.children(h.b(project), h.small(host)),
              UpDownIcon(h),
            ),
          popover.portal(h.div)?.children(
            popover.positioner(h.div.class("psw-positioner")).children(
              popover
                .popup(h.div.class("psw"))
                .attr("aria-label", "Switch project")
                .children(
                  h.input
                    .attr("placeholder", "Switch project…")
                    .attr("aria-label", "Project name")
                    .attr("autocomplete", "off")
                    .value(model.query)
                    .on("input", ({ value }) => ProjectSwitcherMessage.UpdatedQuery({ value }))
                    .on(
                      "keydown",
                      ({ key, composing }) =>
                        !composing && (key === "ArrowDown" || key === "ArrowUp" || key === "Enter")
                          ? ProjectSwitcherMessage.PressedKey({ key })
                          : undefined,
                      { preventDefault: true },
                    ),
                  h.div.class("pl2").children(
                    AsyncResult.match(h.queries.projects, {
                      onInitial: () => h.p.class("empty").children("Loading…"),
                      onFailure: () =>
                        h.p
                          .class("empty")
                          .attr("role", "alert")
                          .children("The projects couldn't be loaded."),
                      onSuccess: ({ value }) => {
                        const matches = matchProjects(value.projects, model.query);
                        const status = AsyncResult.value(h.queries.status);
                        if (matches.length === 0)
                          return h.p.class("empty").children(h.b("No project by that name"));
                        const showQuietSplit =
                          model.query.trim() === "" &&
                          matches.some((entry) => !isQuietProject(entry, now)) &&
                          matches.some((entry) => isQuietProject(entry, now));
                        const firstQuiet = showQuietSplit
                          ? matches.findIndex((entry) => isQuietProject(entry, now))
                          : -1;
                        return matches.flatMap((entry, i) => {
                          const current = entry.project === project;
                          const counts = entry.counts;
                          const backup = projectBackup(
                            status._tag === "Some" ? status.value : undefined,
                            entry.project,
                          );
                          const sub = [
                            current
                              ? "current"
                              : entry.updated_at === undefined
                                ? ""
                                : `active ${timeAgo(entry.updated_at, now)}`,
                            entry.aliases.length > 0 ? `also ${entry.aliases.join(", ")}` : "",
                          ]
                            .filter((part) => part !== "")
                            .join(" · ");
                          const reviewable = counts?.reviewable ?? 0;
                          const needsYouCount = counts?.needs_you ?? 0;
                          const row = h.button
                            .key(entry.project)
                            .class("prow", i === model.highlight && "on")
                            .attr("aria-current", current ? "true" : undefined)
                            .on(
                              "click",
                              ProjectSwitcherMessage.ClickedProject({ project: entry.project }),
                            )
                            .children(
                              ProjectAvatar(h, entry.project),
                              h.span.children(h.b(entry.project), sub === "" ? null : h.small(sub)),
                              h.span.class("pbad").children(
                                backupNeedsYou(backup) &&
                                  h.span
                                    .class("warn")
                                    .attr("title", "The backup is stale")
                                    .children("!"),
                                counts !== undefined &&
                                  counts.claimed > 0 &&
                                  h.span
                                    .class("live-cnt")
                                    .attr("title", `${counts.claimed} claimed`)
                                    .children(String(counts.claimed)),
                                needsYouCount > 0 &&
                                  h.span
                                    .class(reviewable > 0 ? "hot" : "soft-you")
                                    .attr("title", `${needsYouCount} need you`)
                                    .children(String(needsYouCount)),
                                current && h.span.attr("aria-hidden", "true").children("✓"),
                              ),
                            );
                          return i === firstQuiet
                            ? [h.div.key("quiet-sep").class("psep").children("Quiet"), row]
                            : [row];
                        });
                      },
                    }),
                  ),
                  h.div
                    .class("pswf")
                    .children(
                      h.button
                        .class("tlink")
                        .on("click", ProjectSwitcherMessage.ClickedAllProjects())
                        .children("All projects"),
                      h.span("An agent’s first write creates a project"),
                    ),
                ),
            ),
          ),
        ),
    });
  },
});

export const ProjectSwitcher = ProjectSwitcherNoDeps.pipe(
  Component.provide([ListProjects.layer, ServerStatus.layer]),
);
