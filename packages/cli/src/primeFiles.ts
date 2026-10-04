import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL("../../../prime/", import.meta.url));

/**
 * Every `.md` under the repo's `prime/`, keyed by its path there. From source
 * this module reads them as it loads, so an edit shows up the next time the
 * CLI or its tests start. `scripts/compile.ts` builds a module holding this
 * text in its place, so the compiled CLI reads nothing from disk for it.
 */
export const primeFiles: Readonly<Record<string, string>> = Object.fromEntries(
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => join(entry.parentPath, entry.name))
    .map((path) => [relative(dir, path), readFileSync(path, "utf8")]),
);
