// The `codex` adapter, against a fake `codex` that keeps its MCP servers,
// marketplace and plugin in memory, as Codex 0.173.0 lists them, and copies
// the plugin into a temporary CODEX_HOME's cache, as Codex does. No real
// Codex is read or changed.
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { mkdirSync, writeFileSync } from "node:fs";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AdapterContext,
  CommandResult,
  IntegrationSource,
  RelayCommand,
} from "../src/harnesses/adapter.ts";
import { codexAdapter, installedDigest, mcpAddArguments } from "../src/harnesses/codex.ts";
import { runSetup } from "../src/setup.ts";
import { scratchHome } from "./home.ts";
import { tempDir } from "./processes.ts";
import { withServices } from "./services.ts";

const promise = <A>(run: () => Promise<A>) => Effect.promise(run);

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));

const relay: RelayCommand = {
  command: "/fake/bin/node",
  args: ["/fake/rotta/main.js", "mcp", "--harness", "codex"],
  env: { XDG_CONFIG_HOME: "/home/me/.config" },
};

interface FakeServer {
  readonly name: string;
  readonly enabled: boolean;
  readonly transport: Record<string, unknown>;
}

interface FakeMarketplace {
  readonly name: string;
  readonly root: string;
  readonly marketplaceSource: { readonly sourceType: string; readonly source: string };
}

/** The [mcp_servers.rotta] table `scripts/install-codex` wrote, as `codex mcp list` shows it. */
const urlServer: FakeServer = {
  name: "rotta",
  enabled: true,
  transport: { type: "streamable_http", url: "https://rotta.example.com/mcp" },
};

const relayServer = (
  transport: Partial<Record<"command" | "args" | "env", unknown>> = {},
  enabled = true,
): FakeServer => ({
  name: "rotta",
  enabled,
  transport: {
    type: "stdio",
    command: relay.command,
    args: relay.args,
    env: relay.env,
    env_vars: [],
    cwd: null,
    ...transport,
  },
});

const local = (root: string): FakeMarketplace => ({
  name: "rotta",
  root,
  marketplaceSource: { sourceType: "local", source: root },
});

const github: FakeMarketplace = {
  name: "rotta",
  root: "/home/me/.codex/.tmp/marketplaces/rotta",
  marketplaceSource: { sourceType: "git", source: "https://github.com/michaeldwan/rotta.git" },
};

/**
 * A fake `codex` keeping `state` in memory and recording each call's
 * arguments. `plugin add` copies `content` into CODEX_HOME's cache. `fail`
 * makes the call with those arguments exit 1.
 */
const fakeCodex = async (
  state: {
    servers?: Array<FakeServer>;
    marketplace?: FakeMarketplace | undefined;
    plugin?: { enabled: boolean } | undefined;
    content?: string;
    fail?: string;
  } = {},
) => {
  const codexHome = await tempDir("rotta-codex-home-");
  const cache = join(codexHome, "plugins", "cache", "rotta", "rotta", "2026.12.1");
  const copy = (content: string) => {
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, "SKILL.md"), content);
  };
  if (state.plugin) copy(state.content ?? "skills");
  const calls: Array<string> = [];
  let servers = state.servers ?? [];
  const ok = (stdout = ""): CommandResult => ({ status: 0, stdout, stderr: "" });
  const answer = (program: string, args: ReadonlyArray<string>): CommandResult => {
    assert.strictEqual(program, "/fake/bin/codex");
    const command = args.join(" ");
    calls.push(command);
    if (state.fail === command) return { status: 1, stdout: "", stderr: "it broke" };
    switch (command) {
      case "mcp list --json":
        return ok(JSON.stringify(servers));
      case "mcp remove rotta":
        servers = servers.filter((server) => server.name !== "rotta");
        return ok();
      case "plugin marketplace list --json":
        return ok(JSON.stringify({ marketplaces: state.marketplace ? [state.marketplace] : [] }));
      case "plugin list --json":
        // Codex lists an installed plugin only while its marketplace is there.
        return ok(
          JSON.stringify({
            installed: [
              { pluginId: "other@elsewhere", enabled: true },
              ...(state.plugin && state.marketplace
                ? [{ pluginId: "rotta@rotta", version: "2026.12.1", ...state.plugin }]
                : []),
            ],
            available: [],
          }),
        );
      case "plugin marketplace remove rotta":
        // As Codex does, this leaves the plugin enabled and cached.
        state.marketplace = undefined;
        return ok();
      case "plugin marketplace upgrade rotta":
        return ok();
      case "plugin add rotta@rotta":
        assert.isDefined(state.marketplace, "added with no marketplace");
        state.plugin = { enabled: true };
        copy(state.content ?? "skills");
        return ok();
      case "plugin remove rotta@rotta":
        state.plugin = undefined;
        return ok();
    }
    if (command.startsWith("mcp add rotta ")) {
      const dash = args.indexOf("--");
      const env = Object.fromEntries(
        args
          .slice(3, dash)
          .flatMap((arg, i, all) => (all[i - 1] === "--env" ? [arg.split("=")] : [])),
      );
      const [cmd, ...rest] = args.slice(dash + 1);
      servers = [
        ...servers.filter((server) => server.name !== "rotta"),
        relayServer({ command: cmd, args: rest, env: Object.keys(env).length > 0 ? env : null }),
      ];
      return ok();
    }
    if (command.startsWith("plugin marketplace add ")) {
      const source = args[3]!;
      state.marketplace = source.startsWith("/")
        ? local(source)
        : {
            ...github,
            marketplaceSource: { sourceType: "git", source: `https://github.com/${source}.git` },
          };
      return ok();
    }
    throw new Error(`unexpected codex ${command}`);
  };
  const run = (program: string, args: ReadonlyArray<string>) =>
    Effect.sync(() => answer(program, args));
  return { state, calls, codexHome, run, servers: () => servers };
};

