// cloudflare.config.ts as cf evaluates it: with no mode for `cf dev`, and
// with a deployment's name for `cf deploy --mode <name>`.
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import config, { summaryModel } from "../../cloudflare.config.ts";

const deployments = fileURLToPath(new URL("../../deployments", import.meta.url));

const worker = (mode: string | undefined) =>
  config.worker({ mode, isPreview: false }) as {
    readonly name: string;
    readonly domains: ReadonlyArray<string>;
    readonly workersDev: boolean;
    readonly env: Record<string, { readonly type: string; readonly value?: string }>;
  };

describe("the Worker's config", () => {
  it("serves local development with no Access and no people", () => {
    const local = worker(undefined);
    expect(local.name).toBe("things");
    expect(local.domains).toEqual([]);
    expect(local.env["ACCESS_TEAM_DOMAIN"]!.value).toBe("");
    expect(local.env["ACCESS_AUD"]!.value).toBe("");
    expect(JSON.parse(local.env["PEOPLE"]!.value!)).toEqual({});
  });

  it("deploys a deployment from its settings file", () => {
    const example = worker("example");
    expect(example.name).toBe("things-example");
    expect(example.domains).toEqual(["things.example.com"]);
    expect(example.env["ACCESS_TEAM_DOMAIN"]!.value).toBe("example.cloudflareaccess.com");
    expect(example.env["ACCESS_AUD"]!.value).toBe(
      "the-application-aud-tag-mise-run-worker-access-prints",
    );
    expect(JSON.parse(example.env["PEOPLE"]!.value!)).toEqual({
      "ann@example.com": "ann",
      "bob@example.com": "bob",
    });
  });

  it("serves a workers.dev deployment on its workers.dev URL, not a custom domain", ({
    onTestFinished,
  }) => {
    const file = join(deployments, "test-workers-dev.json");
    const example = JSON.parse(readFileSync(join(deployments, "example.json"), "utf8"));
    writeFileSync(
      file,
      JSON.stringify({
        ...example,
        name: "test-workers-dev",
        domain: "test-workers-dev.team.workers.dev",
      }),
    );
    onTestFinished(() => rmSync(file));
    const deployed = worker("test-workers-dev");
    expect(deployed.domains).toEqual([]);
    expect(deployed.workersDev).toBe(true);
    expect(worker("example").workersDev).toBe(false);
    expect(worker(undefined).workersDev).toBe(false);
  });

  it("refuses a deployment it has no settings file for", () => {
    expect(() => worker("no-such-deployment")).toThrow("no-such-deployment.json");
    expect(() => worker("../example")).toThrow("name a file in packages/worker/deployments");
  });

  describe("Workers AI, which runs only on an account", () => {
    afterEach(() => vi.unstubAllEnvs());

    it("is bound in a deployment, with the summary model", () => {
      const example = worker("example");
      expect(example.env["AI"]).toMatchObject({ type: "ai" });
      expect(example.env["SUMMARY_MODEL"]!.value).toBe(summaryModel);
    });

    it("is bound under cf dev only with THINGS_DEV_AI=1", () => {
      vi.stubEnv("THINGS_DEV_AI", "");
      expect(worker(undefined).env["AI"]).toBeUndefined();
      expect(worker(undefined).env["SUMMARY_MODEL"]).toBeUndefined();
      vi.stubEnv("THINGS_DEV_AI", "1");
      expect(worker(undefined).env["AI"]).toMatchObject({ type: "ai" });
      expect(worker(undefined).env["SUMMARY_MODEL"]!.value).toBe(summaryModel);
    });
  });
});
