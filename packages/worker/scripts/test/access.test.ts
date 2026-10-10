// scripts/access.ts run as it's run for real, through the real cf CLI, against
// a fake account: cf's API calls are answered by fakeCloudflareApi.ts, and its
// login is a made-up token in a scratch HOME, so no test reaches Cloudflare.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it, type OnTestFinishedHandler } from "vitest";
import { parseSettings, type Settings } from "../settings.ts";
import type { FakeAccount, FakeRequest } from "./fakeCloudflareApi.ts";

const script = fileURLToPath(new URL("../access.ts", import.meta.url));
const fakeApi = fileURLToPath(new URL("./fakeCloudflareApi.ts", import.meta.url));
const example = fileURLToPath(new URL("../../deployments/example.json", import.meta.url));
const secret = "github-client-secret-for-tests";
// The fake account's Access team domain (fakeCloudflareApi.ts).
const teamDomain = "fake-team.cloudflareaccess.com";
const execFileAsync = promisify(execFile);

const settings: Settings = {
  name: "things",
  domain: "things.example.com",
  githubClientId: "Iv23-test-client",
  people: [
    { name: "md", email: "md@example.com" },
    { name: "ann", email: "ann@example.com" },
  ],
};

/** A scratch directory with a settings file and a fake account to run the script against. */
const scratch = (
  onTestFinished: (handler: OnTestFinishedHandler) => void,
  account: Partial<FakeAccount> = {},
) => {
  const dir = mkdtempSync(join(tmpdir(), "things-access-test-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "home"));
  const state = join(dir, "account.json");
  const settingsPath = join(dir, "things.json");
  writeFileSync(
    state,
    JSON.stringify({ identity_providers: [], policies: [], apps: [], next: 1, ...account }),
  );
  writeFileSync(settingsPath, JSON.stringify(settings));
  return {
    settingsPath,
    /** Runs the script to its exit, with its status and output. */
    run: async (args: ReadonlyArray<string>, env: Record<string, string> = {}) => {
      try {
        const { stdout, stderr } = await execFileAsync(process.execPath, [script, ...args], {
          cwd: dir,
          env: {
            PATH: process.env["PATH"]!,
            HOME: join(dir, "home"),
            CLOUDFLARE_API_TOKEN: "fake-token",
            CLOUDFLARE_ACCOUNT_ID: "fake-account",
            FAKE_CLOUDFLARE_ACCOUNT: "fake-account",
            FAKE_CLOUDFLARE_STATE: state,
            NODE_OPTIONS: `--import ${fakeApi}`,
            DO_NOT_TRACK: "1",
            ...env,
          },
        });
        return { status: 0, stdout, stderr };
      } catch (error) {
        const failed = error as { code: number; stdout: string; stderr: string };
        return { status: failed.code, stdout: failed.stdout, stderr: failed.stderr };
      }
    },
    account: (): FakeAccount => JSON.parse(readFileSync(state, "utf8")),
    setAccount: (next: FakeAccount) => writeFileSync(state, JSON.stringify(next)),
    writeSettings: (next: unknown) => writeFileSync(settingsPath, JSON.stringify(next)),
    requests: (): Array<FakeRequest> =>
      existsSync(`${state}.requests`)
        ? readFileSync(`${state}.requests`, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : [],
  };
};

const writes = (requests: ReadonlyArray<FakeRequest>) =>
  requests.filter((request) => request.method !== "GET");

// Each script starts several cf processes in parallel; keep these tests serial
// so CLI startup doesn't exhaust the CI runner's CPUs and hit test timeouts.
describe("applying a deployment's Access settings", () => {
  it("plans the identity provider, policy and application on a dry run, changing nothing", async ({
    expect,
    onTestFinished,
  }) => {
    const env = scratch(onTestFinished);
    const result = await env.run([env.settingsPath]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`identity provider "things GitHub": create`);
    expect(result.stdout).toContain(
      `policy "things people": create, Allow md@example.com, ann@example.com`,
    );
    expect(result.stdout).toContain(`application "things": create, on things.example.com`);
    expect(result.stdout).toContain("dry run");
    expect(result.stdout).toContain("THINGS_GITHUB_CLIENT_SECRET");
    expect(env.requests().length).toBeGreaterThan(0);
    expect(writes(env.requests())).toEqual([]);
  });

  it("creates them with --apply, then finds nothing to change, past the first page of a list", async ({
    expect,
    onTestFinished,
  }) => {
    const others = Array.from({ length: 130 }, (_, i) => ({
      id: `other-${i}`,
      name: `other ${i}`,
    }));
    const env = scratch(onTestFinished, { policies: others });
    const applied = await env.run([env.settingsPath, "--apply"], {
      THINGS_GITHUB_CLIENT_SECRET: secret,
    });
    expect(applied.status, applied.stderr).toBe(0);
    expect(applied.stdout + applied.stderr).not.toContain(secret);

    const account = env.account();
    expect(account.identity_providers).toEqual([
      {
        id: expect.any(String),
        name: "things GitHub",
        type: "github",
        config: { client_id: "Iv23-test-client", client_secret: secret },
      },
    ]);
    const policy = account.policies.find((p) => p.name === "things people")!;
    expect(policy).toMatchObject({
      decision: "allow",
      include: [{ email: { email: "md@example.com" } }, { email: { email: "ann@example.com" } }],
      exclude: [],
      require: [],
    });
    const idp = account.identity_providers[0]!;
    expect(account.apps).toEqual([
      {
        id: expect.any(String),
        aud: expect.any(String),
        name: "things",
        domain: "things.example.com",
        type: "self_hosted",
        allowed_idps: [idp.id],
        auto_redirect_to_identity: true,
        policies: [{ id: policy.id, precedence: 1 }],
        oauth_configuration: {
          enabled: true,
          dynamic_client_registration: {
            enabled: true,
            allow_any_on_localhost: true,
            allow_any_on_loopback: true,
            allowed_uris: [],
          },
        },
      },
    ]);
    const aud = String(account.apps[0]!["aud"]);
    expect(applied.stdout).toContain(`Access team domain ("teamDomain"): ${teamDomain}`);
    expect(applied.stdout).toContain(`Application AUD tag ("aud"): ${aud}`);
    expect(applied.stdout).toContain("set it before deploying");

    const before = env.requests().length;
    // With the account's team domain and AUD in the file, it has nothing to say.
    env.writeSettings({ ...settings, teamDomain, aud });
    for (const args of [[env.settingsPath], [env.settingsPath, "--apply"]]) {
      const again = await env.run(args);
      expect(again.status, again.stderr).toBe(0);
      expect(again.stdout).toContain("No changes");
      expect(again.stdout).not.toContain("set it before deploying");
    }
    expect(writes(env.requests().slice(before))).toEqual([]);
  });

  it("puts back the policy and application after they drift, without the secret", async ({
    expect,
    onTestFinished,
  }) => {
    const env = scratch(onTestFinished);
    expect(
      (await env.run([env.settingsPath, "--apply"], { THINGS_GITHUB_CLIENT_SECRET: secret }))
        .status,
    ).toBe(0);
    const account = env.account();
    const policy = account.policies[0]!;
    policy["include"] = [
      { email: { email: "md@example.com" } },
      { email: { email: "stranger@example.com" } },
      { everyone: {} },
    ];
    policy["require"] = [{ email_domain: { domain: "example.com" } }];
    const app = account.apps[0]!;
    app["policies"] = [...(app["policies"] as Array<unknown>), { id: "other", precedence: 2 }];
    app["oauth_configuration"] = { enabled: false };
    app["auto_redirect_to_identity"] = false;
    env.setAccount(account);

    const planned = await env.run([env.settingsPath]);
    expect(planned.status, planned.stderr).toBe(0);
    expect(planned.stdout).toContain(`identity provider "things GitHub": no changes`);
    expect(planned.stdout).toContain("add ann@example.com");
    expect(planned.stdout).toContain("remove stranger@example.com");
    expect(planned.stdout).toContain("remove 1 include rule(s) other than an email");
    expect(planned.stdout).toContain("remove its require rules");
    expect(planned.stdout).toContain(`use only policy "things people"`);
    expect(planned.stdout).toContain("Managed OAuth");
    expect(planned.stdout).toContain("straight to GitHub");
    expect(planned.stdout).toContain("2 change(s)");

    const applied = await env.run([env.settingsPath, "--apply"]);
    expect(applied.status, applied.stderr).toBe(0);
    const again = await env.run([env.settingsPath]);
    expect(again.stdout).toContain("No changes");
    expect(env.account().policies[0]!["include"]).toHaveLength(2);
  });

  it("recreates a policy deleted by hand and points the application at it", async ({
    expect,
    onTestFinished,
  }) => {
    const env = scratch(onTestFinished);
    expect(
      (await env.run([env.settingsPath, "--apply"], { THINGS_GITHUB_CLIENT_SECRET: secret }))
        .status,
    ).toBe(0);
    const account = env.account();
    account.policies = [];
    env.setAccount(account);

    const applied = await env.run([env.settingsPath, "--apply"]);
    expect(applied.status, applied.stderr).toBe(0);
    expect(applied.stdout).toContain(`policy "things people": create`);
    expect(applied.stdout).toContain(`use only policy "things people"`);
    const after = env.account();
    expect(after.apps[0]!["policies"]).toEqual([{ id: after.policies[0]!.id, precedence: 1 }]);
    expect((await env.run([env.settingsPath])).stdout).toContain("No changes");
  });

  it("updates the identity provider's client ID, with the secret", async ({
    expect,
    onTestFinished,
  }) => {
    const env = scratch(onTestFinished);
    expect(
      (await env.run([env.settingsPath, "--apply"], { THINGS_GITHUB_CLIENT_SECRET: secret }))
        .status,
    ).toBe(0);
    env.writeSettings({ ...settings, githubClientId: "Iv23-new-client" });

    const before = env.requests().length;
    const refused = await env.run([env.settingsPath, "--apply"]);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("THINGS_GITHUB_CLIENT_SECRET");
    expect(writes(env.requests().slice(before))).toEqual([]);

    const applied = await env.run([env.settingsPath, "--apply"], {
      THINGS_GITHUB_CLIENT_SECRET: "new",
    });
    expect(applied.status, applied.stderr).toBe(0);
    expect(applied.stdout).toContain(`client ID "Iv23-test-client" to "Iv23-new-client"`);
    expect(env.account().identity_providers[0]!["config"]).toEqual({
      client_id: "Iv23-new-client",
      client_secret: "new",
    });
  });

  it("refuses to apply without the secret when the identity provider is new, changing nothing", async ({
    expect,
    onTestFinished,
  }) => {
    const env = scratch(onTestFinished);
    const result = await env.run([env.settingsPath, "--apply"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("THINGS_GITHUB_CLIENT_SECRET");
    expect(writes(env.requests())).toEqual([]);
  });

  it("uses an identity provider the file names as it is, without its secret", async ({
    expect,
    onTestFinished,
  }) => {
    const github = { id: "idp-1", name: "GitHub", type: "github", config: { client_id: "Ov23" } };
    const env = scratch(onTestFinished, { identity_providers: [github] });
    const { githubClientId: _, ...rest } = settings;
    env.writeSettings({ ...rest, identityProvider: "GitHub" });
    const applied = await env.run([env.settingsPath, "--apply"]);
    expect(applied.status, applied.stderr).toBe(0);
    expect(applied.stdout).toContain(`identity provider "GitHub": exists, used as it is`);
    const account = env.account();
    expect(account.identity_providers).toEqual([github]);
    expect(account.apps[0]).toMatchObject({ allowed_idps: ["idp-1"] });
    expect(writes(env.requests()).some((r) => r.path.includes("identity_providers"))).toBe(false);
    const again = await env.run([env.settingsPath]);
    expect(again.stdout).toContain("No changes");
  });

  it("refuses to use an identity provider the account doesn't have", async ({
    expect,
    onTestFinished,
  }) => {
    const env = scratch(onTestFinished);
    const { githubClientId: _, ...rest } = settings;
    env.writeSettings({ ...rest, identityProvider: "GitHub" });
    const result = await env.run([env.settingsPath, "--apply"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`no Access identity provider named "GitHub"`);
    expect(writes(env.requests())).toEqual([]);
  });

  it("refuses two policies of the same name", async ({ expect, onTestFinished }) => {
    const twice = [
      { id: "p1", name: "things people" },
      { id: "p2", name: "things people" },
    ];
    const env = scratch(onTestFinished, { policies: twice });
    const result = await env.run([env.settingsPath, "--apply"], {
      THINGS_GITHUB_CLIENT_SECRET: secret,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`there are 2 Access policy objects named "things people"`);
    expect(writes(env.requests())).toEqual([]);
  });

  it("refuses a domain another application is on", async ({ expect, onTestFinished }) => {
    const env = scratch(onTestFinished, {
      apps: [{ id: "a1", name: "legacy", domain: "things.example.com" }],
    });
    const result = await env.run([env.settingsPath, "--apply"], {
      THINGS_GITHUB_CLIENT_SECRET: secret,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`"legacy" is already on things.example.com`);
    expect(writes(env.requests())).toEqual([]);
  });

  it("refuses bad settings before reading the account, and bad arguments", async ({
    expect,
    onTestFinished,
  }) => {
    const env = scratch(onTestFinished);
    env.writeSettings({ ...settings, domain: "https://things.example.com" });
    const result = await env.run([env.settingsPath]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`"domain" must be a lowercase hostname`);
    expect(env.requests()).toEqual([]);
    expect((await env.run([])).status).toBe(2);
    expect((await env.run([env.settingsPath, "extra"])).status).toBe(2);
  });
});

describe("a deployment's settings file", () => {
  it("parses the example", () => {
    const parsed = parseSettings(readFileSync(example, "utf8"), example);
    expect(parsed.people.length).toBeGreaterThan(0);
  });

  it("names every problem", () => {
    const text = JSON.stringify({
      name: "",
      domain: "Things.Example.com",
      people: [
        { name: "md", email: "md@example.com" },
        { name: "md", email: "MD@example.com", role: "admin" },
        { name: "ann", email: "not an email" },
      ],
      teamDomain: "https://team.cloudflareaccess.com",
      aud: "",
      extra: true,
    });
    const problems = (() => {
      try {
        parseSettings(text, "bad.json");
        return "";
      } catch (error) {
        return (error as Error).message;
      }
    })();
    for (const problem of [
      "bad.json:",
      `unknown key "extra"`,
      `"name" must be a nonempty string`,
      `"domain" must be a lowercase hostname`,
      `set exactly one of "githubClientId"`,
      `people[1]: unknown key "role"`,
      `people[1]: the name "md" is listed twice`,
      "people[1]: the email MD@example.com is listed twice",
      `people[2]: "email" must be an email address`,
      `"teamDomain" must be a lowercase hostname`,
      `"aud" must be the Access application's AUD tag`,
    ]) {
      expect(problems).toContain(problem);
    }
  });

  it("needs at least one person", () => {
    const text = JSON.stringify({ ...settings, people: [] });
    expect(() => parseSettings(text, "empty.json")).toThrow(`"people" must list at least one`);
  });

  it("takes exactly one identity provider", () => {
    const both = JSON.stringify({ ...settings, identityProvider: "GitHub" });
    expect(() => parseSettings(both, "both.json")).toThrow(`set exactly one of "githubClientId"`);
  });

  it("takes a workers.dev domain only as the Worker's own URL", () => {
    const own = { ...settings, domain: "things.team.workers.dev" };
    expect(parseSettings(JSON.stringify(own), "own.json").domain).toBe(own.domain);
    for (const domain of [
      "other.team.workers.dev",
      "things.workers.dev",
      "a.things.team.workers.dev",
    ]) {
      const text = JSON.stringify({ ...settings, domain });
      expect(() => parseSettings(text, "bad.json")).toThrow("<name>.<subdomain>.workers.dev");
    }
  });
});
