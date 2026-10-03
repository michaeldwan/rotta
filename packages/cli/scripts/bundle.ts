#!/usr/bin/env node
// Builds the CLI into a directory that runs with no repo checkout:
//
//   node packages/cli/scripts/bundle.ts [--web-assets <module>] <out dir>
//
// <out dir>/main.js is the CLI and its dependencies, one ES module, with its
// version, the MCP prime text and the dashboard's build in it. The dashboard is
// `@things/web/assets`, the module mise run web-build writes, or the
// --web-assets module in its place. Run it as `node <out dir>/main.js`. The
// directory must not exist yet.
import { build } from "esbuild";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { primeFiles } from "../src/primeFiles.ts";

const usage = "usage: node packages/cli/scripts/bundle.ts [--web-assets <module>] <out dir>\n";
const parse = () => {
  try {
    return parseArgs({ options: { "web-assets": { type: "string" } }, allowPositionals: true });
  } catch {
    process.stderr.write(usage);
    process.exit(2);
  }
};
const { values, positionals } = parse();
const [out, ...extra] = positionals;
if (out === undefined || extra.length > 0) {
  process.stderr.write(usage);
  process.exit(2);
}
const dir = resolve(out);
if (existsSync(dir)) {
  process.stderr.write(`bundle: ${dir} already exists\n`);
  process.exit(1);
}

const cli = fileURLToPath(new URL("../", import.meta.url));
// A stand-in module lets a test bundle without running web-build.
const webAssets = resolve(
  values["web-assets"] ?? fileURLToPath(new URL("../../web/dist/assets.js", import.meta.url)),
);
if (!existsSync(webAssets)) {
  process.stderr.write(`bundle: ${webAssets} doesn't exist; run mise run web-build\n`);
  process.exit(1);
}

await build({
  entryPoints: [join(cli, "src", "main.ts")],
  outfile: join(dir, "main.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  // Some dependencies are CommonJS and require Node's builtins (ws requires
  // events); an ES module bundle has no require of its own. The first line
  // marks the file as this script's output, which scripts/install-cli checks
  // before it replaces an earlier install.
  banner: {
    js: `// things CLI, built by packages/cli/scripts/bundle.ts
import { createRequire as __thingsCreateRequire } from "node:module"; const require = __thingsCreateRequire(import.meta.url);`,
  },
  plugins: [
    {
      // src/dashboardAssets.ts imports the dashboard's build, or goes without
      // one when there is none; the bundle always carries it.
      name: "web-assets",
      setup: (build) => {
        build.onResolve({ filter: /^@things\/web\/assets$/ }, () => ({ path: webAssets }));
      },
    },
    {
      // src/primeFiles.ts reads prime/ from disk when it loads; the bundle
      // carries the text it read here instead.
      name: "prime-files",
      setup: (build) => {
        const primeFilesPath = join(cli, "src", "primeFiles.ts");
        build.onLoad({ filter: /[\\/]primeFiles\.ts$/ }, (args) =>
          args.path === primeFilesPath
            ? { contents: `export const primeFiles = ${JSON.stringify(primeFiles)};`, loader: "js" }
            : undefined,
        );
      },
    },
  ],
  logLevel: "warning",
});
