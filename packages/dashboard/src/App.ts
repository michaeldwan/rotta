import { Command, Component, Head, Router, Subscription, UiSchema } from "@effect/ui";
import { Html, HtmlHead, HtmlSubscription } from "@effect/ui/html";
import { Toaster, ToasterRelay, ToastProvider } from "@effect/ui-kit";
import { Clock, Duration, Effect, Layer, Schema, Stream } from "effect";
import { AsyncResult } from "effect/reactivity";
import { defaultView } from "#domain/View";
import { nextClaimExpiry } from "#domain/Thing";
import { nextTheme, ThemeChoice, themeStorageKey } from "#domain/Theme";
import { ListProjects } from "#queries/ListProjects";
import { ProjectChanges } from "#queries/ProjectChanges";
import { SendWrite } from "#queries/SendWrite";
import { refusedText, Undo, undoneText, WriteDone, WriteRefused, type Toast } from "#domain/Write";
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
// refetch, so neither the list's scroll nor the selection moves. The version
// is kept for each project visited, so coming back to one that changed
// meanwhile refreshes its cached reads. A claim expires without a new
// version, so the reads are also refreshed when the soonest claim the list
// shows expires.
//
// Writes are the areas' own (#queries/SendWrite), and each reports what
// happened with `RequestedToast`. The root shows it in the one toast (the
// kit's ToastProvider, posted to through its Toaster), keeps its Undo, and
// runs that second write itself, since the area that made the first may be
// gone by the time Undo is pressed. A landed write also becomes the shell's
// `written`, which the list follows to move its selection past what left it.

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
  /**
   * Each visited project's data version as last seen, to tell a new one: on
   * coming back to a project, its cached reads are as of this version.
   */
  versions: Schema.Record(Schema.String, Schema.Number),
  /** When the soonest claim the open project's list shows expires, in ms. */
  claimExpiry: Schema.NullOr(Schema.Number),
  /** The last landed write, numbered, as the shell shares it. */
  written: Schema.NullOr(Schema.Struct({ seq: Schema.Number, ids: Schema.Array(Schema.Number) })),
  /** How many toasts have been posted, to number the next. */
  toasts: Schema.Number,
  /** The toast that shows an Undo, the project it was posted in, and the write it runs. */
  undo: Schema.NullOr(Schema.Struct({ toast: Schema.String, project: Schema.String, undo: Undo })),
});
export type AppModel = typeof AppModel.Type;

export const AppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute },
  RequestedShellAction: { action: ShellAction },
  ChangedNarrow: { narrow: Schema.Boolean },
  TickedClock: { now: Schema.Number },
  TickedProjects: {},
  ChangedVersion: { version: Schema.Number },
  SawClaims: { expiry: Schema.NullOr(Schema.Number) },
  ClaimExpired: { project: Schema.String },
  ResolvedThingRef: { id: Schema.Number },
  ClickedUndo: { toast: Schema.String },
  DismissedToast: { id: Schema.String },
  SucceededSendWrite: { undo: Undo, done: WriteDone },
  FailedSendWrite: { undo: Undo, refused: WriteRefused },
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

/** Refetches the projects list while `/` stays open, so live claims and expiries stay current. */
export const RefreshProjects = Command.make("RefreshProjects", {}, () =>
  ListProjects.invalidate().pipe(Effect.as(Component.noop)),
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

/** Shows a toast, or replaces the one showing: the provider keeps one toast at a time. */
export class PostToast extends Command.Service<PostToast>()("things/PostToast", {
  args: {
    id: Schema.String,
    title: Schema.String,
    type: Schema.String,
    timeout: Schema.Number,
  },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const toaster = yield* Toaster;
      return (toast: {
        readonly id: string;
        readonly title: string;
        readonly type: string;
        readonly timeout: number;
      }) => toaster.add(toast);
    }),
  );
}

