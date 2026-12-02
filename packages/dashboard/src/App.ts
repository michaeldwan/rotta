import { ListProjects } from "#queries/ListProjects";
import { Component, Mount, UiSchema } from "@effect/ui";
import { Dialog } from "@effect/ui-kit";
import { Html } from "@effect/ui/html";
import { Cause, Effect, Option, Schema, Stream } from "effect";
import { AsyncResult } from "effect/reactivity";

// The dashboard's root. For now it is one screen: the store's projects, read
// from /_/projects through the `ListProjects` query, an About dialog from the
// kit, and a count that a mount draws into its element, as the graph view
// will draw its layout into one.

export const AppMessage = UiSchema.TaggedEnum({
  RequestedOpenAbout: {},
  RequestedCloseAbout: {},
});
export type AppMessage = typeof AppMessage.Type;

export const AppModel = Schema.Struct({ aboutOpen: Schema.Boolean });
export type AppModel = typeof AppModel.Type;

const projectWord = (count: number) => (count === 1 ? "project" : "projects");

/**
 * Writes "N projects" into its element, and again whenever the count
 * changes. It stands in for third-party code that owns a node's contents,
 * such as a graph layout: the view gives it an element with no children.
 */
export const DrawProjectCount = Mount.make(
  "DrawProjectCount",
  { args: { count: Schema.Number } },
  (node: HTMLElement, _args, changes) =>
    Stream.runForEach(changes, ({ count }) =>
      Effect.sync(() => {
        node.textContent = `${count} ${projectWord(count)}`;
      }),
    ).pipe(Effect.as(Component.noop)),
);

const AppDef = Html.component({
  name: "App",
  model: AppModel,
  message: AppMessage,
  queries: { projects: { query: ListProjects, args: () => ({}) } },
});

const aboutDialog = AppDef.fragment((h, model: AppModel) =>
  Dialog(h, {
    key: "about",
    props: { open: model.aboutOpen },
    onEmit: {
      RequestedOpen: () => AppMessage.RequestedOpenAbout(),
      RequestedClose: () => AppMessage.RequestedCloseAbout(),
      Settled: () => undefined,
    },
    view: (dialog) =>
      h.div.children(
        dialog.trigger(h.button.class("about-trigger")).children("About"),
        dialog
          .portal(h.div)
          ?.children(
            dialog.backdrop(h.div.class("dialog-backdrop")),
            dialog
              .viewport(h.div.class("dialog-viewport"))
              .children(
                dialog
                  .popup(h.div.class("dialog-popup"))
                  .children(
                    dialog.title(h.h2).children("About this dashboard"),
                    dialog
                      .description(h.p)
                      .children(
                        "A preview of the things dashboard on Effect UI. The Solid dashboard stays the default until the switch-over.",
                      ),
                    dialog.close(h.button).children("Close"),
                  ),
              ),
          ),
      ),
  }),
);

const appView = AppDef.view((h, model) =>
  h.main.class("app").children(
    h.header.class("app-header").children(h.h1("things"), aboutDialog(h, model)),
    AsyncResult.match(h.queries.projects, {
      onInitial: () => h.p("Loading projects…"),
      onFailure: ({ cause }) =>
        h.p.attr("role", "alert").children(
          `The projects couldn't be loaded: ${Option.match(Cause.findErrorOption(cause), {
            onNone: () => "the dashboard failed.",
            onSome: ({ message }) => message,
          })}`,
        ),
      onSuccess: ({ value: { projects } }) =>
        h.section
          .attr("aria-label", "Projects")
          .children(
            h.p.class("project-count").onMount(DrawProjectCount({ count: projects.length })),
            projects.length === 0
              ? h.p("This store has no projects yet.")
              : h.ul
                  .class("projects")
                  .children(
                    projects.map(({ project, aliases }) =>
                      h.li
                        .key(project)
                        .children(
                          h.a.attr("href", `/${project}/`).children(project),
                          aliases.length > 0 &&
                            h.span.class("aliases").children(` also ${aliases.join(", ")}`),
                        ),
                    ),
                  ),
          ),
    }),
  ),
);

export const AppNoDeps = AppDef.make({
  init: () => ({ aboutOpen: false }),
  update: {
    RequestedOpenAbout: ($) => $.evolve({ aboutOpen: true }),
    RequestedCloseAbout: ($) => $.evolve({ aboutOpen: false }),
  },
  view: appView,
});

/** The root with its domain Layers: the projects query, over the entry module's HTTP client. */
export const App = AppNoDeps.pipe(Component.provide(ListProjects.layer));
