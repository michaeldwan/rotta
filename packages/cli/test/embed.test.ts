// The modules scripts/embed.ts writes in place of src modules for a compiled
// CLI. An export a replacement lacks is undefined in the compiled CLI, with no
// type error to catch it.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assert, it } from "vitest";
import { embedPlugins } from "../scripts/embed.ts";
import { tempDir } from "./processes.ts";

const replaced = ["primeFiles.ts", "version.ts", "environment.ts"].map((name) =>
  fileURLToPath(new URL(`../src/${name}`, import.meta.url)),
);

it("replaces each module with one exporting the same names", async () => {
  const loads: Array<{ filter: RegExp; contents: string }> = [];
  for (const plugin of embedPlugins({
    dashboardAssets: "/nonexistent/assets.js",
    build: { release: "2026.10.1", commit: "abc1234", time: "2026-10-04T00:00:00Z" },
    environment: "production",
  })) {
    plugin.setup({
      onResolve: () => {},
      onLoad: ({ filter }, callback) => loads.push({ filter, contents: callback().contents }),
    });
  }
  const dir = await tempDir("things-embed-");
  for (const path of replaced) {
    const matching = loads.filter(({ filter }) => filter.test(path));
    assert.strictEqual(matching.length, 1, path);
    const file = join(dir, `${loads.indexOf(matching[0]!)}.mjs`);
    await writeFile(file, matching[0]!.contents);
    const replacement = await import(pathToFileURL(file).href);
    const original = await import(pathToFileURL(path).href);
    assert.deepStrictEqual(Object.keys(replacement).sort(), Object.keys(original).sort(), path);
  }
  assert.strictEqual(loads.length, replaced.length);
});

it("resolves either dashboard's build to the one it carries", () => {
  const resolves: Array<{ filter: RegExp; path: string }> = [];
  for (const plugin of embedPlugins({
    dashboardAssets: "/nonexistent/assets.js",
    build: { release: "2026.10.1", commit: "abc1234", time: "2026-10-04T00:00:00Z" },
    environment: "production",
  })) {
    plugin.setup({
      onResolve: ({ filter }, callback) => resolves.push({ filter, path: callback().path }),
      onLoad: () => {},
    });
  }
  for (const specifier of ["@things/web/assets", "@things/dashboard/assets"]) {
    const matching = resolves.filter(({ filter }) => filter.test(specifier));
    assert.deepStrictEqual(
      matching.map(({ path }) => path),
      ["/nonexistent/assets.js"],
      specifier,
    );
  }
});