/** How long a toast stays: longer for a refusal to read, or an Undo to reach. */
const toastTimeout = (toast: Toast): number =>
  toast.tone === "refused" ? 9000 : toast.undo !== null ? 7000 : 4000;

/** How soon after the last refresh a claim's expiry refreshes again, when the server hadn't yet let it go. */
const expiryGap = Duration.millis(500);

/**
 * The step for a toast: posts it, keeps its Undo with the project open, so
 * the Undo writes there even after another project is opened, and records a
 * landed write as `written`.
 */
const postToast = (model: AppModel, toast: Toast) => {
  const seq = model.toasts + 1;
  const id = `toast-${seq}`;
  const place = placeOf(model.route);
  return {
    model: {
      ...model,
      toasts: seq,
      undo:
        toast.undo === null || place._tag !== "Project"
          ? null
          : { toast: id, project: place.project, undo: toast.undo },
      written:
        toast.tone === "done" && toast.ids.length > 0 ? { seq, ids: toast.ids } : model.written,
    },
    command: PostToast.make({
      id,
      title: toast.text,
      type: toast.tone,
      timeout: toastTimeout(toast),
    }),
  };
};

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
    view: place._tag === "Project" ? place.view : defaultView,
    thingId: place._tag === "Project" ? (place.thingId ?? null) : null,
    overlay: model.overlay,
    narrow: model.narrow,
    now: model.now,
    written: model.written,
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
    list: {
      query: ThingList,
      args: ({ model }) => {
        const place = placeOf(model.route);
        return place._tag === "Project" ? { project: place.project } : undefined;
      },
      restore: false,
      onChange: (result) =>
        AsyncResult.isSuccess(result) && !result.waiting
          ? AppMessage.SawClaims({ expiry: nextClaimExpiry(result.value.things) })
          : undefined,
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
    RequestedOpenMovePicker: ({ things, makeTask }) =>
      $.evolve({ overlay: Overlay.cases.MovePicker.make({ things, makeTask }) }),
    RequestedToast: ({ toast }) => {
      const { model, command } = postToast($.model, toast);
      return $.evolve(model).run(command);
    },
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
      versions: {},
      claimExpiry: null,
      written: null,
      toasts: 0,
      undo: null,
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
        // Another project closes what was open over the last one.
        overlay: sameProject ? $.model.overlay : none,
        claimExpiry: sameProject ? $.model.claimExpiry : null,
        lastProject: project ?? $.model.lastProject,
      });
    },
    RequestedShellAction: requestedShellAction,
    ChangedNarrow: ($, { narrow }) => $.evolve({ narrow }),
    TickedClock: ($, { now }) => $.evolve({ now }),
    TickedProjects: ($) =>
      placeOf($.model.route)._tag === "Projects"
        ? $.run(RefreshProjects.make().pipe(Command.asNoop))
        : $.model,
    ChangedVersion: ($, { version }) => {
      const place = placeOf($.model.route);
      if (place._tag !== "Project") return $.model;
      const last = $.model.versions[place.project];
      if (version === last) return $.model;
      const versions = { ...$.model.versions, [place.project]: version };
      // The first version seen of a project is the one its reads were just fetched at.
      if (last === undefined) return $.evolve({ versions });
      return $.evolve({ versions }).run(
        RefreshProject.make({ project: place.project }).pipe(Command.asNoop),
      );
    },
    SawClaims: ($, { expiry }) => $.evolve({ claimExpiry: expiry }),
    ClaimExpired: ($, { project }) => {
      const place = placeOf($.model.route);
      if (place._tag !== "Project" || place.project !== project) return $.model;
      // The refreshed list sets the next expiry, which starts a new timer.
      return $.evolve({ claimExpiry: null }).run(
        RefreshProject.make({ project }).pipe(Command.asNoop),
      );
    },
    ClickedUndo: ($, { toast }) => {
      const kept = $.model.undo;
      if (kept === null || kept.toast !== toast) return $.model;
      const { undo } = kept;
      return $.evolve({ undo: null }).run(
        SendWrite.make({ project: kept.project, request: undo.write }).pipe(
          Command.match({
            onSuccess: (done) => AppMessage.SucceededSendWrite({ undo, done }),
            onFailure: (refused) => AppMessage.FailedSendWrite({ undo, refused }),
          }),
        ),
      );
    },
    DismissedToast: ($, { id }) =>
      $.model.undo?.toast === id ? $.evolve({ undo: null }) : $.model,
    SucceededSendWrite: ($, { undo, done }) => {
      const { model, command } = postToast($.model, {
        text: undoneText(undo, done),
        tone: "done",
        undo: null,
        ids: [],
      });
      return $.evolve(model).run(command);
    },
    FailedSendWrite: ($, { undo, refused }) => {
      const { model, command } = postToast($.model, {
        text: `Couldn't undo. ${refusedText(undo.write, refused)}`,
        tone: "refused",
        undo: null,
        ids: [],
      });
      return $.evolve(model).run(command);
    },
    ResolvedThingRef: ($, { id }) => {
      const place = placeOf($.model.route);
      if (place._tag !== "Project" || unresolvedRef(place) === undefined) return $.model;
      return $.run(navigate("replace", projectRoute(place.project, place.view, id)));
    },
  },
  subscriptions: ({ model }) => {
    const place = placeOf(model.route);
    return [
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
      place._tag === "Projects" &&
        Subscription.make(
          "ProjectsRefresh",
          Stream.tick("30 seconds").pipe(Stream.as(AppMessage.TickedProjects())),
        ),
      place._tag === "Project" &&
        model.claimExpiry !== null &&
        Subscription.make(
          "ClaimExpiry",
          [place.project, model.claimExpiry] as const,
          ([project, at]) =>
            Stream.fromEffect(
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((now) =>
                  Effect.sleep(Duration.max(Duration.millis(at - now), expiryGap)),
                ),
                Effect.as(AppMessage.ClaimExpired({ project })),
              ),
            ),
        ),
    ];
  },
  head: ($) => {
    const place = placeOf($.model.route);
    return [
      Head.titleTemplate((title) => (title === "rotta" ? title : `${title} · rotta`)),
      HtmlHead.lang("en"),
      Head.title(place._tag === "Project" ? place.project : "rotta"),
    ];
  },
  view: (h, model) =>
    ToastProvider(h, {
      props: { limit: 1 },
      onEmit: { Dismissed: ({ id }) => AppMessage.DismissedToast({ id }) },
      view: (toasts) =>
        h.div.class("root").children(
          ToasterRelay(h, {}),
          Body(h, model),
          toasts.viewport(h.div.class("toasts")).children(
            toasts.toasts.map((toast) =>
              toasts.root({ element: h.div.class("toast"), toast }).children(
                toasts.title({ element: h.span, toast }).children(toast.title),
                model.undo?.toast === toast.id &&
                  toasts
                    .action({ element: h.button, toast })
                    .on("click", AppMessage.ClickedUndo({ toast: toast.id }))
                    .children("Undo"),
                toasts
                  .close({ element: h.button.class("tx"), toast })
                  .attr("aria-label", "Dismiss")
                  .children("×"),
              ),
            ),
          ),
        ),
    }),
});

type AppH = Parameters<Parameters<typeof AppDef.make>[0]["view"]>[0];

/** The shell and what is in it: the projects page, or a project's panes and overlays. */
const Body = (h: AppH, model: AppModel) => {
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
};

/**
 * The root with the Layers it runs itself: its reads, the writes Undo
 * sends, and the Toaster it posts toasts through.
 */
export const App = AppNoDeps.pipe(
  Component.provide([
    ProjectChanges.layer,
    ThingList.layer,
    ThingDetail.layer,
    SendWrite.layer,
    Layer.provideMerge(PostToast.layer, Toaster.layer),
  ]),
);
