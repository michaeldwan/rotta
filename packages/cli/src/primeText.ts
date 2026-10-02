import { PrimeText } from "@things/server";
import { Effect, Layer } from "effect";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { primeDirectory } from "./resources.ts";

/** Reads every `.md` under `prime/`. */
export const readPrimeText = (dir: string) =>
  Effect.promise(async () => {
    const text: Record<string, string> = {};
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    for (const entry of entries) {
      const path = join(entry.parentPath, entry.name);
      const key = relative(dir, path);
      if (entry.isFile() && entry.name.endsWith(".md")) {
        text[key] = await readFile(path, "utf8");
      }
    }
    return text;
  });

export const layerPrimeText = Layer.effect(PrimeText, readPrimeText(primeDirectory));
