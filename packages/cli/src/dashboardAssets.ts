import { DashboardAssets } from "@things/server";
import { Effect, Layer, Option } from "effect";
import { readFile } from "node:fs/promises";
import { join, normalize, sep } from "node:path";
import { webDistDirectory } from "./resources.ts";

/**
 * Reads a built file from `dir`, by its path in the build. A path that would
 * leave the directory, a directory, and a missing file are all absent. The
 * build is read on each request, so a rebuild needs no restart.
 */
export const readAsset = (dir: string, path: string): Effect.Effect<Option.Option<Uint8Array>> => {
  const relative = normalize(path);
  if (relative.startsWith("..") || relative.startsWith(sep) || relative.includes(`${sep}..`)) {
    return Effect.succeed(Option.none());
  }
  return Effect.promise(() =>
    readFile(join(dir, relative)).then(
      (bytes) => Option.some(new Uint8Array(bytes)),
      () => Option.none(),
    ),
  );
};

/** `DashboardAssets` over a build directory, `web/dist` by default. */
export const layerDashboardAssets = (dir = webDistDirectory) =>
  Layer.succeed(DashboardAssets, DashboardAssets.of({ read: (path) => readAsset(dir, path) }));
