#!/usr/bin/env node
// Writes src/prime.generated.ts: the repo's prime/ text, which the Worker
// can't read from disk, as a module wrangler bundles: every `.md` under
// prime/, keyed by its path there. Every task that builds, typechecks or
// tests the Worker runs this first; the file is ignored by git.
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describeBuild } from "../../cli/src/buildVersion.ts";
import cli from "../../cli/package.json" with { type: "json" };

const prime = fileURLToPath(new URL("../../../prime/", import.meta.url));
const primeFiles = Object.fromEntries(
  readdirSync(prime, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => join(entry.parentPath, entry.name))
    .map((path) => [relative(prime, path), readFileSync(path, "utf8")]),
);
const out = fileURLToPath(new URL("../src/prime.generated.ts", import.meta.url));
const checkout = fileURLToPath(new URL("../../../", import.meta.url));
const { commit } = describeBuild(checkout, { release: false });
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
