import { DashboardAssets } from "@things/server";
import { Effect, Layer, Option } from "effect";

/** `DashboardAssets` over a build's files, each one's bytes by its path in the build. */
export const layerDashboardAssets = (files: ReadonlyMap<string, Uint8Array>) =>
  Layer.succeed(
    DashboardAssets,
    DashboardAssets.of({ read: (path) => Effect.succeed(Option.fromNullishOr(files.get(path))) }),
  );

/**
 * `DashboardAssets` over `@things/web/assets`, the module the dashboard's
 * build (`mise run web-build`) writes, which the bundle carries inside
 * `main.js`. From source with no build there is no module, and no
 * `DashboardAssets`: the API serves and the pages say the dashboard isn't
 * built. A build made while the server runs takes a restart.
 */
export const layerBuiltDashboard = Layer.unwrap(
  Effect.promise(() =>
    import("@things/web/assets").then(
      ({ files }) => layerDashboardAssets(files),
      (error: unknown) => {
        const { code, url } = error as { code?: unknown; url?: unknown };
        if (
          code === "ERR_MODULE_NOT_FOUND" &&
          typeof url === "string" &&
          url.endsWith("/dist/assets.js")
        ) {
          return Layer.empty;
        }
        throw error;
      },
    ),
  ),
);
