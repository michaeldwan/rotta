import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { harnesses, type Harness } from "../src/index.ts";

/** The repo's `prime/` directory, which the Node host serves from. */
export const primeDirectory = fileURLToPath(new URL("../../../prime/", import.meta.url));

/**
 * The prime text as a host provides it: every `.md` under `prime/` except
 * `cli/`, the frozen copy the Go CLI renders.
 */
export const primeText: Readonly<Record<string, string>> = Object.fromEntries(
  readdirSync(primeDirectory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => relative(primeDirectory, join(entry.parentPath, entry.name)))
    .filter((path) => !path.startsWith("cli/"))
    .map((path) => [path, readFileSync(join(primeDirectory, path), "utf8")]),
);

/** Every harness a topic renders for, and no harness (any other client). */
export const everyHarness: ReadonlyArray<Harness | undefined> = [...harnesses, undefined];
