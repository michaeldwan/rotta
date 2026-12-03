#!/usr/bin/env node
// Packs the published packages and publishes them to an npm registry:
//
//   node scripts/publish.ts --registry <url> [--provenance] [<out-dir>]
//
// Packs with scripts/pack.ts into <out-dir> (default dist/ at the repo root),
// which refuses a manifest with a workspace-only or pkg.pr.new specifier.
// Every package must be at the same version. A suffixed version, such as
// 2026.12.1-rc.1, publishes under the dist-tag `next`, any other under
// `latest`. A package whose version the registry already has is skipped, so
// rerunning a partly published release publishes only what's missing.
//
// --provenance publishes with npm provenance. npm generates it only in a
// supported CI provider, such as GitHub Actions with `id-token: write`, and
// refuses it elsewhere, so the release workflow passes it and a run against
// a local registry doesn't. Publishing authenticates as npm is configured
// to for the registry, or in the release workflow through OIDC trusted
// publishing, which needs npm 11.5.1 or later.
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { pack } from "./pack.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

/** The dist-tag a version publishes under. */
export const distTag = (version: string): "latest" | "next" =>
  version.includes("-") ? "next" : "latest";

/** Whether npm `version` (major.minor.patch) is at least `minimum`. */
export const atLeast = (version: string, minimum: string): boolean => {
  const parts = (v: string) => v.split("-")[0]!.split(".").map(Number);
  const [a, b] = [parts(version), parts(minimum)];
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
};

const npm = (args: ReadonlyArray<string>): string =>
  execFileSync("npm", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** Whether `registry` already has `name` at `version`. */
const published = (registry: string, name: string, version: string): boolean => {
  try {
    // Prints nothing when the package exists without that version.
    return npm(["view", `${name}@${version}`, "version", "--registry", registry]).trim() !== "";
  } catch (error) {
    // A package the registry has never seen is a 404.
    const stderr = String((error as { stderr?: unknown }).stderr ?? "");
    if (/\bE404\b/.test(stderr)) return false;
    throw new Error(`Asking ${registry} for ${name}@${version} failed:\n${stderr}`, {
      cause: error,
    });
  }
};

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    options: {
      registry: { type: "string" },
      provenance: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });
  const registry = values.registry;
  if (registry === undefined || positionals.length > 1) {
    console.error("usage: node scripts/publish.ts --registry <url> [--provenance] [<out-dir>]");
    process.exit(2);
  }
  const npmVersion = npm(["--version"]).trim();
  if (values.provenance && !atLeast(npmVersion, "11.5.1")) {
    console.error(
      `publish: npm ${npmVersion} can't publish through OIDC; it needs 11.5.1 or later`,
    );
    process.exit(1);
  }

  let packed;
  try {
    packed = pack(resolve(positionals[0] ?? join(root, "dist")));
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
  const versions = new Set(packed.map(({ manifest }) => String(manifest["version"])));
  if (versions.size !== 1) {
    console.error(`publish: the packages must share one version, not ${[...versions].join(", ")}`);
    process.exit(1);
  }

  for (const { tarball, manifest } of packed) {
    const name = String(manifest["name"]);
    const version = String(manifest["version"]);
    if (published(registry, name, version)) {
      console.error(`${name}@${version} is already on ${registry}; skipping it`);
      continue;
    }
    const tag = distTag(version);
    const args = ["publish", tarball, "--access", "public", "--tag", tag, "--registry", registry];
    if (values.provenance) args.push("--provenance");
    console.error(`Publishing ${name}@${version} to ${registry} under ${tag}`);
    execFileSync("npm", args, { stdio: ["ignore", 2, 2] });
  }
}
