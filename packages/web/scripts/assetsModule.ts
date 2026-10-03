import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The file's text, when its bytes are UTF-8; `undefined` for anything else, such as a font. */
const textOf = (bytes: Uint8Array): string | undefined => {
  try {
    return utf8.decode(bytes);
  } catch {
    return undefined;
  }
};

/**
 * Writes `out`, an ES module whose `files` maps the path of each file under
 * `dir` (`index.html`, `_/assets/index-….js`) to its bytes. A UTF-8 file is
 * stored as its text and any other file as base64, and the module turns both
 * back into the same bytes when it loads. `assets.d.ts` declares its type.
 */
export const writeAssetsModule = (dir: string, out: string): void => {
  const entries = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .toSorted()
    .map((path) => {
      const key = JSON.stringify(relative(dir, path).split(sep).join("/"));
      const bytes = readFileSync(path);
      const text = textOf(bytes);
      return text === undefined
        ? `  [${key}, base64(${JSON.stringify(bytes.toString("base64"))})],`
        : `  [${key}, text(${JSON.stringify(text)})],`;
    });
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(
    out,
    `// The dashboard's build, written by packages/web/scripts/assetsModule.ts.
const encoder = new TextEncoder();
const text = (value) => encoder.encode(value);
const base64 = (value) => Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
export const files = new Map([
${entries.join("\n")}
]);
`,
  );
};
