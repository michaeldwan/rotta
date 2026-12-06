// The checks scripts/pack.ts and scripts/publish.ts make before publishing:
// which packed manifests can be published, the dist-tag a version goes under,
// the registry npm is sent to, and the npm version provenance needs.
import { readFileSync } from "node:fs";
import { assert, describe, it } from "vitest";
import { manifestProblems, packages } from "../../../scripts/pack.ts";
import { atLeast, distTag, registryArgs } from "../../../scripts/publish.ts";

const fit = {
  name: "rotta",
  version: "2026.12.1",
  bin: { rotta: "./dist/main.js" },
  exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" } },
  dependencies: { effect: "4.1.6" },
  peerDependencies: { cf: "1.0.0-rc.7" },
};
const files = ["dist/main.js", "dist/index.js", "dist/index.d.ts", "package.json", "README.md"];

describe("manifestProblems", () => {
  it("passes a manifest with registry versions whose targets are packed", () => {
    assert.deepStrictEqual(manifestProblems(fit, files), []);
  });

  it("refuses specifiers that only resolve in the workspace or outside npm", () => {
    for (const spec of [
      "workspace:*",
      "catalog:",
      "link:../worker",
      "file:../x.tgz",
      "portal:../x",
      "https://pkg.pr.new/effect@abc",
    ]) {
      const problems = manifestProblems({ ...fit, dependencies: { effect: spec } }, files);
      assert.lengthOf(problems, 1, spec);
    }
  });

  it("refuses a private package, a private workspace dependency and an unpacked target", () => {
    assert.lengthOf(manifestProblems({ ...fit, private: true }, files), 1);
    assert.lengthOf(
      manifestProblems({ ...fit, devDependencies: { "@rotta/core": "0.0.0" } }, files),
      1,
    );
    assert.lengthOf(manifestProblems(fit, ["dist/main.js", "package.json", "README.md"]), 2);
  });

  it("refuses a package without a README, since npm shows it as the package's page", () => {
    assert.lengthOf(
      manifestProblems(
        fit,
        files.filter((file) => file !== "README.md"),
      ),
      1,
    );
  });
});

describe("distTag", () => {
  it("publishes a suffixed version under next and any other under latest", () => {
    assert.strictEqual(distTag("2026.12.1"), "latest");
    assert.strictEqual(distTag("2026.12.2-rc.1"), "next");
  });
});

describe("atLeast", () => {
  it("compares each part as a number", () => {
    assert.isTrue(atLeast("11.10.0", "11.5.1"));
    assert.isTrue(atLeast("11.5.1", "11.5.1"));
    assert.isTrue(atLeast("12.0.0", "11.5.1"));
    assert.isFalse(atLeast("11.4.9", "11.5.1"));
    assert.isFalse(atLeast("10.99.99", "11.5.1"));
  });
});

describe("registryArgs", () => {
  it("sends a scoped package's scope to the registry too, since its scope's wins", () => {
    const url = "http://127.0.0.1:4873/";
    assert.deepStrictEqual(registryArgs(url, "@michaeldwan/rotta-worker"), [
      "--registry",
      url,
      `--@michaeldwan:registry=${url}`,
    ]);
    assert.deepStrictEqual(registryArgs(url, "rotta"), ["--registry", url]);
  });
});

describe("packages", () => {
  // A published package the release didn't version would publish at a
  // version the tag doesn't name.
  it("are each listed in scripts/release-manifests and used by scripts/release and scripts/check-release-tag", () => {
    const manifests = readFileSync(
      new URL("../../../scripts/release-manifests", import.meta.url),
      "utf8",
    )
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
    for (const dir of packages) assert.include(manifests, `${dir}/package.json`);
    for (const script of ["release", "check-release-tag"]) {
      const text = readFileSync(new URL(`../../../scripts/${script}`, import.meta.url), "utf8");
      // The scripts' code, without the comments that also name the files.
      const code = text
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("#"))
        .join("\n");
      assert.include(code, "scripts/release-manifests", script);
    }
  });
});
