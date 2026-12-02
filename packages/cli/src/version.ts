import { fileURLToPath } from "node:url";
import { describeBuild, formatVersion } from "./buildVersion.ts";

/**
 * This CLI's version: the checkout it runs from, described as a dev build
 * when the CLI starts.
 */
export const version: string = formatVersion(
  describeBuild(fileURLToPath(new URL("../../../", import.meta.url)), { release: false }),
);
