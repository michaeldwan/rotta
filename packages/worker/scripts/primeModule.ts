#!/usr/bin/env node
// Writes src/prime.generated.ts: the repo's prime/ text, which the Worker
// can't read from disk, as a module wrangler bundles: every `.md` under
// prime/, keyed by its path there, and the version the Worker reports at
// /_/version. Every task that builds, typechecks or tests the Worker runs
// this first; the file is ignored by git. The package build (tsdown.config.ts)
// embeds the same module with the release version instead.
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { describeBuild } from "../../cli/src/buildVersion.ts";
import { layerServices } from "../../cli/src/platform.ts";
import worker from "../package.json" with { type: "json" };

const checkout = fileURLToPath(new URL("../../../", import.meta.url));

/** The package's version, which a published Worker reports. */
export const releaseVersion = worker.version;

/** What a Worker built from this checkout reports: the package's version and the commit. */
export const checkoutVersion = async (): Promise<string> => {
  const build = await Effect.runPromise(
    describeBuild(checkout, { release: false }).pipe(Effect.provide(layerServices)),
  );
  return `${worker.version} (${build.commit})`;
};

/** The text of src/prime.generated.ts, reporting `version`. */
export const primeModule = (version: string): string => {
  const prime = join(checkout, "prime");
  const primeFiles = readdirSync(prime, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => join(entry.parentPath, entry.name))
    .map((path) => [relative(prime, path), readFileSync(path, "utf8")] as const)
    .toSorted(([a], [b]) => a.localeCompare(b));
  return `// Written by scripts/primeModule.ts from prime/; don't edit.\nexport const version = ${JSON.stringify(version)};\nexport const primeFiles: Readonly<Record<string, string>> = ${JSON.stringify(Object.fromEntries(primeFiles), null, 2)};\n`;
};

/** Where the checkout's builds and tests read the module from. */
export const primeModulePath = fileURLToPath(new URL("../src/prime.generated.ts", import.meta.url));

if (import.meta.main) {
  const module = primeModule(await checkoutVersion());
  const out = primeModulePath;
  // cf dev rebuilds when src/ changes and runs this first: an unchanged module
  // isn't rewritten, or every build would start another. It's written whole by
  // a rename, since parallel servers (tests/mcp/hosted.ts) build at once and
  // one mustn't bundle another's half-written file.
  if (!existsSync(out) || readFileSync(out, "utf8") !== module) {
    const partial = `${out}.${process.pid}.tmp`;
    writeFileSync(partial, module);
    renameSync(partial, out);
  }
}