const context = (
  codex: Awaited<ReturnType<typeof fakeCodex>> | undefined,
  source: IntegrationSource = { kind: "published" },
): AdapterContext => ({
  env: codex ? { CODEX_HOME: codex.codexHome } : {},
  source,
  relay: (harness) => {
    assert.strictEqual(harness, "codex");
    return relay;
  },
  which: (program) => Effect.succeed(codex && program === "codex" ? "/fake/bin/codex" : undefined),
  run: codex?.run ?? (() => assert.fail("nothing to run")),
});

const addRelay =
  "mcp add rotta --env XDG_CONFIG_HOME=/home/me/.config -- /fake/bin/node /fake/rotta/main.js mcp --harness codex";

describe("the codex adapter", () => {
  it.live("reads the installed plugin's version from codex plugin list", () =>
    Effect.gen(function* () {
      const read = codexAdapter.installedVersion!;
      assert.isUndefined(yield* read(context(yield* promise(() => fakeCodex()))));
      const codex = yield* promise(() =>
        fakeCodex({ marketplace: github, plugin: { enabled: true } }),
      );
      const found = yield* read(context(codex));
      assert.strictEqual(found?.integration, "rotta@rotta");
      assert.strictEqual(found?.version, "2026.12.1");
      assert.include(found?.updateFix("2026.12.3"), "rotta@rotta 2026.12.3");
      assert.isUndefined(found?.disabled);
      const off = yield* read(
        context(
          yield* promise(() => fakeCodex({ marketplace: github, plugin: { enabled: false } })),
        ),
      );
      assert.isTrue(off?.disabled);
    }).pipe(withServices),
  );

  it.live("finds Codex on PATH", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* codexAdapter.detect(context(undefined)), {
        installed: false,
        reason: "no codex on PATH",
      });
      const codex = yield* promise(() => fakeCodex());
      assert.deepStrictEqual(yield* codexAdapter.detect(context(codex)), {
        installed: true,
        detail: "/fake/bin/codex",
      });
    }).pipe(withServices),
  );

  it("puts the relay's variables before its command", () => {
    assert.deepStrictEqual(mcpAddArguments({ ...relay, env: { A: "1", B: "x=y" } }), [
      "mcp",
      "add",
      "rotta",
      "--env",
      "A=1",
      "--env",
      "B=x=y",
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
      const codex = yield* promise(() => fakeCodex());
      const first = yield* codexAdapter.register(context(codex));
      assert.strictEqual(first.status, "changed");
      assert.match(first.detail, /^registered/);
      assert.deepStrictEqual(codex.calls, ["mcp list --json", addRelay]);

      codex.calls.length = 0;
      assert.strictEqual((yield* codexAdapter.register(context(codex))).status, "unchanged");
      assert.deepStrictEqual(codex.calls, ["mcp list --json"]);
    }).pipe(withServices),
  );

  it.live("says whether its rotta server runs the relay, reading only", () =>
    Effect.gen(function* () {
      const read = codexAdapter.registration!;
      const cases: ReadonlyArray<readonly [Array<FakeServer>, boolean, string]> = [
        [[relayServer()], true, "runs `/fake/bin/node"],
        [[], false, "Codex has no rotta server"],
        [[relayServer({ command: "/bin/false", args: [] })], false, "runs `/bin/false`, not"],
        [[relayServer({}, false)], false, "is disabled"],
        [[urlServer], false, "the server at https://rotta.example.com/mcp"],
      ];
      for (const [servers, matches, detail] of cases) {
        const codex = yield* promise(() => fakeCodex({ servers }));
        const found = yield* read(context(codex));
        assert.strictEqual(found.matches, matches, detail);
        assert.include(found.detail, detail);
        assert.deepStrictEqual(codex.calls, ["mcp list --json"]);
      }
    }).pipe(withServices),
  );

  it.live("replaces the URL server install-codex wrote, and an out-of-date or disabled relay", () =>
    Effect.gen(function* () {
      const fromUrl = yield* promise(() => fakeCodex({ servers: [urlServer] }));
      const replaced = yield* codexAdapter.register(context(fromUrl));
      assert.strictEqual(replaced.status, "changed");
      assert.include(replaced.detail, "the server at https://rotta.example.com/mcp");
      assert.deepStrictEqual(fromUrl.calls, ["mcp list --json", addRelay]);
      assert.strictEqual(fromUrl.servers().length, 1);

      for (const server of [
        relayServer({ command: "/old/node" }),
        relayServer({ env: null }),
        relayServer({ args: [...relay.args.slice(0, -1), "pi"] }),
      ]) {
        const codex = yield* promise(() => fakeCodex({ servers: [server] }));
        assert.strictEqual((yield* codexAdapter.register(context(codex))).status, "changed");
        assert.deepStrictEqual(codex.calls, ["mcp list --json", addRelay]);
      }

      const disabled = yield* promise(() => fakeCodex({ servers: [relayServer({}, false)] }));
      const enabled = yield* codexAdapter.register(context(disabled));
      assert.match(enabled.detail, /^enabled/);
      assert.deepStrictEqual(disabled.calls, ["mcp list --json", addRelay]);
    }).pipe(withServices),
  );

  it.live(
    "installs the plugin from the GitHub marketplace, then refreshes it, reporting only a change",
    () =>
      Effect.gen(function* () {
        const codex = yield* promise(() => fakeCodex());
        const fresh = yield* codexAdapter.installSkills(context(codex));
        assert.strictEqual(fresh.status, "changed");
        assert.deepStrictEqual(codex.calls, [
          "plugin marketplace list --json",
          "plugin marketplace add michaeldwan/rotta",
          "plugin list --json",
          "plugin add rotta@rotta",
        ]);

        codex.calls.length = 0;
        const again = yield* codexAdapter.installSkills(context(codex));
        assert.strictEqual(again.status, "unchanged");
        assert.deepStrictEqual(codex.calls, [
          "plugin marketplace list --json",
          "plugin marketplace upgrade rotta",
          "plugin list --json",
          "plugin add rotta@rotta",
        ]);

        codex.state.content = "skills, edited";
        const updated = yield* codexAdapter.installSkills(context(codex));
        assert.strictEqual(updated.status, "changed");
        assert.match(updated.detail, /^updated rotta@rotta/);
      }).pipe(withServices),
  );

  it.live("enables a disabled plugin by adding it again", () =>
    Effect.gen(function* () {
      const codex = yield* promise(() =>
        fakeCodex({ marketplace: github, plugin: { enabled: false } }),
      );
      const result = yield* codexAdapter.installSkills(context(codex));
      assert.strictEqual(result.status, "changed");
      assert.match(result.detail, /^enabled rotta@rotta/);
    }).pipe(withServices),
  );

  it.live("points the marketplace at a checkout, replacing the published one and its plugin", () =>
    Effect.gen(function* () {
      const root = yield* promise(() => tempDir("rotta-checkout-"));
      const codex = yield* promise(() =>
        fakeCodex({ marketplace: github, plugin: { enabled: true } }),
      );
      const checkout: IntegrationSource = { kind: "checkout", root };
      const switched = yield* codexAdapter.installSkills(context(codex, checkout));
      assert.strictEqual(switched.status, "changed");
      assert.deepStrictEqual(codex.calls, [
        "plugin marketplace list --json",
        "plugin remove rotta@rotta",
        "plugin marketplace remove rotta",
        `plugin marketplace add ${root}`,
        "plugin list --json",
        "plugin add rotta@rotta",
      ]);

      codex.calls.length = 0;
      assert.strictEqual(
        (yield* codexAdapter.installSkills(context(codex, checkout))).status,
        "unchanged",
      );
      // A checkout's marketplace is read in place: nothing to upgrade.
      assert.deepStrictEqual(codex.calls, [
        "plugin marketplace list --json",
        "plugin list --json",
        "plugin add rotta@rotta",
      ]);
    }).pipe(withServices),
  );

  it.live("fails with Codex's output when a command fails", () =>
    Effect.gen(function* () {
      const codex = yield* promise(() =>
        fakeCodex({ fail: "plugin marketplace add michaeldwan/rotta" }),
      );
      const failed = yield* Effect.flip(codexAdapter.installSkills(context(codex)));
      assert.include(failed.message, "it broke");
      const unreadable = yield* promise(() => fakeCodex({ fail: "mcp list --json" }));
      const unlisted = yield* Effect.flip(codexAdapter.register(context(unreadable)));
      assert.include(unlisted.message, "codex mcp list --json exited 1");
    }).pipe(withServices),
  );

  it.live("removes the server, the plugin and the marketplace, once", () =>
    Effect.gen(function* () {
      const codex = yield* promise(() =>
        fakeCodex({
          servers: [relayServer()],
          marketplace: github,
          plugin: { enabled: true },
        }),
      );
      const removed = yield* codexAdapter.remove(context(codex));
      assert.strictEqual(removed.status, "changed");
      assert.deepStrictEqual(codex.calls, [
        "mcp list --json",
        "mcp remove rotta",
        "plugin list --json",
        "plugin remove rotta@rotta",
        "plugin marketplace list --json",
        "plugin marketplace remove rotta",
      ]);
      assert.deepStrictEqual(codex.servers(), []);
    }).pipe(withServices),
  );

  it.live("removes a cached plugin whose marketplace is gone, and reports nothing left", () =>
    Effect.gen(function* () {
      const orphan = yield* promise(() => fakeCodex({ plugin: { enabled: true } }));
      assert.notStrictEqual(yield* installedDigest({ CODEX_HOME: orphan.codexHome }), "");
      const removed = yield* codexAdapter.remove(context(orphan));
      assert.strictEqual(removed.status, "changed");
      assert.include(orphan.calls, "plugin remove rotta@rotta");

      const none = yield* promise(() => fakeCodex());
      assert.strictEqual((yield* codexAdapter.remove(context(none))).status, "unchanged");
      assert.deepStrictEqual(yield* installedDigest({}), "");
    }).pipe(withServices),
  );

  /** A fake codex on PATH in a scratch home: records its arguments, lists nothing, and succeeds. */
  const codexOnPath = async () => {
    const s = await scratchHome();
    const bin = await s.directory("bin");
    const log = join(s.home, "codex-calls");
    await writeFile(
      join(bin, "codex"),
      `#!/bin/sh
echo "$@" >> '${log}'
case "$*" in
  "mcp list --json") echo '[]' ;;
  "plugin marketplace list --json") echo '{"marketplaces":[]}' ;;
  "plugin list --json") echo '{"installed":[],"available":[]}' ;;
esac
exit 0
`,
    );
    await chmod(join(bin, "codex"), 0o755);
    const env = { ...s.env, PATH: `${bin}:/usr/bin:/bin`, CODEX_HOME: join(s.home, ".codex") };
    return { s, env, calls: async () => (await readFile(log, "utf8")).trim().split("\n") };
  };

  it.live("runs from rotta setup against a codex on PATH, registering XDG_CONFIG_HOME", () =>
    Effect.gen(function* () {
      const { s, env, calls } = yield* promise(() => codexOnPath());
      const report = yield* runSetup({
        env,
        cwd: s.home,
        url: "http://127.0.0.1:8787",
        cli: { kind: "script", runtime: process.execPath, script: main },
        adapters: [codexAdapter],
        log: () => {},
      });
      assert.strictEqual(report.ok, true);
      assert.strictEqual(report.harnesses[0]?.steps?.["register"]?.status, "changed");
      assert.strictEqual(report.harnesses[0]?.steps?.["skills"]?.status, "changed");
      assert.deepStrictEqual(yield* promise(() => calls()), [
        "mcp list --json",
        `mcp add rotta --env XDG_CONFIG_HOME=${s.env["XDG_CONFIG_HOME"]} -- ${process.execPath} ${main} mcp --harness codex`,
        "plugin marketplace list --json",
        "plugin marketplace add michaeldwan/rotta",
        "plugin list --json",
        "plugin add rotta@rotta",
        // The installed version, for the report.
        "plugin list --json",
      ]);
    }).pipe(withServices),
  );

  it.live("registers the binary setup copied into place, with no arguments before mcp", () =>
    Effect.gen(function* () {
      const { s, env, calls } = yield* promise(() => codexOnPath());
      const binary = join(yield* promise(() => s.directory("downloads")), "rotta-linux-x64");
      yield* promise(() => writeFile(binary, "a binary"));
      const report = yield* runSetup({
        env,
        cwd: s.home,
        url: "http://127.0.0.1:8787",
        cli: { kind: "binary", path: binary },
        adapters: [codexAdapter],
        log: () => {},
      });
      assert.strictEqual(report.ok, true);
      const fixed = join(s.env["XDG_DATA_HOME"]!, "rotta", "bin", "rotta");
      assert.strictEqual(report.relay?.command, fixed);
      assert.include(
        yield* promise(() => calls()),
        `mcp add rotta --env XDG_CONFIG_HOME=${s.env["XDG_CONFIG_HOME"]} -- ${fixed} mcp --harness codex`,
      );
    }).pipe(withServices),
  );
});
