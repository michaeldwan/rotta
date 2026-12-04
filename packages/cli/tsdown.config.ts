// Builds the published package's `rotta` bin into dist/main.js.
// @rotta/core and @rotta/server are bundled in, so the output imports only
// the package's dependencies and Node's modules (`node:*`), nothing from the
// workspace. src/packed.ts is replaced with the package's version, which
// `rotta --version` prints and which makes the built CLI refuse a push or
// pull without --dir (src/environment.ts).
import { fileURLToPath } from "node:url";
import { defineConfig } from "tsdown";
import cli from "./package.json" with { type: "json" };

const packedModulePath = fileURLToPath(new URL("./src/packed.ts", import.meta.url));

export default defineConfig({
  entry: { main: "src/main.ts" },
  format: "esm",
  platform: "node",
  target: "node24",
  fixedExtension: false,
  outDir: "dist",
  clean: true,
  dts: false,
  deps: {
    neverBundle: [/^node:/],
    // Bundle nothing from node_modules: third-party code stays a dependency.
    onlyBundle: [],
    onlyImport: [
      "effect",
      "@effect/platform-node",
      "@effect/sql-sqlite-node",
      "@modelcontextprotocol/sdk",
      "mustache",
      /^node:/,
    ],
  },
  plugins: [
    {
      name: "rotta-packed-version",
      load: (id) =>
        id === packedModulePath
          ? `export const packedVersion = ${JSON.stringify(cli.version)};\n`
          : undefined,
    },
  ],
});
