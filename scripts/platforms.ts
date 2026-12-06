// The platforms the rotta CLI is built and published for. scripts/build-cli.ts
// compiles a binary for each, and scripts/pack.ts packs each binary into an
// npm package of its own.

/** The platforms the CLI is built for, as `<os>-<cpu>` in Node's names. */
export const platforms = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"] as const;
export type Platform = (typeof platforms)[number];

/** This machine's platform, if the CLI is built for it. */
export const hostPlatform = (): Platform | undefined =>
  platforms.find((platform) => platform === `${process.platform}-${process.arch}`);

/** The binary's file name for `platform`, which a GitHub release uses too. */
export const binaryName = (platform: Platform): string => `rotta-${platform}`;

/** The npm package holding `platform`'s binary, an optional dependency of `rotta`. */
export const platformPackage = (platform: Platform): string => `@michaeldwan/rotta-${platform}`;

/** Where a platform package holds its binary. */
export const packagedBinary = "bin/rotta";
