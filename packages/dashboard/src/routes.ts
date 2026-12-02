import { Route } from "@effect/ui";
import { Effect, Schema } from "effect";
import { parseProjectPath, parseThingId, projectRest } from "#domain/Location";
import { defaultView, ViewName } from "#domain/View";

// The app's URLs. Build them with these helpers or the union's `href`, never
// by hand.
//
//   /                          the All projects page
//   /<project>/                a project, on the Needs you view
//   /<project>/?view=inbox     a project on another view
//   /<project>/-/<id>          a thing in a project, beside the view's list
//
// A project name may hold slashes, and a route template can't take a
// parameter of several segments followed by more path, so every path under
// a project is the catch-all route `Project`, whose `*` param is the path
// after the first `/` (`things/-/12`), read by `parseProjectPath`. The thing
// segment is kept raw: an imported thing's old 16-character id, or a unique
// prefix of it, stays in the URL until the app resolves it (App.ts).
//
// The view is a search param, so following a row keeps the list where it was.
// Its default is left out of the URL, and a value that isn't a view reads as
// the default.

export const AppRoute = Route.union({
  Projects: Route.make("/"),
  Project: Route.make("/*", {
    search: { view: ViewName.pipe(Schema.withDecodingDefaultKey(Effect.succeed(defaultView))) },
  }),
});
export type AppRoute = typeof AppRoute.Type;

/** What a route shows. */
export type Place =
  | { readonly _tag: "Projects" }
  | {
      readonly _tag: "Project";
      readonly project: string;
      readonly view: ViewName;
      /** The thing segment as the URL has it. */
      readonly thing: string | undefined;
      /** Its integer id, when the segment is one. */
      readonly thingId: number | undefined;
    }
  | { readonly _tag: "NotFound"; readonly path: string };

export const placeOf = (route: AppRoute): Place =>
  AppRoute.match(route, {
    Projects: (): Place => ({ _tag: "Projects" }),
    Project: (route): Place => {
      const location = parseProjectPath(route.params["*"]);
      return location === undefined
        ? { _tag: "NotFound", path: `/${route.params["*"]}` }
        : {
            _tag: "Project",
            project: location.project,
            view: route.search.view,
            thing: location.thing,
            thingId: parseThingId(location.thing),
          };
    },
  });

/** A project's route on a view, with a thing open when `thing` is given. */
export const projectRoute = (
  project: string,
  view: ViewName = defaultView,
  thing?: number | string,
): AppRoute => AppRoute.Project({ params: { "*": projectRest(project, thing) }, search: { view } });

/** A link to a project on a view, with a thing open when `thing` is given. */
export const projectHref = (
  project: string,
  view: ViewName = defaultView,
  thing?: number | string,
): string => AppRoute.print(projectRoute(project, view, thing));

/** A link to the All projects page. */
export const projectsHref = (): string => AppRoute.Projects.href();
