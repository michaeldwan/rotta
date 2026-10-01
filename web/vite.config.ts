import { defineConfig } from "vite";
import solid from "vite-plugin-solid";

// Build output goes to dist/, which `things serve` serves (packages/cli
// dashboardAssets.ts): index.html for every page, and the assets under /_/assets/,
// in the `_` segment the server keeps for itself so no asset path can be read as
// an /<owner>/<project> route.
//
// In dev, vite serves the SPA and proxies the server's own routes — /_/ (the
// project list, the version), and each project's /api and /mcp — to a running
// `things serve`. The default is 7719, the port `mise run serve-dev` binds, so
// `mise run web-dev` and the dev server line up with no exported variable.
// THINGS_WEB_PORT overrides it: `mise run web-live` points it at the live server.
const apiPort = process.env.THINGS_WEB_PORT ?? "7719";
const target = `http://127.0.0.1:${apiPort}`;

export default defineConfig({
  plugins: [solid()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    assetsDir: "_/assets",
  },
  server: {
    proxy: {
      "/_/": target,
      "^/[^/]+/[^/]+/(api|mcp)(/|$)": target,
    },
  },
});
