import { Command, Component, Head, Router, Subscription, UiSchema } from "@effect/ui";
import { Html, HtmlHead, HtmlSubscription } from "@effect/ui/html";
import { Clock, Effect, Schema, Stream } from "effect";
import { AsyncResult } from "effect/reactivity";
import { nextTheme, ThemeChoice, themeStorageKey } from "#domain/Theme";
import { ListProjects } from "#queries/ListProjects";
import { ProjectChanges } from "#queries/ProjectChanges";
import { ThingDetail } from "#queries/ThingDetail";
import { ThingList } from "#queries/ThingList";
import { Overlay, ShellAction, type ShellValue } from "#shell/Shell";
import { ProjectsPage } from "#shell/ProjectsPage";
import { ShellProvider } from "#shell/ShellProvider";
import { Sidebar } from "#shell/Sidebar";
import { TabBar } from "#shell/TabBar";
import { ListPane } from "./list/ListPane.ts";
import { Overlays } from "./overlays/Overlays.ts";
import { ThingPage } from "./page/ThingPage.ts";
import { AppRoute, type Place, placeOf, projectRoute, projectsHref } from "./routes.ts";

// The dashboard's root: the shell. It holds the route, what is open over the
// page, the theme, whether the layout is narrow and the clock, and shares
// them with every area through `ShellProvider` (#shell/Shell). An area asks
// for a change by sending a `ShellAction`, which arrives here as
// `RequestedShellAction`.
//
// The layout is the mockup's: on a laptop the sidebar, the list pane
// (list/) and the thing page (page/) side by side; under 900px the tab bar
// and the list, with the page covering it while a thing is open. The
// overlays (overlays/) are always mounted, so their keys listen everywhere;
// the graph (graph/) is mounted while it is open, from its own chunk.
//
// Data stays fresh by following the project's data version
// (`ProjectChanges`): each new version invalidates the project's reads
// (`RefreshProject`), whose entries keep their last result while they
// refetch, so neither the list's scroll nor the selection moves.

const AppNavigation = Router.navigable(AppRoute);

/** A navigation to a route, as a silent Command: the new route comes back through the Router subscription. */
const navigate = (step: "push" | "replace", route: AppRoute) =>
  AppRoute.match(route, {
    Projects: () => AppNavigation.Projects[step](),
    Project: ({ params, search }) => AppNavigation.Project[step]({ params, search }),
  }).pipe(Command.asNoop);

const GraphView = Component.lazy("GraphView", () =>
  import("./graph/GraphView.ts").then((module) => module.GraphView),
);

export const AppProps = Schema.Struct({
  route: AppRoute,
  /** The server's host, as the sidebar shows it under the project's name. */
  host: Schema.String,
  /** The theme the page loaded with, from localStorage. */
  initialTheme: ThemeChoice,
  /** The clock when the page loaded, in ms. */
  initialNow: Schema.Number,
});
export type AppProps = typeof AppProps.Type;

export const AppModel = Schema.Struct({
  route: AppRoute,
  overlay: Overlay,
  theme: ThemeChoice,
  narrow: Schema.Boolean,
  now: Schema.Number,
  /** The last project open, for the All projects page's way back. */
  lastProject: Schema.NullOr(Schema.String),
  /** The open project's data version as last seen, to tell a new one. */
  version: Schema.NullOr(Schema.Number),
});
export type AppModel = typeof AppModel.Type;

export const AppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute },
  RequestedShellAction: { action: ShellAction },
  ChangedNarrow: { narrow: Schema.Boolean },
  TickedClock: { now: Schema.Number },
  ChangedVersion: { version: Schema.Number },
  ResolvedThingRef: { id: Schema.Number },
});
export type AppMessage = typeof AppMessage.Type;

/** Sets `data-theme` on the root element for a chosen theme, or removes it for the system's, and keeps the choice. */
export const ApplyTheme = Command.make(
  "ApplyTheme",
  { args: { theme: ThemeChoice } },
  ({ theme }) =>
    Effect.sync(() => {
      const root = document.documentElement;
      if (theme === "system") delete root.dataset["theme"];
      else root.dataset["theme"] = theme;
      try {
        if (theme === "system") localStorage.removeItem(themeStorageKey);
        else localStorage.setItem(themeStorageKey, theme);
      } catch {
        // Storage can be blocked; the choice then lasts as long as the page.
      }
      return Component.noop;
    }),
);

