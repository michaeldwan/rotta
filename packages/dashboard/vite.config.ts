import { DevToolsVite } from "@effect/ui-devtools/node";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { writeAssetsModule } from "./scripts/assetsModule.ts";

// The build goes to dist/site, then into dist/assets.js, the module that
// `@things/dashboard/assets` names: each built file's bytes by its path.
// `things serve` serves it (packages/cli/src/dashboardAssets.ts), as do the
// compiled executable and the Worker: index.html for every page, and the
// assets under /_/assets/, in the `_` segment the server keeps for itself.
//
// In dev, vite serves the app and proxies the server's own routes — /_/ (the
// project list, the version) and each project's API at /<project>/-/api — to a
// running server on THINGS_WEB_PORT or 8787, where `mise run web-dev` runs the
// Worker under cf dev. The API proxy carries WebSocket upgrades too: without
// `ws`, the page's change socket never opens and the page stops updating, with
// no error. Effect UI's DevTools plugin, which applies to `vite dev`
// only, redraws a component edit in place, or reloads the page and restores
// each instance's Model and query results, and mounts its message-log
// overlay. Its MCP server takes port 4774; when another dev server holds that,
// it warns and runs without one.
const apiPort = process.env["THINGS_WEB_PORT"] ?? "8787";
const target = `http://127.0.0.1:${apiPort}`;

const site = fileURLToPath(new URL("dist/site", import.meta.url));
const assetsModule = fileURLToPath(new URL("dist/assets.js", import.meta.url));

export default defineConfig({
  plugins: [
    DevToolsVite.plugin(),
    {
      name: "things-assets-module",
      apply: "build",
      writeBundle: ({ dir }) => writeAssetsModule(dir ?? site, assetsModule),
    },
  ],
  build: {
    outDir: site,
    emptyOutDir: true,
    assetsDir: "_/assets",
  },
  server: {
    proxy: {
      "/_/": target,
      "^/.+/-/api(/|$)": { target, ws: true },
    },
  },
});
