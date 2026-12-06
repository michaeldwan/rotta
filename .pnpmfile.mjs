// pnpm's hooks for this workspace.

/** The platforms the CLI's binary is built for, as scripts/platforms.ts lists them. */
const platforms = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"];

export const hooks = {
  // A published package bundles the workspace packages it builds from
  // (scripts/pack.ts), so its packed manifest keeps none of the
  // devDependencies or scripts it builds with.
  //
  // The rotta package ships no code of its own: its bin runs the binary in
  // whichever of its optional dependencies, one platform package each, npm
  // or pnpm installed for the machine. scripts/pack.ts packs the platform
  // packages at the CLI's version, and refuses a rotta manifest whose
  // optional dependencies aren't exactly those.
  beforePacking: (manifest) => {
    delete manifest.devDependencies;
    delete manifest.scripts;
    if (manifest.name === "rotta") {
      manifest.optionalDependencies = Object.fromEntries(
        platforms.map((platform) => [`@michaeldwan/rotta-${platform}`, manifest.version]),
      );
    }
    return manifest;
  },
};
