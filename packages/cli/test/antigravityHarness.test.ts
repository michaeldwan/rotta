// The `antigravity` adapter, against a fake `agy` that writes
// `~/.gemini/config/mcp_config.json` and copies the plugin into
// `~/.gemini/config/plugins/rotta`, as Antigravity 1.5.23 does. No real
// Antigravity config is read or changed.
import { assert, describe, it } from "@effect/vitest";
import { Effect, Path } from "effect";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
import { withServices } from "./services.ts";

const promise = <A>(run: () => Promise<A>) => Effect.promise(run);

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
  const answer = (program: string, args: ReadonlyArray<string>): CommandResult => {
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
                    ...(state.plugin.version !== undefined
                      ? { version: state.plugin.version }
                      : { version: "2026.12.5" }),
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
        version: state.plugin?.version ?? "2026.12.5",
      };
      copyPlugin(state.content ?? "skills");
      return ok();
    }
    throw new Error(`unexpected agy ${command}`);
  };
  const run: AdapterContext["run"] = (program, args) => Effect.sync(() => answer(program, args));
  return { state, calls, home, pluginDir, run, servers: () => servers };
};

const context = (
  agy: Awaited<ReturnType<typeof fakeAgy>> | undefined,
  source: IntegrationSource = { kind: "published" },
): AdapterContext => ({
  env: agy ? { HOME: agy.home } : {},
  source,
  relay: (harness) => {
    assert.strictEqual(harness, "antigravity");
    return relay;
  },
  which: (program) => Effect.succeed(agy && program === "agy" ? "/fake/bin/agy" : undefined),
  run: agy?.run ?? (() => Effect.sync(() => assert.fail("nothing to run"))),
});

const addRelay =
  "mcp add --env XDG_CONFIG_HOME=/home/me/.config rotta -- /fake/bin/node /fake/rotta/main.js mcp --harness antigravity";

