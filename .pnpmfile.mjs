// pnpm's hooks for this workspace.
export const hooks = {
  // A published package bundles the workspace packages it builds from
  // (scripts/pack.ts), so its packed manifest keeps none of the
  // devDependencies or scripts it builds with.
  beforePacking: (manifest) => {
    delete manifest.devDependencies;
    delete manifest.scripts;
    return manifest;
  },
};
