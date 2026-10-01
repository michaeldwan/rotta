#!/usr/bin/env node
// Seeds a dev store from a Go store's newest backup, one `things import` per
// project in the Go store's config.json `projects`:
//
//   node packages/cli/scripts/seed-dev.ts <dev store> <Go store>
//
// Reads the backup read-only and writes only under <dev store>. Writes
// <dev store>/seeded-from, the backup's path, once every project has
// imported; a store that has it is left alone. A run that fails partway leaves
// no seeded-from, so the next one imports again, and an import skips the
// things a project already holds.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const fail = (message: string): never => {
  process.stderr.write(`mise run data:seed: ${message}\n`);
  process.exit(1);
};

const [store, live] = process.argv.slice(2);
if (store === undefined || live === undefined) {
  fail("usage: node packages/cli/scripts/seed-dev.ts <dev store> <Go store>");
}
const marker = join(store!, "seeded-from");
if (existsSync(marker)) process.exit(0);

const backups = join(live!, "backups");
const backup = (existsSync(backups) ? readdirSync(backups) : [])
  .filter((name) => /^things-\d{8}T\d{6}Z-[a-z]+\.db$/.test(name))
  .toSorted()
  .at(-1);
if (backup === undefined) fail(`no Go backup (things-<time>-<reason>.db) in ${backups}`);
const config = join(live!, "config.json");
if (!existsSync(config)) fail(`no Go store config at ${config}`);
const projects = Object.entries(
  (JSON.parse(readFileSync(config, "utf8")) as { projects?: Record<string, Array<string>> })
    .projects ?? {},
);
if (projects.length === 0) fail(`${config} names no projects`);

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const path = join(backups, backup!);
for (const [project, scopes] of projects) {
  const args = [main, "import", "--dir", store!];
  for (const scope of scopes) args.push("--scope", scope);
  args.push(project, path);
  const output = execFileSync(process.execPath, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 64 * 1024 * 1024,
  });
  const { things, edges } = JSON.parse(output.split("\n")[0]!) as {
    things: number;
    edges: number;
  };
  process.stdout.write(`${project}: ${things} things, ${edges} edges\n`);
}
writeFileSync(marker, `${path}\n`);
process.stdout.write(`seeded ${store} from ${path}\n`);