describe("the antigravity adapter", () => {
  it.live("finds Antigravity on PATH", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* antigravity.detect(context(undefined)), {
        installed: false,
        reason: "no agy on PATH",
      });
      const agy = yield* promise(() => fakeAgy());
      assert.deepStrictEqual(yield* antigravity.detect(context(agy)), {
        installed: true,
        detail: "/fake/bin/agy",
      });
    }).pipe(withServices),
  );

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

  it.live("registers the relay, then leaves it alone", () =>
    Effect.gen(function* () {
      const agy = yield* promise(() => fakeAgy());
      const first = yield* antigravity.register(context(agy));
      assert.strictEqual(first.status, "changed");
      assert.match(first.detail, /^registered/);
      assert.deepStrictEqual(agy.calls, [addRelay]);

      agy.calls.length = 0;
      assert.strictEqual((yield* antigravity.register(context(agy))).status, "unchanged");
      assert.deepStrictEqual(agy.calls, []);
    }).pipe(withServices),
  );

  it.live("says whether its rotta server runs the relay, reading only", () =>
    Effect.gen(function* () {
      const read = antigravity.registration!;
      const cases: ReadonlyArray<readonly [Record<string, FakeServerEntry>, boolean, string]> = [
        [{ rotta: relayServer() }, true, "runs `/fake/bin/node"],
        [{}, false, "Antigravity has no rotta server"],
        [
          { rotta: relayServer({ command: "/bin/false", args: [] }) },
          false,
          "runs `/bin/false`, not",
        ],
        [{ rotta: relayServer({ disabled: true }) }, false, "is disabled"],
        [
          { rotta: { serverUrl: "https://rotta.example.com/mcp" } },
          false,
          "the server at https://rotta.example.com/mcp",
        ],
      ];
      for (const [servers, matches, detail] of cases) {
        const agy = yield* promise(() => fakeAgy({ servers }));
        const found = yield* read(context(agy));
        assert.strictEqual(found.matches, matches, detail);
        assert.include(found.detail, detail);
        assert.deepStrictEqual(agy.calls, []);
      }
    }).pipe(withServices),
  );

  it.live("replaces a URL server, an out-of-date relay, or a disabled relay", () =>
    Effect.gen(function* () {
      const fromUrl = yield* promise(() =>
        fakeAgy({ servers: { rotta: { serverUrl: "https://rotta.example.com/mcp" } } }),
      );
      const replaced = yield* antigravity.register(context(fromUrl));
      assert.strictEqual(replaced.status, "changed");
      assert.include(replaced.detail, "the server at https://rotta.example.com/mcp");
      assert.deepStrictEqual(fromUrl.calls, [addRelay]);

      for (const entry of [
        relayServer({ command: "/old/node" }),
        relayServer({ env: undefined }),
        relayServer({ args: [...relay.args.slice(0, -1), "codex"] }),
      ]) {
        const agy = yield* promise(() => fakeAgy({ servers: { rotta: entry } }));
        assert.strictEqual((yield* antigravity.register(context(agy))).status, "changed");
        assert.deepStrictEqual(agy.calls, [addRelay]);
      }

      const disabled = yield* promise(() =>
        fakeAgy({ servers: { rotta: relayServer({ disabled: true }) } }),
      );
      const enabled = yield* antigravity.register(context(disabled));
      assert.match(enabled.detail, /^enabled/);
      assert.deepStrictEqual(disabled.calls, [addRelay]);

      // A malformed server entry (e.g. non-array args) fails registration cleanly instead of throwing.
      const malformed = yield* promise(() => fakeAgy());
      yield* promise(async () => {
        const dir = join(malformed.home, ".gemini", "config");
        await mkdir(dir, { recursive: true });
        await writeFile(
          join(dir, "mcp_config.json"),
          JSON.stringify({ mcpServers: { rotta: { command: "rotta", args: { bad: true } } } }),
        );
      });
      const checked = yield* antigravity.registration!(context(malformed));
      assert.isFalse(checked.matches);
      assert.include(checked.detail, "malformed server entry");
      const fixed = yield* antigravity.register(context(malformed));
      assert.strictEqual(fixed.status, "changed");
      assert.include(fixed.detail, "malformed server entry");
      assert.deepStrictEqual(malformed.calls, [addRelay]);
    }).pipe(withServices),
  );

  it.live("installs the plugin from GitHub, then refreshes it, reporting only a change", () =>
    Effect.gen(function* () {
      const agy = yield* promise(() => fakeAgy());
      const fresh = yield* antigravity.installSkills(context(agy));
      assert.strictEqual(fresh.status, "changed");
      assert.deepStrictEqual(agy.calls, [
        "plugin list --json",
        `plugin install ${publishedPluginUrl}`,
      ]);

      agy.calls.length = 0;
      const again = yield* antigravity.installSkills(context(agy));
      assert.strictEqual(again.status, "unchanged");
      assert.deepStrictEqual(agy.calls, [
        "plugin list --json",
        `plugin install ${publishedPluginUrl}`,
      ]);

      agy.state.content = "skills, edited";
      const updated = yield* antigravity.installSkills(context(agy));
      assert.strictEqual(updated.status, "changed");
      assert.match(updated.detail, /^updated rotta/);
    }).pipe(withServices),
  );

  it.live("re-enables a disabled plugin after reinstalling it", () =>
    Effect.gen(function* () {
      const agy = yield* promise(() => fakeAgy({ plugin: { enabled: false } }));
      const result = yield* antigravity.installSkills(context(agy));
      assert.strictEqual(result.status, "changed");
      assert.include(result.detail, "enabled rotta");
      assert.deepStrictEqual(agy.calls, [
        "plugin list --json",
        `plugin install ${publishedPluginUrl}`,
        "plugin enable rotta",
      ]);
      assert.isTrue(agy.state.plugin?.enabled);
    }).pipe(withServices),
  );

  it.live("reads the installed plugin's version and disabled state", () =>
    Effect.gen(function* () {
      const read = antigravity.installedVersion!;
      const empty = yield* promise(() => fakeAgy());
      assert.isUndefined(yield* read(context(empty)));

      const active = yield* promise(() =>
        fakeAgy({ plugin: { enabled: true, version: "2026.12.5" } }),
      );
      const found = yield* read(context(active));
      assert.strictEqual(found?.integration, "rotta");
      assert.strictEqual(found?.version, "2026.12.5");
      assert.isUndefined(found?.disabled);

      const disabled = yield* promise(() =>
        fakeAgy({ plugin: { enabled: false, version: "2026.12.4" } }),
      );
      const disabledFound = yield* read(context(disabled));
      assert.strictEqual(disabledFound?.disabled, true);
      assert.include(disabledFound?.updateFix("2026.12.5") ?? "", "rotta setup");
    }).pipe(withServices),
  );

  it.live(
    "installs from a checkout's harness/antigravity and refuses one without plugin.json",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const root = yield* promise(() => tempDir("rotta-checkout-"));
        const agy = yield* promise(() => fakeAgy());
        const source: IntegrationSource = { kind: "checkout", root };
        const missing = yield* antigravity.installSkills(context(agy, source));
        assert.strictEqual(missing.status, "failed");
        assert.include(missing.detail, "isn't the rotta plugin for Antigravity");

        const pluginRoot = pluginSource(source, path);
        yield* promise(() => mkdir(pluginRoot, { recursive: true }));
        yield* promise(() => writeFile(join(pluginRoot, "plugin.json"), '{"name":"rotta"}'));
        const installed = yield* antigravity.installSkills(context(agy, source));
        assert.strictEqual(installed.status, "changed");
        assert.deepStrictEqual(agy.calls, ["plugin list --json", `plugin install ${pluginRoot}`]);
      }).pipe(withServices),
  );

  it.live("fails with Antigravity's output when a command fails", () =>
    Effect.gen(function* () {
      const agy = yield* promise(() => fakeAgy({ fail: `plugin install ${publishedPluginUrl}` }));
      const failed = yield* Effect.flip(antigravity.installSkills(context(agy)));
      assert.include(failed.message, "it broke");

      const badMcp = yield* promise(() => fakeAgy({ fail: addRelay }));
      const unlisted = yield* Effect.flip(antigravity.register(context(badMcp)));
      assert.include(unlisted.message, "exited 1: it broke");
    }).pipe(withServices),
  );

  it.live("removes the server and plugin, once", () =>
    Effect.gen(function* () {
      const agy = yield* promise(() =>
        fakeAgy({
          servers: { rotta: relayServer() },
          plugin: { enabled: true },
        }),
      );
      const removed = yield* antigravity.remove(context(agy));
      assert.strictEqual(removed.status, "changed");
      assert.deepStrictEqual(agy.calls, [
        "mcp remove rotta",
        "plugin list --json",
        "plugin uninstall rotta",
      ]);
      assert.deepStrictEqual(agy.servers(), {});
      assert.strictEqual(yield* installedDigest({ HOME: agy.home }), "");

      const again = yield* antigravity.remove(context(agy));
      assert.strictEqual(again.status, "unchanged");

      // A present non-object `rotta` entry (such as `null`) is still removed rather than treated as absent.
      const nonObject = yield* promise(() => fakeAgy());
      yield* promise(async () => {
        const dir = join(nonObject.home, ".gemini", "config");
        await mkdir(dir, { recursive: true });
        await writeFile(
          join(dir, "mcp_config.json"),
          JSON.stringify({ mcpServers: { rotta: null } }),
        );
      });
      const checked = yield* antigravity.registration!(context(nonObject));
      assert.isFalse(checked.matches);
      assert.include(checked.detail, "malformed server entry");
      const cleaned = yield* antigravity.remove(context(nonObject));
      assert.strictEqual(cleaned.status, "changed");
      assert.include(nonObject.calls, "mcp remove rotta");
    }).pipe(withServices),
  );

  /** A fake agy on PATH in a scratch home: records its arguments, lists nothing, and succeeds. */
  const agyOnPath = async () => {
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
    const env = { ...s.env, PATH: `${bin}:/usr/bin:/bin` };
    return { s, env, calls: async () => (await readFile(log, "utf8")).trim().split("\n") };
  };

  it.live("runs from rotta setup against an agy on PATH, registering XDG_CONFIG_HOME", () =>
    Effect.gen(function* () {
      const { s, env, calls } = yield* promise(() => agyOnPath());
      const report = yield* runSetup({
        env,
        cwd: s.home,
        url: "http://127.0.0.1:8787",
        cli: { kind: "script", runtime: process.execPath, script: main },
        adapters: [antigravity],
        log: () => {},
      });
      assert.strictEqual(report.ok, true);
      assert.strictEqual(report.harnesses[0]?.steps?.["register"]?.status, "changed");
      assert.strictEqual(report.harnesses[0]?.steps?.["skills"]?.status, "changed");
      assert.deepStrictEqual(yield* promise(() => calls()), [
        `mcp add --env XDG_CONFIG_HOME=${s.env["XDG_CONFIG_HOME"]} rotta -- ${process.execPath} ${main} mcp --harness antigravity`,
        "plugin list --json",
        `plugin install ${publishedPluginUrl}`,
        // The installed version, for the report.
        "plugin list --json",
      ]);
    }).pipe(withServices),
  );

  it.live("registers the binary setup copied into place, with no arguments before mcp", () =>
    Effect.gen(function* () {
      const { s, env, calls } = yield* promise(() => agyOnPath());
      const binary = join(yield* promise(() => s.directory("downloads")), "rotta-linux-x64");
      yield* promise(() => writeFile(binary, "a binary"));
      const report = yield* runSetup({
        env,
        cwd: s.home,
        url: "http://127.0.0.1:8787",
        cli: { kind: "binary", path: binary },
        adapters: [antigravity],
        log: () => {},
      });
      assert.strictEqual(report.ok, true);
      const fixed = join(s.env["XDG_DATA_HOME"]!, "rotta", "bin", "rotta");
      assert.strictEqual(report.relay?.command, fixed);
      assert.include(
        yield* promise(() => calls()),
        `mcp add --env XDG_CONFIG_HOME=${s.env["XDG_CONFIG_HOME"]} rotta -- ${fixed} mcp --harness antigravity`,
      );
    }).pipe(withServices),
  );

  it.live(
    "keeps harness/antigravity/skills identical to the canonical prefixed skills in harness/pi/skills",
    () =>
      Effect.gen(function* () {
        assert.deepStrictEqual(
          yield* readSkills(join(checkout, "harness", "antigravity", "skills")),
          yield* readSkills(join(checkout, ...skillsPath)),
        );
      }).pipe(withServices),
  );
});
