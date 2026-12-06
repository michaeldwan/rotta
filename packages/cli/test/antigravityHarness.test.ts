// The `antigravity` adapter, against a fake `agy` that writes
// `~/.gemini/config/mcp_config.json` and copies the plugin into
// `~/.gemini/config/plugins/rotta`, as Antigravity 1.5.23 does. No real
// Antigravity config is read or changed.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, describe, it } from "vitest";
import type {
  AdapterContext,
  CommandResult,
  IntegrationSource,
  RelayCommand,
} from "../src/harnesses/adapter.ts";
import {
  antigravity,
  installedDigest,
  mcpAddArguments,
  pluginSource,
  publishedPluginUrl,
} from "../src/harnesses/antigravity.ts";
import { runSetup } from "../src/setup.ts";
import { readSkills, skillsPath } from "../src/skills.ts";
import { scratchHome } from "./home.ts";
import { tempDir } from "./processes.ts";

const checkout = fileURLToPath(new URL("../../../", import.meta.url));
const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));

const relay: RelayCommand = {
  command: "/fake/bin/node",
  args: ["/fake/rotta/main.js", "mcp", "--harness", "antigravity"],
  env: { XDG_CONFIG_HOME: "/home/me/.config" },
};

interface FakeServerEntry {
  readonly command?: string | undefined;
  readonly args?: ReadonlyArray<string> | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly disabled?: boolean | undefined;
  readonly url?: string | undefined;
  readonly serverUrl?: string | undefined;
}

const relayServer = (overrides: Partial<FakeServerEntry> = {}): FakeServerEntry => ({
  command: relay.command,
  args: relay.args,
  env: relay.env,
  disabled: false,
  ...overrides,
});

/**
 * A fake `agy` keeping its MCP servers in `<home>/.gemini/config/mcp_config.json`
 * and its plugin copy in `<home>/.gemini/config/plugins/rotta`, recording each
 * call's arguments. `fail` makes the call with those arguments exit 1.
 */
const fakeAgy = async (
  state: {
    servers?: Record<string, FakeServerEntry>;
    plugin?: { enabled: boolean; version?: string } | undefined;
    content?: string;
    fail?: string;
  } = {},
) => {
  const home = await tempDir("rotta-agy-home-");
  const configDir = join(home, ".gemini", "config");
  const mcpFile = join(configDir, "mcp_config.json");
  const pluginDir = join(configDir, "plugins", "rotta");
  let servers: Record<string, FakeServerEntry> = { ...state.servers };
  const writeMcp = () => {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(mcpFile, JSON.stringify({ mcpServers: servers }, null, 2));
  };
  const copyPlugin = (content: string) => {
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, "SKILL.md"), content);
  };
  if (Object.keys(servers).length > 0) writeMcp();
  if (state.plugin) copyPlugin(state.content ?? "skills");
  const calls: Array<string> = [];
  const ok = (stdout = ""): CommandResult => ({ status: 0, stdout, stderr: "" });
  const run = (program: string, args: ReadonlyArray<string>): CommandResult => {
    assert.strictEqual(program, "/fake/bin/agy");
    const command = args.join(" ");
    calls.push(command);
    if (state.fail === command) return { status: 1, stdout: "", stderr: "it broke" };
    switch (command) {
      case "mcp remove rotta": {
        const { rotta: _, ...rest } = servers;
        servers = rest;
        writeMcp();
        return ok();
      }
      case "plugin list --json":
        return ok(
          JSON.stringify([
            { name: "other", enabled: true, version: "1.0.0" },
            ...(state.plugin
              ? [
                  {
                    name: "rotta",
                    enabled: state.plugin.enabled,
                    version: state.plugin.version ?? "2026.12.2",
                    path: pluginDir,
                  },
                ]
              : []),
          ]),
        );
      case "plugin enable rotta":
        if (state.plugin) state.plugin = { ...state.plugin, enabled: true };
        return ok();
      case "plugin uninstall rotta":
        state.plugin = undefined;
        rmSync(pluginDir, { recursive: true, force: true });
        return ok();
    }
    if (args[0] === "mcp" && args[1] === "add") {
      const dash = args.indexOf("--");
      const env: Record<string, string> = {};
      let serverName: string | undefined;
      for (let i = 2; i < dash; i++) {
        if (args[i] === "--env") {
          const [key, ...rest] = (args[++i] ?? "").split("=");
          if (key) env[key] = rest.join("=");
        } else {
          serverName = args[i];
        }
      }
      assert.strictEqual(serverName, "rotta");
      const [cmd, ...rest] = args.slice(dash + 1);
      servers = {
        ...servers,
        rotta: {
          command: cmd,
          args: rest,
          disabled: false,
          ...(Object.keys(env).length > 0 ? { env } : {}),
        },
      };
      writeMcp();
      return ok();
    }
    if (args[0] === "plugin" && args[1] === "install" && args.length === 3) {
      // As Antigravity does, reinstalling preserves a previously disabled state.
      state.plugin = {
        enabled: state.plugin ? state.plugin.enabled : true,
        version: state.plugin?.version ?? "2026.12.2",
      };
      copyPlugin(state.content ?? "skills");
      return ok();
    }
    throw new Error(`unexpected agy ${command}`);
  };
  return { state, calls, home, pluginDir, run, servers: () => servers };
};

