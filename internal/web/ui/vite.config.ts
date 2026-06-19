import { defineConfig } from "vite";
import solid from "vite-plugin-solid";

// Build output goes to dist/, the directory internal/web embeds via go:embed.
// In dev, /api is proxied to a running `things web` (its port is printed on
// startup; override with THINGS_WEB_PORT).
const apiPort = process.env.THINGS_WEB_PORT ?? "0";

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
