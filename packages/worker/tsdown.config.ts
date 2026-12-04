// Builds the published package into dist/: the `.`, `./access` and `./config`
// entries with their type declarations. @rotta/core, @rotta/server, the
// dashboard's assets module and the prime text are bundled in, so the output
// imports only the package's dependencies and peer, the runtime's modules
// (`cloudflare:*`, `node:*`) and nothing from the workspace. The prime module
// reports the package's version rather than a checkout's commit.
import { dirname, resolve } from "node:path";
import { defineConfig } from "tsdown";
import { primeModule, primeModulePath, releaseVersion } from "./scripts/primeModule.ts";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    access: "src/access.ts",
    config: "src/config.ts",
  },
  format: "esm",
  platform: "neutral",
  target: "es2024",
  fixedExtension: false,
  outDir: "dist",
  clean: true,
  tsconfig: "tsconfig.build.json",
  dts: true,
  deps: {
    neverBundle: [/^cloudflare:/, /^node:/],
    // Bundle nothing from node_modules: third-party code stays a dependency.
    onlyBundle: [],
    onlyImport: ["effect", "@effect/sql-sqlite-do", "mustache", "cf", /^cloudflare:/, /^node:/],
  },
  plugins: [
    {
      name: "rotta-release-prime",
      // The module is ignored by git, so a fresh checkout may not have it yet.
      resolveId: (source, importer) =>
        importer !== undefined && resolve(dirname(importer), source) === primeModulePath
          ? primeModulePath
          : undefined,
      load: (id) => (id === primeModulePath ? primeModule(releaseVersion) : undefined),
    },
  ],
});
