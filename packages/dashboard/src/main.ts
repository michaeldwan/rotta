import { Router } from "@effect/ui";
import { BrowserHost, BrowserRouter } from "@effect/ui/html";
import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { parseTheme, themeStorageKey } from "#domain/Theme";
import { App } from "./App.ts";
import { AppRoute } from "./routes.ts";

// The entry module provides only platform Layers: the Router over the
// browser's history and the browser's fetch for the HTTP client. The
// components provide their own domain Layers.
//
// The Router leaves focus and scroll alone on a navigation: following a row
// keeps the list where it was and the focus on it.

const storedTheme = (): string | null => {
  try {
    return localStorage.getItem(themeStorageKey);
  } catch {
    return null;
  }
};

const props = Effect.map(Router.props(AppRoute), ({ route }) => ({
  route,
  host: window.location.host,
  initialTheme: parseTheme(storedTheme()),
  initialNow: Date.now(),
}));

const Main = BrowserHost.mount(App, props, document.getElementById("root")!).pipe(
  Layer.provide([
    BrowserRouter.layer({ routes: AppRoute, focus: false, scroll: false }),
    FetchHttpClient.layer,
  ]),
);

Layer.launch(Main).pipe(Effect.runFork);
