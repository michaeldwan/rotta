#!/usr/bin/env node
// Packs the published packages and publishes them to an npm registry:
//
//   node scripts/publish.ts --registry <url> [--provenance] [--binaries <dir>] [<out-dir>]
//
// Packs with scripts/pack.ts into <out-dir> (default dist/ at the repo root),
// which refuses a manifest with a workspace-only or pkg.pr.new specifier.
// --binaries goes to scripts/pack.ts: the platform packages hold the
// binaries in that directory instead of a fresh build's. Every package must
// be at the same version. Each is published after the packages it depends
// on, so the platform packages go before rotta. A suffixed version, such as
// 2026.12.1-rc.1, publishes under the dist-tag `next`, any other under
// `latest`. A package whose version the registry already has is skipped, so
// rerunning a partly published release publishes only what's missing. A
// release older than a package's `latest` is refused before anything is
// published, so retrying a superseded release can't move `latest` back.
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

/**
 * The arguments that send npm to `registry` for package `name`. npm sends a
 * scoped package to its scope's registry, if one is configured, ahead of
 * `--registry`, so the scope's is set too.
 */
export const registryArgs = (registry: string, name: string): Array<string> => {
  const scope = name.startsWith("@") ? name.split("/")[0] : undefined;
  return ["--registry", registry, ...(scope ? [`--${scope}:registry=${registry}`] : [])];
};

/** The names of the packages `manifest` depends on, of any kind. */
const dependencyNames = (manifest: Record<string, unknown>): Array<string> =>
  ["dependencies", "optionalDependencies", "peerDependencies"].flatMap((field) =>
    Object.keys((manifest[field] ?? {}) as Record<string, string>),
  );

/**
 * `packed` reordered so each package comes after those among them it depends
 * on, and otherwise in its order, so a published package never depends on
 * one not yet published.
 */
export const publishOrder = <P extends { readonly manifest: Record<string, unknown> }>(
  packed: ReadonlyArray<P>,
): Array<P> => {
  const name = (p: P) => String(p.manifest["name"]);
  const names = new Set(packed.map(name));
  const remaining = [...packed];
  const ordered: Array<P> = [];
  const placed = new Set<string>();
  while (remaining.length > 0) {
    const next = remaining.findIndex((p) =>
      dependencyNames(p.manifest).every((dep) => !names.has(dep) || placed.has(dep)),
    );
    if (next === -1) {
      throw new Error(`these packages depend on each other: ${remaining.map(name).join(", ")}`);
    }
    const [p] = remaining.splice(next, 1);
    placed.add(name(p!));
    ordered.push(p!);
  }
  return ordered;
};

/** What `npm view` prints for `spec`'s `field`, or undefined for a 404. */
const view = (registry: string, name: string, spec: string, field: string): string | undefined => {
  try {
    return npm(["view", spec, field, ...registryArgs(registry, name)]).trim();
  } catch (error) {
    // A package the registry has never seen is a 404.
    const stderr = String((error as { stderr?: unknown }).stderr ?? "");
    if (/\bE404\b/.test(stderr)) return undefined;
    throw new Error(`Asking ${registry} for ${spec} ${field} failed:\n${stderr}`, {
      cause: error,
    });
  }
};

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    options: {
      registry: { type: "string" },
      provenance: { type: "boolean", default: false },
      binaries: { type: "string" },
    },
    allowPositionals: true,
  });
  const registry = values.registry;
  if (registry === undefined || positionals.length > 1) {
    console.error(
      "usage: node scripts/publish.ts --registry <url> [--provenance] [--binaries <dir>] [<out-dir>]",
    );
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
    packed = publishOrder(
      pack(resolve(positionals[0] ?? join(root, "dist")), { binaries: values.binaries }),
    );
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
  const versions = new Set(packed.map(({ manifest }) => String(manifest["version"])));
  if (versions.size !== 1) {
    console.error(`publish: the packages must share one version, not ${[...versions].join(", ")}`);
    process.exit(1);
  }

  // Decide every package before publishing any, so a refusal publishes nothing.
  const plan = [];
  const refusals = [];
  for (const { tarball, manifest } of packed) {
    const name = String(manifest["name"]);
    const version = String(manifest["version"]);
    const tag = distTag(version);
    // Publishing an older release, such as retrying one a newer release has
    // since followed, would move \`latest\` back. Checked for every package,
    // published or not, so one package's newer release refuses the others.
    // The spec names `latest` itself: a bare name resolves through npm's
    // configured tag, which can be one the package doesn't have.
    const latest = tag === "latest" ? view(registry, name, `${name}@latest`, "version") : undefined;
    if (latest && !atLeast(version, latest)) {
      refusals.push(`${name}@${version} is older than its latest, ${latest}`);
      continue;
    }
    // Prints nothing when the package exists without that version.
    if (view(registry, name, `${name}@${version}`, "version")) {
      console.error(`${name}@${version} is already on ${registry}; skipping it`);
      continue;
    }
    plan.push({ tarball, name, version, tag });
  }
  if (refusals.length > 0) {
    console.error(`publish: refusing to move latest back:\n${refusals.join("\n")}`);
    process.exit(1);
  }

  for (const { tarball, name, version, tag } of plan) {
    const args = ["publish", tarball, "--access", "public", "--tag", tag];
    args.push(...registryArgs(registry, name));
    if (values.provenance) args.push("--provenance");
    console.error(`Publishing ${name}@${version} to ${registry} under ${tag}`);
    // The terminal, so npm can ask for a one-time password when run by hand.
    execFileSync("npm", args, { stdio: "inherit" });
  }
}