/** Refetches a project's reads after its data changed: its list, any open thing, and the projects' counts. */
export const RefreshProject = Command.make(
  "RefreshProject",
  { args: { project: Schema.String } },
  ({ project }) =>
    Effect.all(
      [ThingList.invalidate({ project }), ThingDetail.invalidate(), ListProjects.invalidate()],
      {
        discard: true,
      },
    ).pipe(Effect.as(Component.noop)),
);

/** The thing segment to resolve: one in the URL that isn't an integer id. */
export const unresolvedRef = (
  place: Place,
): { readonly project: string; readonly ref: string } | undefined =>
  place._tag === "Project" && place.thing !== undefined && place.thingId === undefined
    ? { project: place.project, ref: place.thing }
    : undefined;

const none = Overlay.cases.None.make({});

/** What every area reads from the shell, from the root's Model. */
export const shellValueOf = (model: AppModel): ShellValue => {
  const place = placeOf(model.route);
  return {
    project: place._tag === "Project" ? place.project : null,
    view: place._tag === "Project" ? place.view : "needs-you",
    thingId: place._tag === "Project" ? (place.thingId ?? null) : null,
    overlay: model.overlay,
    narrow: model.narrow,
    now: model.now,
  };
};

const AppDef = Html.component({
  name: "App",
  props: AppProps,
  model: AppModel,
  message: AppMessage,
  queries: {
    changes: {
      query: ProjectChanges,
      args: ({ model }) => {
        const place = placeOf(model.route);
        return place._tag === "Project" ? { project: place.project } : undefined;
      },
      restore: false,
      onChange: (result) => {
        const sync = AsyncResult.value(result);
        return sync._tag === "Some" && sync.value.version !== null
          ? AppMessage.ChangedVersion({ version: sync.value.version })
          : undefined;
      },
    },
    resolved: {
      query: ThingDetail,
      args: ({ model }) => unresolvedRef(placeOf(model.route)),
      onChange: (result) =>
        AsyncResult.isSuccess(result) && !result.waiting
          ? AppMessage.ResolvedThingRef({ id: result.value.id })
          : undefined,
    },
  },
  restore: false,
});

/** The step for a shell action: a navigation, an overlay, or the theme. */
const requestedShellAction = AppDef.update("RequestedShellAction", ($, { action }) => {
  const place = placeOf($.model.route);
  const go = (step: "push" | "replace", route: AppRoute) => $.run(navigate(step, route));
  return ShellAction.match(action, {
    RequestedSelectThing: ({ id }) =>
      place._tag === "Project"
        ? go("replace", projectRoute(place.project, place.view, id))
        : $.model,
    RequestedOpenThing: ({ id }) =>
      place._tag === "Project"
        ? $.evolve({ overlay: none }).run(
            navigate("push", projectRoute(place.project, place.view, id)),
          )
        : $.model,
    RequestedCloseThing: () =>
      place._tag === "Project" ? go("push", projectRoute(place.project, place.view)) : $.model,
    RequestedOpenView: ({ view }) =>
      place._tag === "Project"
        ? go("push", projectRoute(place.project, view, place.thing))
        : $.model,
    RequestedOpenGraph: ({ id }) => $.evolve({ overlay: Overlay.cases.Graph.make({ id }) }),
    RequestedOpenCapture: ({ parent }) =>
      $.evolve({ overlay: Overlay.cases.Capture.make({ parent }) }),
    RequestedOpenMovePicker: ({ ids }) =>
      $.evolve({ overlay: Overlay.cases.MovePicker.make({ ids }) }),
    RequestedOpenPalette: () => $.evolve({ overlay: Overlay.cases.Palette.make({}) }),
    RequestedOpenProjectSwitcher: () =>
      $.evolve({ overlay: Overlay.cases.ProjectSwitcher.make({}) }),
    RequestedOpenHelp: () => $.evolve({ overlay: Overlay.cases.Help.make({}) }),
    RequestedCloseOverlay: () => $.evolve({ overlay: none }),
    RequestedOpenProject: ({ project }) =>
      $.evolve({ overlay: none }).run(navigate("push", projectRoute(project))),
    RequestedOpenProjects: () =>
      $.evolve({ overlay: none }).run(navigate("push", AppRoute.Projects())),
    RequestedNextTheme: () => {
      const theme = nextTheme($.model.theme);
      return $.evolve({ theme }).run(ApplyTheme.make({ theme }).pipe(Command.asNoop));
    },
  });
});

