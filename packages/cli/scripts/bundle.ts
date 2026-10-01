#!/usr/bin/env node
// Builds the CLI into a directory that runs with no repo checkout:
//
//   node packages/cli/scripts/bundle.ts [--web-dist <dir>] <out dir>
//
//   <out dir>/main.js        the CLI and its dependencies, one ES module
//   <out dir>/package.json   the CLI's name and version
//   <out dir>/prime/         the MCP prime text: prime/*.md, less the Go CLI's cli/
//   <out dir>/web/dist/      the dashboard's build (mise run web-build), or a
//                            copy of the --web-dist directory
//
// Run it as `node <out dir>/main.js`. The code finds the files beside it
// (src/resources.ts). The directory must not exist yet.
import { build } from "esbuild";
import { cpSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const usage = "usage: node packages/cli/scripts/bundle.ts [--web-dist <dir>] <out dir>\n";
const parse = () => {
  try {
    return parseArgs({ options: { "web-dist": { type: "string" } }, allowPositionals: true });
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
const repo = fileURLToPath(new URL("../../../", import.meta.url));
// A stand-in build lets a test bundle without running web-build.
const webDist = resolve(values["web-dist"] ?? join(repo, "web", "dist"));
if (!existsSync(join(webDist, "index.html"))) {
  process.stderr.write(`bundle: ${webDist} has no index.html; run mise run web-build\n`);
  process.exit(1);
}

await build({
  entryPoints: [join(cli, "src", "main.ts")],
  outfile: join(dir, "main.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  define: { THINGS_BUNDLE: "true" },
  // Some dependencies are CommonJS and require Node's builtins (ws requires
  // events); an ES module bundle has no require of its own.
  banner: {
    js: 'import { createRequire as __thingsCreateRequire } from "node:module"; const require = __thingsCreateRequire(import.meta.url);',
  },
  logLevel: "warning",
});

const { name, version } = JSON.parse(readFileSync(join(cli, "package.json"), "utf8")) as {
  readonly name: string;
  readonly version: string;
};
writeFileSync(
  join(dir, "package.json"),
  `${JSON.stringify({ name, version, private: true, type: "module" }, null, 2)}\n`,
);

const prime = join(repo, "prime");
cpSync(prime, join(dir, "prime"), {
  recursive: true,
  filter: (path) =>
    relative(prime, path).split(sep)[0] !== "cli" &&
    (path.endsWith(".md") || statSync(path).isDirectory()),
});
cpSync(webDist, join(dir, "web", "dist"), { recursive: true });
