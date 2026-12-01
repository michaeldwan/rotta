#!/usr/bin/env node
// Writes src/prime.generated.ts: the repo's prime/ text, which the Worker
// can't read from disk, as a module wrangler bundles. The text is the CLI's
// own read of prime/ (packages/cli/src/primeFiles.ts), so both hosts key it
// the same way. Every task that builds, typechecks or tests the Worker runs
// this first; the file is ignored by git.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { primeFiles } from "../../cli/src/primeFiles.ts";
import cli from "../../cli/package.json" with { type: "json" };

const out = fileURLToPath(new URL("../src/prime.generated.ts", import.meta.url));
const commit = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: fileURLToPath(new URL("../../../", import.meta.url)),
  encoding: "utf8",
}).trim();
const version = `${cli.version} (${commit})`;
const module = `// Written by scripts/primeModule.ts from prime/; don't edit.\nexport const version = ${JSON.stringify(version)};\nexport const primeFiles: Readonly<Record<string, string>> = ${JSON.stringify(Object.fromEntries(Object.entries(primeFiles).toSorted(([a], [b]) => a.localeCompare(b))), null, 2)};\n`;
// cf dev rebuilds when src/ changes and runs this first: an unchanged module
// isn't rewritten, or every build would start another. It's written whole by
// a rename, since parallel servers (tests/mcp/hosted.ts) build at once and
// one mustn't bundle another's half-written file.
if (!existsSync(out) || readFileSync(out, "utf8") !== module) {
  const partial = `${out}.${process.pid}.tmp`;
  writeFileSync(partial, module);
  renameSync(partial, out);
}
