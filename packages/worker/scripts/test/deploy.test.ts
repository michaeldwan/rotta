import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deploy, deploymentEnv, parseDeployArgs } from "../deploy.ts";
import { loadSettings } from "../settings.ts";

const options = { bootstrap: true, dryRun: false };
const values = {
  THINGS_WORKER_NAME: "things-example",
  THINGS_DOMAIN: "things.example.com",
  GITHUB_CLIENT_ID: "Iv23liExampleClientId",
  PEOPLE: JSON.stringify([{ name: "ann", email: "ann@example.com" }]),
};
beforeEach(() => {
  for (const [key, value] of Object.entries(values)) vi.stubEnv(key, value);
});
afterEach(() => vi.unstubAllEnvs());

describe("Worker deployment", () => {
  it("accepts no required arguments and only supported flags", () => {
    expect(parseDeployArgs([])).toEqual({ bootstrap: false, dryRun: false });
    expect(parseDeployArgs(["--dry-run"])).toEqual({ bootstrap: false, dryRun: true });
    expect(parseDeployArgs(["--bootstrap", "--dry-run"])).toEqual({ ...options, dryRun: true });
    for (const args of [["example"], ["--production"], ["--dry-run", "--dry-run"]])
      expect(() => parseDeployArgs(args)).toThrow("usage:");
  });

  it("passes only validated deployment inputs, not inherited THINGS_* or auth secrets", () => {
    expect(
      deploymentEnv(loadSettings(), {
        PATH: "/bin",
        THINGS_DEV_AI: "1",
        THINGS_PROJECT: "live",
        THINGS_DIR: "/live",
        THINGS_WORKER_BOOTSTRAP: "1",
        THINGS_CONFIG: "private",
        PEOPLE: "wrong",
        GITHUB_CLIENT_ID: "wrong",
        GITHUB_CLIENT_SECRET: "private",
        COOKIE_SECRET: "private",
        DEV_EMAIL: "live@example.com",
        SUMMARY_MODEL: "wrong",
        PI_RPC_SUBAGENT_CHILD: "1",
      }),
    ).toEqual({ PATH: "/bin", PI_RPC_SUBAGENT_CHILD: "1", ...values });
  });

  it("deploys normally without a separate account lookup", async () => {
    const search = vi.fn();
    const run = vi.fn().mockResolvedValue(undefined);
    await deploy({ ...options, bootstrap: false }, search, run);
    expect(search).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledExactlyOnceWith(
      ["deploy", "--mode", "deploy"],
      expect.objectContaining(values),
    );
  });

  it("only builds on dry-run, including bootstrap, without accessing the account", async () => {
    const search = vi.fn();
    const run = vi.fn().mockResolvedValue(undefined);
    await deploy({ ...options, dryRun: true }, search, run);
    expect(search).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledExactlyOnceWith(
      ["deploy", "--mode", "bootstrap", "--dry-run"],
      expect.objectContaining(values),
    );
    await deploy({ ...options, bootstrap: false, dryRun: true }, search, run);
    expect(search).not.toHaveBeenCalled();
    expect(run).toHaveBeenLastCalledWith(
      ["deploy", "--mode", "deploy", "--dry-run"],
      expect.objectContaining(values),
    );
  });

  it("bootstraps only when the exact Worker name doesn't exist", async () => {
    const search = vi.fn().mockResolvedValue([{ script_name: "things-example-other" }]);
    const run = vi.fn().mockResolvedValue(undefined);
    await deploy(options, search, run);
    expect(search).toHaveBeenCalledExactlyOnceWith([
      "workers",
      "scripts",
      "search",
      "--name",
      "things-example",
      "--per-page",
      "100",
      "--page",
      "1",
    ]);
    expect(run).toHaveBeenCalledExactlyOnceWith(
      ["deploy", "--mode", "bootstrap"],
      expect.objectContaining(values),
    );
    search.mockResolvedValue([{ script_name: "things-example" }]);
    run.mockClear();
    await expect(deploy(options, search, run)).rejects.toThrow("already exists");
    expect(run).not.toHaveBeenCalled();
  });

  it("checks every search page before bootstrapping", async () => {
    const search = vi
      .fn()
      .mockResolvedValueOnce(Array.from({ length: 100 }, (_, i) => ({ script_name: `other-${i}` })))
      .mockResolvedValueOnce([{ script_name: "things-example" }]);
    const run = vi.fn();
    await expect(deploy(options, search, run)).rejects.toThrow("already exists");
    expect(search).toHaveBeenCalledTimes(2);
    expect(run).not.toHaveBeenCalled();
  });

  it("refuses account failures, malformed replies, or missing settings before running cf deploy", async () => {
    const run = vi.fn();
    for (const result of [null, {}, [{ name: "wrong shape" }]]) {
      await expect(deploy(options, vi.fn().mockResolvedValue(result), run)).rejects.toThrow(
        "no script list",
      );
    }
    await expect(
      deploy(options, vi.fn().mockRejectedValue(new Error("account unavailable")), run),
    ).rejects.toThrow("account unavailable");
    vi.stubEnv("GITHUB_CLIENT_ID", "");
    const search = vi.fn();
    await expect(deploy(options, search, run)).rejects.toThrow("GITHUB_CLIENT_ID");
    expect(search).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });
});
