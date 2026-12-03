// docs/cloudflare.md gives a deployment repo's files inline. CI installs and
// runs examples/cloudflare, so the guide's copies must match it: the same
// files, except `rotta.ts`, which a deployment fills in with its own name
// and hostname, and the package's name and worker version.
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

it("pins the development dependencies examples/cloudflare is tested with", () => {
  const given = JSON.parse(block("package.json")) as { devDependencies: object };
  const example = JSON.parse(read("examples/cloudflare/package.json")) as {
    devDependencies: object;
  };
  expect(given.devDependencies).toEqual(example.devDependencies);
});
