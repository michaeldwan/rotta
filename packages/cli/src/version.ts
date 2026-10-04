import { fileURLToPath } from "node:url";
import { describeBuild, formatVersion } from "./buildVersion.ts";

/**
 * This CLI's version. From source it describes the checkout as a dev build
 * when the CLI starts. `scripts/compile.ts` replaces this module with one
 * holding the version it computed for the build.
 */
export const version: string = formatVersion(
  describeBuild(fileURLToPath(new URL("../../../", import.meta.url)), { release: false }),
);
