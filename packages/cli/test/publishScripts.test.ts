// The checks scripts/pack.ts and scripts/publish.ts make before publishing:
// which packed manifests can be published, the order they publish in, the
// dist-tag a version goes under, the registry npm is sent to, the npm
// version provenance needs, and which built binaries can be packed. Then
// what scripts/npm-trust.ts sets up on npm.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assert, describe, it } from "vitest";
import cli from "../package.json" with { type: "json" };
import {
  checkBinaries,
  listedSums,
  manifestProblems,
  packages,
  platformDependencies,
  platformManifest,
} from "../../../scripts/pack.ts";
import {
  binaryName,
  hostPlatform,
  packagedBinary,
  platformPackage,
  platforms,
} from "../../../scripts/platforms.ts";
import {
  placeholderManifest,
  publishedNames,
  repositorySlug,
  trustArgs,
  workflow,
} from "../../../scripts/npm-trust.ts";
import { atLeast, distTag, publishOrder, registryArgs } from "../../../scripts/publish.ts";
import { tempDir } from "./processes.ts";

const fit = {
  name: "example",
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

describe("manifestProblems for the CLI's packages", () => {
  const version = "2026.12.1";
  const rotta = {
    name: "rotta",
    version,
    bin: { rotta: "./bin/rotta" },
    optionalDependencies: platformDependencies(version),
  };
  const rottaFiles = ["bin/rotta", "package.json", "README.md"];

  it("passes rotta with every platform package as an optional dependency at its version", () => {
    assert.deepStrictEqual(manifestProblems(rotta, rottaFiles), []);
  });

  it("refuses rotta missing a platform package, or with one at another version", () => {
    const [first, ...rest] = Object.keys(rotta.optionalDependencies);
    const missing = Object.fromEntries(rest.map((name) => [name, version]));
    assert.lengthOf(manifestProblems({ ...rotta, optionalDependencies: missing }, rottaFiles), 1);
    const older = { ...rotta.optionalDependencies, [first!]: "2026.11.1" };
    assert.lengthOf(manifestProblems({ ...rotta, optionalDependencies: older }, rottaFiles), 1);
  });

  it("passes each platform package as pack writes it, holding its binary", () => {
    for (const platform of platforms) {
      const manifest = platformManifest(platform, cli);
      assert.strictEqual(manifest["name"], platformPackage(platform));
      assert.strictEqual(manifest["version"], cli.version);
      const files = [packagedBinary, "package.json", "README.md", "LICENSE"];
      assert.deepStrictEqual(manifestProblems(manifest, files), [], platform);
    }
  });

  it("refuses a platform package without its binary, or limited to another platform", () => {
    const manifest = platformManifest("linux-x64", cli);
    assert.lengthOf(manifestProblems(manifest, ["package.json", "README.md"]), 1);
    const files = [packagedBinary, "package.json", "README.md"];
    assert.lengthOf(manifestProblems({ ...manifest, cpu: ["arm64"] }, files), 1);
  });

  // .pnpmfile.mjs keeps its own list of the platforms, which must be these.
  it("gets its optional dependencies from .pnpmfile.mjs's beforePacking", async () => {
    const pnpmfile = new URL("../../../.pnpmfile.mjs", import.meta.url).href;
    const { hooks } = (await import(pnpmfile)) as {
      hooks: { beforePacking: (manifest: Record<string, unknown>) => Record<string, unknown> };
    };
    const packed = hooks.beforePacking({ name: "rotta", version, devDependencies: {} });
    assert.deepStrictEqual(packed["optionalDependencies"], platformDependencies(version));
    assert.notProperty(hooks.beforePacking({ name: "other", version }), "optionalDependencies");
  });
});

describe("checkBinaries", () => {
  /** A stand-in binary that prints `version` as the CLI does. */
  const fake = (version: string) => `#!/bin/sh\necho "rotta ${version}"\n`;
  const sum = (text: string) => createHash("sha256").update(text).digest("hex");

  /** A directory as scripts/build-cli.ts writes it, for every platform at `version`. */
  const built = async (version: string) => {
    const dir = await tempDir("rotta-built-");
    for (const platform of platforms) {
      await writeFile(join(dir, binaryName(platform)), fake(version), { mode: 0o755 });
    }
    const sums = platforms.map((platform) => `${sum(fake(version))}  ${binaryName(platform)}\n`);
    await writeFile(join(dir, "SHA256SUMS"), sums.join(""));
    return dir;
  };

  it("reads SHA256SUMS lines as sha256sum writes them, in text or binary mode", () => {
    const hex = "a".repeat(64);
    assert.deepStrictEqual(
      listedSums(`${hex}  rotta-linux-x64\n${hex} *rotta-darwin-x64\nnot a line\n`),
      new Map([
        ["rotta-linux-x64", hex],
        ["rotta-darwin-x64", hex],
      ]),
    );
  });

  it("passes the binaries of one build at the CLI's version", async () => {
    checkBinaries(await built("2026.12.9"), "2026.12.9");
  });

  it.runIf(hostPlatform())(
    "refuses binaries left beside a later build of only this machine's",
    async () => {
      const dir = await built("2026.12.8");
      // `build-cli.ts --host` into the same directory: a new host binary and SHA256SUMS listing only it.
      const host = binaryName(hostPlatform()!);
      await writeFile(join(dir, host), fake("2026.12.9"), { mode: 0o755 });
      await writeFile(join(dir, "SHA256SUMS"), `${sum(fake("2026.12.9"))}  ${host}\n`);
      assert.throws(() => checkBinaries(dir, "2026.12.9"), /doesn't list .*another build/);
    },
  );

  it("refuses a binary changed since the build, or a directory without SHA256SUMS", async () => {
    const dir = await built("2026.12.9");
    await writeFile(join(dir, binaryName(platforms[0]!)), fake("changed"), { mode: 0o755 });
    assert.throws(() => checkBinaries(dir, "2026.12.9"), new RegExp(binaryName(platforms[0]!)));
    const bare = await built("2026.12.9");
    await writeFile(join(bare, "SHA256SUMS"), "");
    assert.throws(() => checkBinaries(bare, "2026.12.9"), /doesn't list/);
  });
});

describe("npm-trust", () => {
  it("sets up every package the release publishes, for the workflow and environment that publish", () => {
    assert.deepStrictEqual(publishedNames(), [
      ...platforms.map(platformPackage),
      "@michaeldwan/rotta-worker",
      "rotta",
      "@michaeldwan/pi-rotta",
    ]);
    const release = readFileSync(
      new URL(`../../../.github/workflows/${workflow.file}`, import.meta.url),
      "utf8",
    );
    assert.include(release, `environment: ${workflow.environment}\n`);
    assert.include(release, "id-token: write");
    const slug = repositorySlug(cli.repository.url);
    assert.strictEqual(slug, "michaeldwan/rotta");
    assert.deepStrictEqual(trustArgs("rotta", slug), [
      "trust",
      "github",
      "rotta",
      "--file",
      "release.yml",
      "--repository",
      "michaeldwan/rotta",
      "--environment",
      "npm",
      "--allow-publish",
      "--yes",
    ]);
  });

  it("publishes a placeholder at 0.0.0 holding only its README", () => {
    const manifest = placeholderManifest("@michaeldwan/rotta-linux-x64", cli.repository.url);
    assert.strictEqual(manifest.version, "0.0.0");
    assert.deepStrictEqual(manifest.files, ["README.md"]);
    assert.deepStrictEqual(manifest.repository, { type: "git", url: cli.repository.url });
    assert.throws(() => repositorySlug("https://gitlab.com/a/b.git"), /isn't a GitHub/);
  });
});

describe("publishOrder", () => {
  const packed = (name: string, optionalDependencies: Record<string, string> = {}) => ({
    manifest: { name, version: "1.0.0", optionalDependencies },
  });
  const names = (list: ReadonlyArray<{ manifest: Record<string, unknown> }>) =>
    list.map(({ manifest }) => manifest["name"]);

  it("publishes each package after those it depends on, and otherwise in pack's order", () => {
    const ordered = publishOrder([
      packed("@michaeldwan/rotta-worker"),
      packed("rotta", { a: "1.0.0", b: "1.0.0" }),
      packed("a"),
      packed("@michaeldwan/pi-rotta"),
      packed("b"),
    ]);
    assert.deepStrictEqual(names(ordered), [
      "@michaeldwan/rotta-worker",
      "a",
      "@michaeldwan/pi-rotta",
      "b",
      "rotta",
    ]);
  });

  it("refuses packages that depend on each other", () => {
    assert.throws(
      () => publishOrder([packed("a", { b: "1.0.0" }), packed("b", { a: "1.0.0" })]),
      /depend on each other/,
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
    const raw = readFileSync(
      new URL("../../../scripts/release-manifests", import.meta.url),
      "utf8",
    );
    assert.isTrue(raw.endsWith("\n"));
    const manifests = raw.slice(0, -1).split("\n");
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
