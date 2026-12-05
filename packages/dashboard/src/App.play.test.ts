import { Router } from "@effect/ui";
import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing";
import { Locator, TestHost } from "@effect/ui/testing";
import { assert, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { App } from "./App.ts";
import { AppRoute } from "./routes.ts";

// The app as it ships, with its own Layers, over a fake of the server's API.
// The test provides what the entry module does: a Router, here over memory,
// and an HTTP client. In a browser a path resolves against the page's
// address; Node has none, so the fake gives the app's paths an origin.

const at = "2026-12-01T12:00:00Z";

const things = {
  things: [
    {
      id: 1,
      title: "Ship the shell",
      type: "plan",
      status: "open",
      frontier: "reviewable",
      updated_at: at,
    },
    {
      id: 2,
      title: "A stray thought",
      type: "note",
      status: "open",
      frontier: "open",
      updated_at: at,
    },
  ],
};

const detail = (id: number) =>
  things.things.find((thing) => thing.id === id) === undefined
    ? undefined
    : { ...things.things.find((thing) => thing.id === id), body: "", created_at: at };

const responses: Record<string, () => unknown> = {
  "/_/projects": () => ({ projects: [{ project: "things", aliases: [] }] }),
  "/_/status": () => ({ version: "dev", backups: [] }),
  "/things/-/api/meta": () => ({
    project: "things",
    store: { path: "/dev", live: false },
    changes: "poll",
  }),
  "/things/-/api/version": () => ({ data_version: 1 }),
  "/things/-/api/things": () => things,
  "/things/-/api/search": () => ({ items: [], has_more: false }),
};

const ServerFake = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request, url) => {
    const thing = /^\/things\/-\/api\/things\/(\d+)$/.exec(url.pathname);
    const body = thing === null ? responses[url.pathname]?.() : detail(Number(thing[1]));
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        body === undefined
          ? Response.json({ error: "not found" }, { status: 404 })
          : Response.json(body),
      ),
    );
  }).pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl("http://dashboard.test"))),
);

const props = Effect.map(Router.props(AppRoute), ({ route }) => ({
  route,
  host: "dashboard.test",
  initialTheme: "system" as const,
  initialNow: Date.parse(at),
}));

// The sidebar and the phone's tab bar are both in the document; the stylesheet shows one.
const inSidebar = (locator: Locator.Locator) =>
  Locator.inside(HtmlLocator.role("complementary", { name: "Project" }), locator);

const at_ = (url: string) =>
  Layer.mergeAll(Router.memory({ routes: AppRoute, url }), ServerFake).pipe(
    Layer.provideMerge(TestHost.layer()),
  );

it.layer(at_("/things"), { buildPerTest: true })("App as a Play", (it) => {
  it.effect("shows a project in the shell, and opens an overlay the sidebar asks for", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(App, props);
      assert.strictEqual(play.root.head().title, "things");
      yield* play.expect(inSidebar(HtmlLocator.role("link", { name: /^Activity$/ }))).toExist();
      yield* play
        .expect(inSidebar(HtmlLocator.role("link", { name: /^Needs you\s*1$/ })))
        .toExist();
      yield* play.expect(inSidebar(HtmlLocator.role("link", { name: /^Inbox\s*1$/ }))).toExist();
      yield* play
        .expect(
          Locator.inside(
            HtmlLocator.role("region", { name: "work list" }),
            HtmlLocator.role("link", { name: /Ship the shell/ }),
          ),
        )
        .toHaveAttribute("href", "/things/-/1");
      yield* play.expect(Locator.text("Active plans in things")).toExist();
      // The sidebar's Search asks the shell, which opens the palette; Cmd-K closes it.
      yield* play.click(inSidebar(HtmlLocator.role("button", { name: /^Search or jump/ })));
      yield* play.expect(HtmlLocator.role("dialog", { name: "Search or jump" })).toExist();
      yield* play.press("k", { meta: true });
      yield* play.expect(HtmlLocator.role("dialog", { name: "Search or jump" })).toBeAbsent();
    }),
  );
});

it.layer(at_("/things/-/1?view=plans"), { buildPerTest: true })(
  "App as a Play on a thing",
  (it) => {
    it.effect("opens the thing in the page beside the view's list", () =>
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, props);
        yield* play.expect(HtmlLocator.role("heading", { name: "Ship the shell" })).toExist();
        yield* play
          .expect(inSidebar(HtmlLocator.role("link", { name: /^Plans\s*1$/ })))
          .toHaveAttribute("aria-current", "page");
      }),
    );
  },
);

it.layer(at_("/"), { buildPerTest: true })("App as a Play on the projects page", (it) => {
  it.effect("lists the store's projects, each linking to its page", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(App, props);
      assert.strictEqual(play.root.head().title, "Projects · rotta");
      yield* play
        .expect(HtmlLocator.role("link", { name: /^things/ }))
        .toHaveAttribute("href", "/things");
    }),
  );
});
