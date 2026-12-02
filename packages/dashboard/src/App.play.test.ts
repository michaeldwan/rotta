import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing";
import { TestHost } from "@effect/ui/testing";
import { it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { App } from "./App.ts";

// The app as it ships, with its own Layers. The test provides what the entry
// module does: an HTTP client, here a fake of the server's /_/projects. In a
// browser a path resolves against the page's address; Node has none, so the
// fake gives the app's paths an origin.
const ServerFake = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request, url) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        url.pathname === "/_/projects"
          ? Response.json({ projects: [{ project: "things", aliases: [] }] })
          : new Response(null, { status: 404 }),
      ),
    ),
  ).pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl("http://dashboard.test"))),
);

const about = HtmlLocator.role("dialog", { name: "About this dashboard" });

it.layer(ServerFake.pipe(Layer.provideMerge(TestHost.layer())), { buildPerTest: true })(
  "App as a Play",
  (it) => {
    it.effect("loads the projects from the server, and opens and closes About", () =>
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, {});
        yield* play
          .expect(HtmlLocator.role("link", { name: "things" }))
          .toHaveAttribute("href", "/things/");
        yield* play.expect(about).toBeAbsent();
        yield* play.click(HtmlLocator.role("button", { name: "About" }));
        yield* play.expect(about).toExist();
        yield* play.click(HtmlLocator.role("button", { name: "Close" }));
        yield* play.expect(about).toBeAbsent();
      }),
    );
  },
);
