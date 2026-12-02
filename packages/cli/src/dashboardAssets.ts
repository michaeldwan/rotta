import { layerDashboardAssets } from "@things/server";
import { Effect, Layer } from "effect";

/**
 * `DashboardAssets` over the dashboard's build, `@things/dashboard/assets`,
 * which `mise run web-build` writes; a compiled things carries the one it was
 * compiled with (scripts/compile.ts). From source with no build
 * there is no module, and no `DashboardAssets`: the API serves and the pages
 * say the dashboard isn't built. A build made while the server runs takes a
 * restart.
 */
export const layerBuiltDashboard = Layer.unwrap(
  Effect.promise(() =>
    import("@things/dashboard/assets").then(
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
