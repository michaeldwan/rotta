import { bindings } from "cf/config";
import { afterEach, expect, it, vi } from "vitest";
import { access } from "../../src/access.ts";
import { summaryModel, rottaRouting, rottaWorker } from "../../src/linkedConfig.ts";
import { rottaWorker as publishedRottaWorker } from "../../src/config.ts";
import type { WorkerOptions } from "../../src/options.ts";
import { buildHost } from "../buildHost.ts";

vi.mock("../buildHost.ts", () => ({ buildHost: vi.fn() }));
afterEach(() => vi.clearAllMocks());

const options: WorkerOptions = {
  name: "rotta-test",
  domain: "rotta.example.com",
  auth: { ...access(), bindings: { AUTH_SETTING: bindings.text("example") } },
  config: { models: { standard: "example-model" }, hooks: { after_task: "example-hook" } },
};

const customSummaryModel = "@cf/google/gemma-4-26b-a4b-it";

it("builds the linked checkout before declaring a Worker with the existing data and restore exports", async () => {
  const config = await rottaWorker(
    options,
    "./src/worker.ts",
  )({
    mode: "deploy",
    isPreview: false,
  });
  expect(buildHost).toHaveBeenCalledOnce();
  expect(config).toMatchObject({
    name: "rotta-test",
    domains: ["rotta.example.com"],
    workersDev: false,
    previewUrls: false,
    entrypoint: "./src/worker.ts",
    exports: {
      Project: { type: "durable-object", storage: "sqlite" },
      Directory: { type: "durable-object", storage: "sqlite" },
      BackupAdmin: { type: "worker" },
    },
    env: {
      AUTH_SETTING: { type: "text", value: "example" },
      ROTTA_CONFIG: { type: "text", value: JSON.stringify(options.config) },
      BACKUPS: { type: "r2" },
      AI: { type: "ai" },
      SUMMARY_MODEL: { type: "text", value: summaryModel },
    },
    triggers: [{ type: "scheduled", schedule: "0 3 * * *" }],
  });
});

it("declares the same Worker from the published config without building anything", async () => {
  const context = { mode: "deploy", isPreview: false };
  const published = await publishedRottaWorker(options, "./worker.ts")(context);
  expect(buildHost).not.toHaveBeenCalled();
  expect(published).toEqual(await rottaWorker(options, "./worker.ts")(context));
});

it.each(["deploy", "dev-ai"])("binds the configured summary model in %s mode", async (mode) => {
  const config = await rottaWorker(
    { ...options, summaryModel: customSummaryModel },
    "./worker.ts",
  )({ mode, isPreview: false });
  expect(config.env).toMatchObject({
    AI: { type: "ai" },
    SUMMARY_MODEL: { type: "text", value: customSummaryModel },
  });
});

it("requires an explicit mode before invoking the build", async () => {
  await expect(
    rottaWorker(options, "./worker.ts")({ mode: undefined, isPreview: false }),
  ).rejects.toThrow("Select --mode deploy");
  expect(buildHost).not.toHaveBeenCalled();
});

it.each(["", " \t "])(
  "rejects a blank summary model (%j) before building",
  async (summaryModel) => {
    await expect(
      rottaWorker(
        { ...options, summaryModel },
        "./worker.ts",
      )({ mode: "deploy", isPreview: false }),
    ).rejects.toThrow("summaryModel must be a non-empty Workers AI model ID");
    expect(buildHost).not.toHaveBeenCalled();
  },
);

it("keeps a custom domain and account-backed AI out of local development", async () => {
  const config = await rottaWorker(
    { ...options, summaryModel: customSummaryModel },
    "./worker.ts",
  )({ mode: "dev", isPreview: false });
  expect(config.domains).toEqual([]);
  expect(config.env).not.toHaveProperty("AI");
  expect(config.env).not.toHaveProperty("SUMMARY_MODEL");
  expect(config.env).not.toHaveProperty("ROTTA_DEV_EMAIL");
});

it("rejects a local identity supplied by auth bindings", async () => {
  const auth = { ...access(), bindings: { ROTTA_DEV_EMAIL: bindings.text("local@example.com") } };
  await expect(
    rottaWorker({ ...options, auth }, "./worker.ts")({ mode: "deploy", isPreview: false }),
  ).rejects.toThrow("ROTTA_DEV_EMAIL is reserved");
});

it("routes workers.dev without creating a custom domain or enabling preview URLs", () => {
  for (const domain of [undefined, "rotta-test.team.workers.dev"]) {
    expect(rottaRouting(domain)).toEqual({ domains: [], workersDev: true, previewUrls: false });
  }
});
