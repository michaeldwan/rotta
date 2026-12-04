import { fileURLToPath } from "node:url";
import { describeBuild, formatVersion } from "./buildVersion.ts";
import { packedVersion } from "./packed.ts";

/**
 * This CLI's version: the release a packed CLI was built as, or else the
 * checkout it runs from, described as a dev build when the CLI starts.
 */
export const version: string =
  packedVersion ??
  formatVersion(
    describeBuild(fileURLToPath(new URL("../../../", import.meta.url)), { release: false }),
  );
