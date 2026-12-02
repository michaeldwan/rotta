import { BrowserHost } from "@effect/ui/html";
import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { App } from "./App.ts";

// The entry module provides only platform Layers: the browser's fetch for the
// HTTP client. The components provide their own domain Layers.
const Main = BrowserHost.mount(App, {}, document.getElementById("root")!).pipe(
  Layer.provide(FetchHttpClient.layer),
);

Layer.launch(Main).pipe(Effect.runFork);
