import { layerDashboardAssets } from "@things/server";
import { Effect, Layer } from "effect";

/**
 * `DashboardAssets` over `@things/web/assets`, the module the dashboard's
 * build (`mise run web-build`) writes. Without a build, the server serves
 * the API and the pages ask for a build. Restart the server to load a build.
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
