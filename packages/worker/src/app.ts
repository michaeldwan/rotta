// What the Worker's two Durable Objects share to serve @things/server's app:
// each project's object for its project, and the Directory object for what
// isn't one project's.
import { ConfigFile } from "@things/core";
import {
  type AppOptions,
  Identity,
  layerApp,
  layerDashboardAssets,
  PrimeText,
  type Store,
  StoreError,
} from "@things/server";
import { files } from "@things/web/assets";
import { Effect, Layer, Schema } from "effect";
import { HttpRouter } from "effect/http";
import type { Env } from "./env.ts";
import { primeFiles } from "./prime.generated.ts";

/** The header the Worker names the request's user in. */
export const userHeader = "x-things-user";

/** A JSON response no cache keeps. */
export const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

/** A refusal in the shape every route answers with: `{error, code, detail?}`. */
export const failure = (status: number, code: string, error: string, detail?: unknown) =>
  json({ error, code, ...(detail === undefined ? {} : { detail }) }, status);

/** The software version the hosted server reports. */
export const version = "hosted";

const decodeConfig = Schema.decodeUnknownSync(Schema.fromJsonString(ConfigFile));

/** The store's config from THINGS_CONFIG; a missing or empty one is `{}`. */
export const readConfig = (env: Env) =>
  Effect.try({
    try: () => decodeConfig(env.THINGS_CONFIG?.trim() || "{}"),
    catch: (cause) => new StoreError({ message: `parse THINGS_CONFIG: ${String(cause)}`, cause }),
  });

/** A request's user: the one the Worker names in each request it forwards (`X-Things-User`). */
const layerIdentity = Layer.succeed(
  Identity,
  Identity.of({ user: (request) => Effect.succeed(request.headers[userHeader]) }),
);

/**
 * The app's fetch handler over `store`. Built in a Durable Object and kept
 * for its life: a stateless Worker can't keep one across requests, since the
 * fibers it starts belong to the request that built it.
 */
export const appHandler = (store: Layer.Layer<Store, StoreError>, options: AppOptions) =>
  HttpRouter.toWebHandler(
    layerApp(options).pipe(
      Layer.provide(
        Layer.mergeAll(
          store,
          Layer.succeed(PrimeText, primeFiles),
          layerDashboardAssets(files),
          layerIdentity,
        ),
      ),
    ),
    { disableLogger: true },
  ).handler;
