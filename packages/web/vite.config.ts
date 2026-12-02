import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import solid from "vite-plugin-solid";
import { writeAssetsModule } from "@things/dashboard/assets-module";

// The build goes to dist/site, then into dist/assets.js, the module that
// `@things/web/assets` names: each built file's bytes by its path. `things
// serve` serves from that module (packages/cli dashboardAssets.ts): index.html
// for every page, and the assets under /_/assets/, in the `_` segment the
// server keeps for itself so no asset path can be read as a project's path.
//
// In dev, vite serves the SPA and proxies the server's own routes — /_/ (the
// project list, the version) and each project's API at /<project>/-/api — to a
// running `things serve`. The default is 7719, the port `mise run serve-dev` binds, so
// `mise run web-dev` and the dev server line up with no exported variable.
// THINGS_WEB_PORT overrides it: `mise run web-live` points it at the live server.
const apiPort = process.env.THINGS_WEB_PORT ?? "7719";
const target = `http://127.0.0.1:${apiPort}`;

const site = fileURLToPath(new URL("dist/site", import.meta.url));
const assetsModule = fileURLToPath(new URL("dist/assets.js", import.meta.url));

export default defineConfig({
  plugins: [
    solid(),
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
      "^/.+/-/api(/|$)": target,
    },
  },
});