const context = (
  agy: Awaited<ReturnType<typeof fakeAgy>> | undefined,
  source: IntegrationSource = { kind: "published" },
): AdapterContext => ({
  env: agy ? { HOME: agy.home } : {},
  source,
  paths: { node: relay.command, cli: relay.args[0]! },
  relay: (harness) => {
    assert.strictEqual(harness, "antigravity");
    return relay;
  },
  which: (program) => (agy && program === "agy" ? "/fake/bin/agy" : undefined),
  run: agy?.run ?? (() => assert.fail("nothing to run")),
});

const addRelay =
  "mcp add --env XDG_CONFIG_HOME=/home/me/.config rotta -- /fake/bin/node /fake/rotta/main.js mcp --harness antigravity";

describe("the antigravity adapter", () => {
  it("finds Antigravity on PATH", async () => {
    assert.deepStrictEqual(antigravity.detect(context(undefined)), {
      installed: false,
      reason: "no agy on PATH",
    });
    assert.deepStrictEqual(antigravity.detect(context(await fakeAgy())), {
      installed: true,
      detail: "/fake/bin/agy",
    });
  });

  it("puts --env flags before the server name", () => {
    assert.deepStrictEqual(mcpAddArguments({ ...relay, env: { A: "1", B: "x=y" } }), [
      "mcp",
      "add",
      "--env",
      "A=1",
      "--env",
      "B=x=y",
      "rotta",
      "--",
      relay.command,
      ...relay.args,
    ]);
    assert.deepStrictEqual(mcpAddArguments({ ...relay, env: {} }).slice(0, 4), [
      "mcp",
      "add",
      "rotta",
      "--",
    ]);
  });

  it("registers the relay, then leaves it alone", async () => {
    const agy = await fakeAgy();
    const first = await antigravity.register(context(agy));
    assert.strictEqual(first.status, "changed");
    assert.match(first.detail, /^registered/);
    assert.deepStrictEqual(agy.calls, [addRelay]);

    agy.calls.length = 0;
    assert.strictEqual((await antigravity.register(context(agy))).status, "unchanged");
    assert.deepStrictEqual(agy.calls, []);
  });

  it("replaces a URL server, an out-of-date relay, or a disabled relay", async () => {
    const fromUrl = await fakeAgy({
      servers: { rotta: { serverUrl: "https://rotta.example.com/mcp" } },
    });
    const replaced = await antigravity.register(context(fromUrl));
    assert.strictEqual(replaced.status, "changed");
    assert.include(replaced.detail, "the server at https://rotta.example.com/mcp");
    assert.deepStrictEqual(fromUrl.calls, [addRelay]);

    for (const entry of [
      relayServer({ command: "/old/node" }),
      relayServer({ env: undefined }),
      relayServer({ args: [...relay.args.slice(0, -1), "codex"] }),
    ]) {
      const agy = await fakeAgy({ servers: { rotta: entry } });
      assert.strictEqual((await antigravity.register(context(agy))).status, "changed");
      assert.deepStrictEqual(agy.calls, [addRelay]);
    }

    const disabled = await fakeAgy({ servers: { rotta: relayServer({ disabled: true }) } });
    const enabled = await antigravity.register(context(disabled));
    assert.match(enabled.detail, /^enabled/);
    assert.deepStrictEqual(disabled.calls, [addRelay]);
  });

  it("installs the plugin from GitHub, then refreshes it, reporting only a change", async () => {
    const agy = await fakeAgy();
    const fresh = await antigravity.installSkills(context(agy));
    assert.strictEqual(fresh.status, "changed");
    assert.deepStrictEqual(agy.calls, [
      "plugin list --json",
      `plugin install ${publishedPluginUrl}`,
    ]);

    agy.calls.length = 0;
    const again = await antigravity.installSkills(context(agy));
    assert.strictEqual(again.status, "unchanged");
    assert.deepStrictEqual(agy.calls, [
      "plugin list --json",
      `plugin install ${publishedPluginUrl}`,
    ]);

    agy.state.content = "skills, edited";
    const updated = await antigravity.installSkills(context(agy));
    assert.strictEqual(updated.status, "changed");
    assert.match(updated.detail, /^updated rotta/);
  });

  it("re-enables a disabled plugin after reinstalling it", async () => {
    const agy = await fakeAgy({ plugin: { enabled: false } });
    const result = await antigravity.installSkills(context(agy));
    assert.strictEqual(result.status, "changed");
    assert.include(result.detail, "enabled rotta");
    assert.deepStrictEqual(agy.calls, [
      "plugin list --json",
      `plugin install ${publishedPluginUrl}`,
      "plugin enable rotta",
    ]);
    assert.isTrue(agy.state.plugin?.enabled);
  });

  it("installs from a checkout's harness/antigravity and refuses one without plugin.json", async () => {
    const root = await tempDir("rotta-checkout-");
    const agy = await fakeAgy();
    const checkout: IntegrationSource = { kind: "checkout", root };
    const missing = await antigravity.installSkills(context(agy, checkout));
    assert.strictEqual(missing.status, "failed");
    assert.include(missing.detail, "isn't the rotta plugin for Antigravity");

    const pluginRoot = pluginSource(checkout);
    await mkdir(pluginRoot, { recursive: true });
    await writeFile(join(pluginRoot, "plugin.json"), '{"name":"rotta"}');
    const installed = await antigravity.installSkills(context(agy, checkout));
    assert.strictEqual(installed.status, "changed");
    assert.deepStrictEqual(agy.calls, ["plugin list --json", `plugin install ${pluginRoot}`]);
  });

  it("fails with Antigravity's output when a command fails", async () => {
    const agy = await fakeAgy({ fail: `plugin install ${publishedPluginUrl}` });
    const failed = await antigravity.installSkills(context(agy)).then(
      () => assert.fail("installed"),
      (error: Error) => error.message,
    );
    assert.include(failed, "it broke");

    const badMcp = await fakeAgy({ fail: addRelay });
    await antigravity.register(context(badMcp)).then(
      () => assert.fail("registered"),
      (error: Error) => assert.include(error.message, "exited 1: it broke"),
    );
  });

  it("removes the server and plugin, once", async () => {
    const agy = await fakeAgy({
      servers: { rotta: relayServer() },
      plugin: { enabled: true },
    });
    const removed = await antigravity.remove(context(agy));
    assert.strictEqual(removed.status, "changed");
    assert.deepStrictEqual(agy.calls, [
      "mcp remove rotta",
      "plugin list --json",
      "plugin uninstall rotta",
    ]);
    assert.deepStrictEqual(agy.servers(), {});
    assert.strictEqual(installedDigest({ HOME: agy.home }), "");

    const again = await antigravity.remove(context(agy));
    assert.strictEqual(again.status, "unchanged");
  });

  it("runs from rotta setup against an agy on PATH, registering XDG_CONFIG_HOME", async () => {
    const s = await scratchHome();
    const bin = await s.directory("bin");
    const log = join(s.home, "agy-calls");
    await writeFile(
      join(bin, "agy"),
      `#!/bin/sh
echo "$@" >> '${log}'
case "$*" in
  "plugin list --json") echo '[]' ;;
esac
exit 0
`,
    );
    await chmod(join(bin, "agy"), 0o755);
    const report = await runSetup({
      env: { ...s.env, PATH: `${bin}:/usr/bin:/bin` },
      cwd: s.home,
      url: "http://127.0.0.1:8787",
      paths: { node: process.execPath, cli: main },
      adapters: [antigravity],
      log: () => {},
    });
    assert.strictEqual(report.ok, true);
    assert.strictEqual(report.harnesses[0]?.steps?.["register"]?.status, "changed");
    assert.strictEqual(report.harnesses[0]?.steps?.["skills"]?.status, "changed");
    assert.deepStrictEqual((await readFile(log, "utf8")).trim().split("\n"), [
      `mcp add --env XDG_CONFIG_HOME=${s.env["XDG_CONFIG_HOME"]} rotta -- ${process.execPath} ${main} mcp --harness antigravity`,
      "plugin list --json",
      `plugin install ${publishedPluginUrl}`,
    ]);
  });

  it("keeps harness/antigravity/skills identical to the canonical prefixed skills in harness/pi/skills", () => {
    assert.deepStrictEqual(
      readSkills(join(checkout, "harness", "antigravity", "skills")),
      readSkills(join(checkout, ...skillsPath)),
    );
  });
});