export const AppNoDeps = AppDef.make({
  init: ($) => {
    const place = placeOf($.props.route);
    return {
      route: $.props.route,
      overlay: none,
      theme: $.props.initialTheme,
      narrow: false,
      now: $.props.initialNow,
      lastProject: place._tag === "Project" ? place.project : null,
      version: null,
    };
  },
  update: {
    ChangedRoute: ($, { route }) => {
      const before = placeOf($.model.route);
      const after = placeOf(route);
      const project = after._tag === "Project" ? after.project : null;
      const sameProject = before._tag === "Project" && before.project === project;
      return $.evolve({
        route,
        // Another project closes what was open over the last one and forgets its version.
        overlay: sameProject ? $.model.overlay : none,
        version: sameProject ? $.model.version : null,
        lastProject: project ?? $.model.lastProject,
      });
    },
    RequestedShellAction: requestedShellAction,
    ChangedNarrow: ($, { narrow }) => $.evolve({ narrow }),
    TickedClock: ($, { now }) => $.evolve({ now }),
    ChangedVersion: ($, { version }) => {
      const place = placeOf($.model.route);
      if (version === $.model.version) return $.model;
      // The first version seen is the one the reads were just fetched at.
      if ($.model.version === null || place._tag !== "Project") return $.evolve({ version });
      return $.evolve({ version }).run(
        RefreshProject.make({ project: place.project }).pipe(Command.asNoop),
      );
    },
    ResolvedThingRef: ($, { id }) => {
      const place = placeOf($.model.route);
      if (place._tag !== "Project" || unresolvedRef(place) === undefined) return $.model;
      return $.run(navigate("replace", projectRoute(place.project, place.view, id)));
    },
  },
  subscriptions: ({ model }) => [
    Router.subscription(AppRoute, model.route, (route) => AppMessage.ChangedRoute({ route })),
    HtmlSubscription.onMediaQuery("(max-width: 900px)", (narrow) =>
      AppMessage.ChangedNarrow({ narrow }),
    ),
    Subscription.make(
      "Clock",
      Stream.tick("1 minute").pipe(
        Stream.mapEffect(() => Clock.currentTimeMillis),
        Stream.map((now) => AppMessage.TickedClock({ now })),
      ),
    ),
  ],
  head: ($) => {
    const place = placeOf($.model.route);
    return [
      Head.titleTemplate((title) => (title === "things" ? title : `${title} · things`)),
      HtmlHead.lang("en"),
      Head.title(place._tag === "Project" ? place.project : "things"),
    ];
  },
  view: (h, model) => {
    const place = placeOf(model.route);
    return ShellProvider(h, {
      props: shellValueOf(model),
      onEmit: { RequestedAction: ({ action }) => AppMessage.RequestedShellAction({ action }) },
      view: () => {
        if (place._tag === "Projects")
          return h.div.children(
            ProjectsPage(h, { props: { host: h.props.host, from: model.lastProject } }),
            Overlays(h, { props: { project: null, overlay: model.overlay } }),
          );
        if (place._tag === "NotFound")
          return h.main
            .class("ppage")
            .children(
              h.div
                .class("pin")
                .children(
                  h.h1("Nothing here"),
                  h.p.class("lede").children(`No project page is at ${place.path}.`),
                  h.a.class("btn").attr("href", projectsHref()).children("All projects"),
                ),
            );
        const { project, view } = place;
        const ref = unresolvedRef(place);
        const unknownRef = ref !== undefined && AsyncResult.isFailure(h.queries.resolved);
        return h.div.class("app", model.narrow && place.thing !== undefined && "detail").children(
          TabBar(h, { key: project, props: { project, view, host: h.props.host } }),
          Sidebar(h, {
            key: project,
            props: { project, view, host: h.props.host, theme: model.theme },
          }),
          ListPane(h, { key: project, props: { project, view, overlay: model.overlay } }),
          unknownRef
            ? h.main
                .class("doc")
                .children(
                  h.div
                    .class("none")
                    .attr("role", "alert")
                    .children(`No thing in ${project} has the id ${ref.ref}.`),
                )
            : ThingPage(h, {
                key: project,
                props: { project, thingId: place.thingId ?? null, overlay: model.overlay },
              }),
          Overlays(h, { props: { project, overlay: model.overlay } }),
          model.overlay._tag === "Graph" &&
            GraphView(h, {
              key: project,
              props: { project, id: model.overlay.id, overlay: model.overlay },
              fallback: (result) =>
                h.div
                  .class("mapfull")
                  .children(
                    h.p
                      .class("none")
                      .children(
                        result._tag === "Failure" ? "The graph couldn't be loaded." : "Loading…",
                      ),
                  ),
            }),
        );
      },
    });
  },
});

/** The root with the Layers of the reads it runs itself. */
export const App = AppNoDeps.pipe(Component.provide([ProjectChanges.layer, ThingDetail.layer]));
