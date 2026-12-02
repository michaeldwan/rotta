import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { withScratchWorker } from "./scratchWorker.ts";

it.each(["package config", "scratch config"])("serves on loopback with the %s", async (mode) => {
  const worker = fileURLToPath(new URL("../../", import.meta.url));
  await withScratchWorker(
    {
      vars: ["THINGS_DEV_EMAIL=local@example.com"],
      env: { THINGS_DEV_AI: mode === "scratch config" ? "1" : "0" },
      prepare: async (scratch) => {
        if (mode === "package config") {
          // Exercise the same local wrapper as worker-dev, without its user's files.
          await writeFile(
            join(scratch, "cloudflare.config.ts"),
            `export { default } from ${JSON.stringify(join(worker, "cloudflare.config.ts"))};\n`,
          );
        }
      },
    },
    async ({ origin, logs }) => {
      const response = await fetch(`${origin}/_/me`);
      expect(response.status, logs()).toBe(200);
      expect(await response.json()).toMatchObject({ user: "local@example.com" });
      expect(logs()).not.toContain("env.AI");
    },
  );
});
