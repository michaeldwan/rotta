import { layerDashboardAssets } from "@things/server";
import { Effect, Layer } from "effect";

/**
 * The dashboard's build: the Solid dashboard's (`@things/web/assets`, which
 * `mise run web-build` writes), or with `THINGS_DASHBOARD=effect` the Effect
 * UI dashboard's (`@things/dashboard/assets`, which `mise run dashboard-build`
 * writes), until the Effect UI one replaces the Solid one. A compiled things
 * carries the one it was compiled with (scripts/compile.ts), and the variable
 * doesn't change it.
 */
const importBuild = () =>
  process.env["THINGS_DASHBOARD"]?.trim() === "effect"
    ? import("@things/dashboard/assets")
    : import("@things/web/assets");

/**
 * `DashboardAssets` over the dashboard's build. From source with no build
 * there is no module, and no `DashboardAssets`: the API serves and the pages
 * say the dashboard isn't built. A build made while the server runs takes a
 * restart.
 */
export const layerBuiltDashboard = Layer.unwrap(
  Effect.promise(() =>
    importBuild().then(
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
