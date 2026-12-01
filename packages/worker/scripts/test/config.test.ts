// Evaluate the explicit modes cf forwards to Wrangler.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import config, { summaryModel } from "../../../../cloudflare.config.ts";
import localConfig from "../../cloudflare.config.ts";

const worker = (mode: string | undefined) =>
  config.worker({ mode, isPreview: false }) as {
    name: string;
    domains: string[];
    workersDev: boolean;
    entrypoint: string;
    compatibilityFlags?: string[];
    exports?: Record<string, unknown>;
    triggers?: unknown[];
    env: Record<string, { type: string; value?: string }>;
  };
beforeEach(() => {
  vi.stubEnv("THINGS_WORKER_NAME", "things-example");
  vi.stubEnv("THINGS_DOMAIN", "things.example.com");
  vi.stubEnv("GITHUB_CLIENT_ID", "Iv23liExampleClientId");
  vi.stubEnv("PEOPLE", JSON.stringify([{ name: "ann", email: "Ann@Example.com" }]));
});
afterEach(() => vi.unstubAllEnvs());

describe("the Worker's config", () => {
  it("isolates dev and test from deployment variables, bootstrap switches and secrets", () => {
    vi.stubEnv("THINGS_WORKER_BOOTSTRAP", "1");
    vi.stubEnv("THINGS_DEV_AI", "1");
    for (const mode of ["dev", "test"]) {
      const local = worker(mode);
      expect(local.name).toBe("things");
      expect(local.domains).toEqual([]);
      expect(local.workersDev).toBe(false);
      expect(local.env["GITHUB_CLIENT_ID"]!.value).toBe("");
      expect(local.env["OAUTH_ORIGIN"]!.value).toBe("");
      expect(JSON.parse(local.env["PEOPLE"]!.value!)).toEqual({});
      expect(local.env["OAUTH_KV"]).toMatchObject({ type: "kv" });
      expect(local.env["BACKUPS"]).toEqual({ type: "r2" });
      expect(local.env).not.toHaveProperty("GITHUB_CLIENT_SECRET");
      expect(local.env).not.toHaveProperty("COOKIE_SECRET");
      expect(local.env).not.toHaveProperty("AI");
    }
    // Invalid hosted inputs can't even trigger validation in local modes.
    vi.stubEnv("PEOPLE", "not JSON");
    expect(worker("test").name).toBe("things");
  });

  it("deploys validated root inputs without changing data bindings", () => {
    const example = worker("deploy");
    expect(example.name).toBe("things-example");
    expect(example.domains).toEqual(["things.example.com"]);
    expect(example.env["GITHUB_CLIENT_ID"]!.value).toBe("Iv23liExampleClientId");
    expect(example.env["OAUTH_ORIGIN"]!.value).toBe("https://things.example.com");
    expect(example.env["GITHUB_CLIENT_SECRET"]).toMatchObject({ type: "secret" });
    expect(example.env["COOKIE_SECRET"]).toMatchObject({ type: "secret" });
    expect(example.compatibilityFlags).toContain("global_fetch_strictly_public");
    expect(example.exports).toEqual({
      Project: { type: "durable-object", storage: "sqlite" },
      Directory: { type: "durable-object", storage: "sqlite" },
    });
    expect(JSON.parse(example.env["PEOPLE"]!.value!)).toEqual({ "ann@example.com": "ann" });
    expect(example.env["AI"]).toMatchObject({ type: "ai" });
    expect(example.env["SUMMARY_MODEL"]!.value).toBe(summaryModel);
    expect(example.env["BACKUPS"]).toEqual({ type: "r2" });
    expect(example.triggers).toEqual([{ type: "scheduled", schedule: "0 3 * * *" }]);
    expect(example.entrypoint).toMatch(/\/packages\/worker\/src\/worker.ts$/);
  });

  it("routes workers.dev without creating a custom domain", () => {
    vi.stubEnv("THINGS_DOMAIN", "things-example.team.workers.dev");
    expect(worker("deploy").domains).toEqual([]);
    expect(worker("deploy").workersDev).toBe(true);
  });

  it("bootstraps only a route-free placeholder with no bindings or app code", () => {
    const bootstrap = worker("bootstrap");
    expect(bootstrap.entrypoint).toMatch(/\/packages\/worker\/src\/bootstrap.ts$/);
    expect(bootstrap.workersDev).toBe(false);
    expect(bootstrap.domains).toEqual([]);
    expect(bootstrap.env).toEqual({});
    expect(bootstrap).not.toHaveProperty("exports");
    expect(bootstrap).not.toHaveProperty("triggers");
  });

  it("has no silent deploy defaults, including direct root cf deploy", () => {
    vi.stubEnv("GITHUB_CLIENT_ID", "");
    for (const mode of ["deploy", "bootstrap"]) {
      expect(() => worker(mode)).toThrow("GITHUB_CLIENT_ID");
    }
    expect(() => worker(undefined)).toThrow("explicit --mode");
    expect(() => worker("example")).toThrow("Unsupported Worker mode");
  });

  it("enables dev AI only by explicit opt-in, never by deployment inputs", () => {
    vi.stubEnv("THINGS_DEV_AI", "");
    expect(localConfig.worker().env).not.toHaveProperty("AI");
    vi.stubEnv("THINGS_DEV_AI", "1");
    expect(localConfig.worker().env).toHaveProperty("AI", { type: "ai" });
    expect(worker("test").env).not.toHaveProperty("AI");
  });
});
