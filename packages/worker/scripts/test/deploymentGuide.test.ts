// docs/cloudflare.md gives a deployment repo's files inline. CI installs and
// runs examples/cloudflare, so the guide's copies must match it: the same
// files, except for what a deployment sets for itself -- its package name and
// the Worker name and hostname in `rotta.ts` -- and the guide adds the
// dependencies with `pnpm add` instead of writing their versions.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const read = (path: string) =>
  readFileSync(new URL(`../../../../${path}`, import.meta.url), "utf8");
const guide = read("docs/cloudflare.md");

/** The guide's code block that follows the paragraph starting with `` `file` ``. */
const block = (file: string): string => {
  const at = guide.indexOf(`\n\`${file}\` `);
  expect(at, `the guide introduces ${file}`).toBeGreaterThan(-1);
  const match = guide.slice(at).match(/```\w*\n([\s\S]*?)```/);
  return match![1]!;
};

for (const file of ["pnpm-workspace.yaml", "tsconfig.json", "worker.ts", "cloudflare.config.ts"]) {
  it(`gives examples/cloudflare's ${file}`, () => {
    expect(block(file)).toBe(read(`examples/cloudflare/${file}`));
  });
}

it("adds examples/cloudflare's dependencies to the package.json it gives", () => {
  type Manifest = {
    name?: string;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const given = JSON.parse(block("package.json")) as Manifest;
  const {
    dependencies = {},
    devDependencies = {},
    ...example
  } = JSON.parse(read("examples/cloudflare/package.json")) as Manifest;
  // The guide gives the same fields, under a name of its own.
  expect(given).toEqual({ ...example, name: given.name });
  // The guide adds the dependencies with `pnpm add` rather than giving versions.
  const added = (flags: string) =>
    guide
      .match(new RegExp(`^pnpm add ${flags} (.+)$`, "m"))?.[1]
      ?.split(" ")
      .sort();
  expect(added("--save-exact")).toEqual(Object.keys(dependencies).sort());
  expect(added("--save-dev --save-exact")).toEqual(Object.keys(devDependencies).sort());
});

it("gives examples/cloudflare's settings, but for the deployment's name and hostname", () => {
  // The guide's settings name a hostname, which the example leaves out, and
  // spread over lines the example keeps on one.
  const settings = (text: string) =>
    text
      .replace(/name: "[^"]*"/, 'name: "<name>"')
      .replace(/\s*domain: "[^"]*",?/, "")
      .replace(/\s+/g, " ")
      .replace(/,\s*}/g, " }")
      .trim();
  expect(settings(block("rotta.ts"))).toBe(settings(read("examples/cloudflare/rotta.ts")));
});
