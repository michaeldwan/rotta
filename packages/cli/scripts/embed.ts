// What a compiled CLI (scripts/compile.ts) carries in place of reading it from
// the checkout at run time: the dashboard's build, the MCP prime text and the
// version, and the environment it was built for.
import { fileURLToPath } from "node:url";
import { primeFiles } from "../src/primeFiles.ts";
import type { Environment } from "../src/environment.ts";
import { formatVersion, type BuildVersion } from "../src/buildVersion.ts";

/** The calls to bun's plugin API these plugins make. */
interface PluginBuild {
  onResolve(options: { filter: RegExp }, callback: () => { path: string }): void;
  onLoad(options: { filter: RegExp }, callback: () => { contents: string; loader: "js" }): void;
}

const cli = fileURLToPath(new URL("../", import.meta.url));
const developmentStore = fileURLToPath(new URL("../../../storage/dev", import.meta.url));

/** A filter matching exactly `path`. */
const exactly = (path: string) => new RegExp(`^${path.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}$`);

/** Replaces the module at `path` with `contents`. */
const replace = (name: string, path: string, contents: string) => ({
  name,
  setup: (build: PluginBuild) => {
    build.onLoad({ filter: exactly(path) }, () => ({ contents, loader: "js" }));
  },
});

/**
 * The plugins that build `dashboardAssets`, the module `mise run web-build`
 * or `mise run dashboard-build` writes, the prime text read now, `build`'s
 * version and `environment` into the CLI.
 */
export const embedPlugins = (options: {
  readonly dashboardAssets: string;
  readonly build: BuildVersion;
  readonly environment: Environment;
}) => [
  {
    // src/dashboardAssets.ts imports a dashboard's build, or goes without one
    // when there is none; a build always carries the one it was given, for
    // either import.
    name: "dashboard-assets",
    setup: (build: PluginBuild) => {
      build.onResolve({ filter: /^@things\/(web|dashboard)\/assets$/ }, () => ({
        path: options.dashboardAssets,
      }));
    },
  },
  // src/primeFiles.ts reads prime/ from disk when it loads.
  replace(
    "prime-files",
    `${cli}src/primeFiles.ts`,
    `export const primeFiles = ${JSON.stringify(primeFiles)};`,
  ),
  // src/version.ts describes the checkout when the CLI starts.
  replace(
    "version",
    `${cli}src/version.ts`,
    `export const version = ${JSON.stringify(formatVersion(options.build))};`,
  ),
  // src/environment.ts says development or test, and finds the development
  // store from its own path.
  replace(
    "environment",
    `${cli}src/environment.ts`,
    `export const environment = ${JSON.stringify(options.environment)};\n` +
      `export const developmentStore = ${JSON.stringify(developmentStore)};`,
  ),
];
