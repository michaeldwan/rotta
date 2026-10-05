#!/usr/bin/env node
// Makes <dir> a directory `cf dev` serves this Worker from, with local state
// and variables of its own:
//
//   node packages/worker/scripts/devProject.ts <dir> [--inspector-port <port>] [NAME=value ...]
//
// `cf dev` passes wrangler only --port, --host, --mode and --local, and
// wrangler keeps the Worker's local state in .wrangler/state and reads its
// variables from .dev.vars, both beside cloudflare.config.ts. So a server that
// needs its own (each test file's in tests/mcp/hosted.ts, worker-demo's) runs
// in a directory like this one: its cloudflare.config.ts and wrangler.config.ts
// are packages/worker's, its src/ and node_modules/ link to packages/worker's,
// and its .dev.vars holds the given variables, which replace the config's
// values of the same names. `cf dev --port <port>` run in <dir> serves it.
// <dir> is created when missing, and these files replace any already there.
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const worker = fileURLToPath(new URL("..", import.meta.url));

/** A `.dev.vars` line, the value quoted so dotenv reads it back unchanged. */
const devVar = (name: string, value: string) => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`not a variable name: ${name}`);
  // Single quotes and backticks keep everything between them; double quotes
  // turn `\n` into a newline, so they're the last choice.
  const quote = ["'", "`", '"'].find((mark) => !value.includes(mark) && !value.includes("\n"));
  if (quote === undefined) throw new Error(`${name}'s value can't be written to .dev.vars`);
  return `${name}=${quote}${value}${quote}\n`;
};

const [dir, ...rest] = process.argv.slice(2);
let inspectorPort: number | undefined;
const vars: Array<[string, string]> = [];
for (let i = 0; i < rest.length; i++) {
  const arg = rest[i]!;
  if (arg === "--inspector-port") {
    inspectorPort = Number(rest[++i]);
    if (!Number.isInteger(inspectorPort)) throw new Error("--inspector-port takes a port");
    continue;
  }
  const at = arg.indexOf("=");
  if (at < 1) throw new Error(`expected NAME=value, got ${JSON.stringify(arg)}`);
  vars.push([arg.slice(0, at), arg.slice(at + 1)]);
}
if (dir === undefined) {
  process.stderr.write(
    "usage: node packages/worker/scripts/devProject.ts <dir> [--inspector-port <port>] [NAME=value ...]\n",
  );
  process.exit(2);
}

const root = resolve(dir);
await mkdir(root, { recursive: true });
for (const link of ["src", "node_modules"]) {
  await rm(join(root, link), { force: true, recursive: true });
  await symlink(join(worker, link), join(root, link));
}
await writeFile(
  join(root, "package.json"),
  // cf finds the dev server to run (wrangler) among the dependencies.
  `${JSON.stringify({ private: true, type: "module", devDependencies: { wrangler: "*" } }, null, 2)}\n`,
);
await writeFile(
  join(root, "cloudflare.config.ts"),
  `export { default } from ${JSON.stringify(join(worker, "cloudflare.config.ts"))};\n`,
);
// The build runs in packages/worker, where its command's script is.
await writeFile(
  join(root, "wrangler.config.ts"),
  `import config from ${JSON.stringify(join(worker, "wrangler.config.ts"))};

export default {
  ...config,
  build: { ...config.build, cwd: ${JSON.stringify(worker)} },
  dev: ${JSON.stringify(inspectorPort === undefined ? {} : { inspectorPort })},
};
`,
);
await writeFile(join(root, ".dev.vars"), vars.map(([name, value]) => devVar(name, value)).join(""));
