import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  deploymentKeys,
  loadSettings,
  namesByEmail,
  parseSettings,
  settingsEnv,
} from "../settings.ts";

const example = {
  THINGS_WORKER_NAME: "things-example",
  THINGS_DOMAIN: "things.example.com",
  GITHUB_CLIENT_ID: "Iv23liExampleClientId",
  PEOPLE: JSON.stringify([{ name: "ann", email: "ann@example.com" }]),
};

const scratch = (onTestFinished: (fn: () => void) => void) => {
  const dir = mkdtempSync(join(tmpdir(), "things-settings-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, ".env.cloudflare");
};

describe("deployment settings", () => {
  it("requires every input, including blank shell overrides", ({ onTestFinished }) => {
    const file = scratch(onTestFinished);
    writeFileSync(
      file,
      Object.entries(example)
        .map(([key, value]) => `${key}='${value}'`)
        .join("\n"),
    );
    expect(settingsEnv(loadSettings({}, file))).toEqual(example);
    expect(loadSettings({ THINGS_WORKER_NAME: "renamed" }, file).name).toBe("renamed");
    for (const key of deploymentKeys) {
      expect(() => loadSettings({ [key]: "" }, file)).toThrow(key);
      expect(() => parseSettings({ ...example, [key]: undefined })).toThrow(key);
    }
    // A complete shell configuration doesn't read even an unusable file.
    expect(settingsEnv(loadSettings(example, join(file, "missing")))).toEqual(example);
    expect(() => loadSettings({}, file + "-missing")).toThrow("THINGS_WORKER_NAME");
  });

  it("documents placeholders, not silent deployment defaults", () => {
    const text = readFileSync(
      new URL("../../../../.env.cloudflare.example", import.meta.url),
      "utf8",
    );
    expect(text).toContain("THINGS_WORKER_NAME=");
    expect(text).toContain("GITHUB_CLIENT_ID=<");
    expect(text).not.toMatch(/^(GITHUB_CLIENT_SECRET|COOKIE_SECRET)=/m);
  });

  it("rejects unsupported file fields without echoing keys or values", ({ onTestFinished }) => {
    const file = scratch(onTestFinished);
    writeFileSync(file, "untrusted-private-input=never-print-this");
    expect(() => loadSettings({}, file)).toThrow("unsupported fields");
    try {
      loadSettings({}, file);
    } catch (error) {
      expect(String(error)).not.toContain("untrusted-private-input");
      expect(String(error)).not.toContain("never-print-this");
    }
  });

  it("validates Worker names, hostnames, Client IDs and people", () => {
    for (const values of [
      { THINGS_WORKER_NAME: "" },
      { THINGS_WORKER_NAME: "name/with/path" },
      { THINGS_WORKER_NAME: "x".repeat(64) },
      { THINGS_DOMAIN: "https://things.example.com" },
      { THINGS_DOMAIN: "Things.example.com" },
      { GITHUB_CLIENT_ID: "<replace-me>" },
      { PEOPLE: "[]" },
      { PEOPLE: '{"secret":"never-print-this"}' },
      { PEOPLE: "never-print-this" },
      { PEOPLE: JSON.stringify([{ name: "ann", email: "bad" }]) },
      {
        PEOPLE: JSON.stringify([
          { name: "ann", email: "ann@example.com", "never-print-this": "private" },
        ]),
      },
      {
        PEOPLE: JSON.stringify([
          { name: "ann", email: "ann@example.com" },
          { name: "ann", email: "bob@example.com" },
        ]),
      },
      {
        PEOPLE: JSON.stringify([
          { name: "ann", email: "ann@example.com" },
          { name: "bob", email: "Ann@Example.com" },
        ]),
      },
    ]) {
      expect(() => parseSettings({ ...example, ...values })).toThrow(
        "Cloudflare deployment configuration",
      );
      try {
        parseSettings({ ...example, ...values });
      } catch (error) {
        expect(String(error)).not.toContain("never-print-this");
      }
    }
  });

  it("requires the Worker's own workers.dev URL and normalizes email lookup", () => {
    expect(
      parseSettings({ ...example, THINGS_DOMAIN: "things-example.team.workers.dev" }).domain,
    ).toBe("things-example.team.workers.dev");
    for (const domain of [
      "other.team.workers.dev",
      "team.workers.dev",
      "things-example.extra.team.workers.dev",
    ]) {
      expect(() => parseSettings({ ...example, THINGS_DOMAIN: domain })).toThrow(
        "Worker's own URL",
      );
    }
    expect(namesByEmail([{ name: "ann", email: "Ann@Example.com" }])).toEqual({
      "ann@example.com": "ann",
    });
  });
});
