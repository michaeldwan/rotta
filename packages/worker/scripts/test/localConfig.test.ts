import { afterEach, expect, it, vi } from "vitest";
import config from "../../cloudflare.config.ts";
import { summaryModel } from "../../src/config.ts";

const worker = (mode: string | undefined) => {
  if (typeof config.worker !== "function") throw new Error("expected a Worker config function");
  return config.worker({ mode, isPreview: false });
};

afterEach(() => vi.unstubAllEnvs());

it("only binds Workers AI when local development opts in", async () => {
  vi.stubEnv("THINGS_DEV_AI", "0");
  expect((await worker("dev")).env).not.toHaveProperty("AI");
  vi.stubEnv("THINGS_DEV_AI", "1");
  expect((await worker("dev")).env).toMatchObject({
    AI: { type: "ai" },
    SUMMARY_MODEL: { type: "text", value: summaryModel },
  });
});

it.each([undefined, "deploy"])("refuses to use the local config in mode %s", (mode) => {
  expect(() => worker(mode)).toThrow("This Worker config is local only");
});
