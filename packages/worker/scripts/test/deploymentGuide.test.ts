// docs/cloudflare.md gives a deployment repo's files inline. CI installs and
// runs examples/cloudflare, so the guide's copies must match it: the same
// files, except for what a deployment sets for itself -- its package name,
// the worker version, and the Worker name and hostname in `rotta.ts`.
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

it("gives examples/cloudflare's package.json, but for its name and worker version", () => {
  type Manifest = { name?: string; dependencies?: Record<string, string> };
  // The fields a deployment sets for itself.
  const shared = ({ dependencies = {}, ...rest }: Manifest) => {
    const fields: Manifest = { ...rest };
    delete fields.name;
    return { ...fields, dependencies: Object.keys(dependencies) };
  };
  const given = JSON.parse(block("package.json")) as Manifest;
  const example = JSON.parse(read("examples/cloudflare/package.json")) as Manifest;
  expect(shared(given)).toEqual(shared(example));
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
