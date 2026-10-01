import { fileURLToPath } from "node:url";

/**
 * Replaced with `true` by the bundle build (`scripts/bundle.ts`), and never
 * defined when the CLI runs from source.
 */
declare const THINGS_BUNDLE: true | undefined;

const bundled = typeof THINGS_BUNDLE !== "undefined";

/**
 * Where the files the CLI reads beside its code live. From source, that's
 * the repo. The bundle `mise run binstall` installs carries copies beside
 * `main.js`: `package.json`, `prime/` and `web/dist/`.
 */
const root = new URL(bundled ? "./" : "../../../", import.meta.url);

/** The CLI's `package.json`, which holds its version. */
export const packageJsonUrl = new URL(bundled ? "package.json" : "packages/cli/package.json", root);

/** The prime text the MCP server renders. */
export const primeDirectory = fileURLToPath(new URL("prime/", root));

/** The dashboard's build (`mise run web-build`). */
export const webDistDirectory = fileURLToPath(new URL("web/dist/", root));
