import { bindings } from "cf/config";
import { afterEach, expect, it, vi } from "vitest";
import { access } from "../../src/access.ts";
import { summaryModel, thingsRouting, thingsWorker } from "../../src/config.ts";
import type { WorkerOptions } from "../../src/options.ts";
import { buildHost } from "../buildHost.ts";

vi.mock("../buildHost.ts", () => ({ buildHost: vi.fn() }));
afterEach(() => vi.clearAllMocks());

const options: WorkerOptions = {
  name: "things-test",
  domain: "things.example.com",
  auth: { ...access(), bindings: { AUTH_SETTING: bindings.text("example") } },
  config: { models: { standard: "example-model" }, hooks: { after_task: "example-hook" } },
};

it("builds the linked checkout before declaring a Worker with the existing data and restore exports", async () => {
  const config = await thingsWorker(
    options,
    "./src/worker.ts",
  )({
    mode: "deploy",
    isPreview: false,
  });
  expect(buildHost).toHaveBeenCalledOnce();
  expect(config).toMatchObject({
    name: "things-test",
    domains: ["things.example.com"],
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
      THINGS_CONFIG: { type: "text", value: JSON.stringify(options.config) },
      BACKUPS: { type: "r2" },
      AI: { type: "ai" },
      SUMMARY_MODEL: { type: "text", value: summaryModel },
    },
    triggers: [{ type: "scheduled", schedule: "0 3 * * *" }],
  });
});

it("requires an explicit mode before invoking the build", async () => {
  await expect(
    thingsWorker(options, "./worker.ts")({ mode: undefined, isPreview: false }),
  ).rejects.toThrow("Select --mode deploy");
  expect(buildHost).not.toHaveBeenCalled();
});

it("keeps a custom domain and account-backed AI out of local development", async () => {
  const config = await thingsWorker(options, "./worker.ts")({ mode: "dev", isPreview: false });
  expect(config.domains).toEqual([]);
  expect(config.env).not.toHaveProperty("AI");
  expect(config.env).not.toHaveProperty("THINGS_DEV_EMAIL");
});

it("rejects a local identity supplied by auth bindings", async () => {
  const auth = { ...access(), bindings: { THINGS_DEV_EMAIL: bindings.text("local@example.com") } };
  await expect(
    thingsWorker({ ...options, auth }, "./worker.ts")({ mode: "deploy", isPreview: false }),
  ).rejects.toThrow("THINGS_DEV_EMAIL is reserved");
});

it("routes workers.dev without creating a custom domain or enabling preview URLs", () => {
  for (const domain of [undefined, "things-test.team.workers.dev"]) {
    expect(thingsRouting(domain)).toEqual({ domains: [], workersDev: true, previewUrls: false });
  }
});
