import { defineConfig } from "vite";
import solid from "vite-plugin-solid";

// Build output goes to dist/. web/ is itself a Go package (package webassets)
// that embeds this dist/ in place via go:embed; internal/web imports it.
// In dev, /api is proxied to a running `things web`. The default is 7718 — the
// port bin/things-dev binds — so `mise run web-dev` and the dev API server line
// up with no exported variable. THINGS_WEB_PORT overrides both halves at once —
// needed if you run vite yourself against some other server, e.g. the release
// binary's `things web`, which defaults to 7717.
const apiPort = process.env.THINGS_WEB_PORT ?? "7718";

export default defineConfig({
  plugins: [solid()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
  server: {
    proxy: {
      "/api": `http://127.0.0.1:${apiPort}`,
    },
  },
});
