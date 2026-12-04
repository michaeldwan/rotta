// scripts/install-codex, run with a stub `codex` first on PATH, which records
// its arguments, keeps the `rotta` marketplace's root in a file, and fails to
// load the config when told to, and a temporary CODEX_HOME and HOME. The real
// codex isn't available in CI.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, describe, it } from "vitest";
import { tempDir as makeTempDir } from "./processes.ts";

const script = fileURLToPath(new URL("../../../scripts/install-codex", import.meta.url));
const checkout = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
/** The headers helper written for a CODEX_HOME other than ~/.codex. */
const cacheHelper = (codexHome: string) =>
  `${codexHome}/plugins/cache/rotta/rotta/*/scripts/project-header`;
/** The ROTTA_MCP_URL each run gets unless it passes its own. */
const serverUrl = "https://rotta.example.com/mcp";

const tempDir = () => makeTempDir("rotta-install-codex-");

const stubCodex = `#!/bin/sh
printf '%s\\n' "$*" >>"$STUB_STATE/calls"
case "$*" in
  "mcp get rotta")
    if [ -f "$STUB_STATE/unloadable" ]; then echo "duplicate key" >&2; exit 1; fi ;;
  "plugin marketplace list")
    if [ -f "$STUB_STATE/marketplace" ]; then
      printf 'MARKETPLACE  ROOT\\nrotta       %s\\n' "$(cat "$STUB_STATE/marketplace")"
    else
      echo "No plugin marketplaces in scope."
    fi ;;
  "plugin marketplace add "*) printf '%s\\n' "$4" >"$STUB_STATE/marketplace" ;;
  "plugin marketplace remove rotta") rm "$STUB_STATE/marketplace" ;;
  "plugin add rotta@rotta")
    if [ -f "$STUB_STATE/add-fails" ]; then echo "network error" >&2; exit 1; fi ;;
esac
`;

/**
 * A temporary CODEX_HOME holding `config` if given, and a stub codex whose
 * `rotta` marketplace is at `marketplace` if given, and which fails to load
 * the config if `unloadable`, or to add the plugin if `addFails`.
 */
const setup = async (
  options: { config?: string; marketplace?: string; unloadable?: boolean; addFails?: boolean } = {},
) => {
  const dir = await tempDir();
  const state = join(dir, "state");
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  const codexHome = join(dir, "codex-home");
  await mkdir(state);
  await mkdir(bin);
  await mkdir(home);
  await writeFile(join(bin, "codex"), stubCodex, { mode: 0o755 });
  if (options.marketplace !== undefined) {
    await writeFile(join(state, "marketplace"), `${options.marketplace}\n`);
  }
  if (options.unloadable) await writeFile(join(state, "unloadable"), "");
  if (options.addFails) await writeFile(join(state, "add-fails"), "");
  if (options.config !== undefined) {
    await mkdir(codexHome);
    await writeFile(join(codexHome, "config.toml"), options.config);
  }
  const config = join(codexHome, "config.toml");
  /** Runs the script, returning its result and the codex commands it ran. */
  const run = async (env: Record<string, string | undefined> = {}) => {
    await writeFile(join(state, "calls"), "");
    const { ROTTA_MCP_URL: _url, ...inherited } = process.env;
    const result = spawnSync(script, [checkout], {
      env: {
        ...inherited,
        ROTTA_MCP_URL: serverUrl,
        HOME: home,
        CODEX_HOME: codexHome,
        STUB_STATE: state,
        PATH: `${bin}:${process.env["PATH"]}`,
        ...env,
      },
      encoding: "utf8",
    });
    const calls = (await readFile(join(state, "calls"), "utf8")).split("\n").filter(Boolean);
    return { result, calls };
  };
  return {
    config,
    home,
    run,
    /** Runs the script, which must succeed, returning the codex commands it ran. */
    install: async (env: Record<string, string | undefined> = {}) => {
      const { result, calls } = await run(env);
      assert.strictEqual(result.status, 0, result.stderr);
      return calls;
    },
    read: () => readFile(config, "utf8"),
    /** The rotta server's table as the script writes it into this CODEX_HOME. */
    rottaTable: (url = serverUrl) =>
      `[mcp_servers.rotta]\nurl = "${url}"\nhttp_headers_helper = '${cacheHelper(codexHome)}'\n`,
  };
};

describe("scripts/install-codex", () => {
  it("installs into a fresh CODEX_HOME", async () => {
    const codex = await setup();
    const calls = await codex.install();
    assert.deepStrictEqual(calls, [
      "mcp get rotta",
      "plugin marketplace list",
      `plugin marketplace add ${checkout}`,
      "plugin add rotta@rotta",
    ]);
    assert.strictEqual(await codex.read(), codex.rottaTable());
  });

  it("points the headers helper at ~/.codex's plugin cache when CODEX_HOME is ~/.codex or unset", async () => {
    const helper = `'"\${CODEX_HOME:-$HOME/.codex}"/plugins/cache/rotta/rotta/*/scripts/project-header'`;
    for (const codexHome of [undefined, ".codex"]) {
      const codex = await setup();
      const config = join(codex.home, ".codex", "config.toml");
      await codex.install({
        CODEX_HOME: codexHome === undefined ? undefined : join(codex.home, codexHome),
      });
      assert.strictEqual(
        await readFile(config, "utf8"),
        `[mcp_servers.rotta]\nurl = "${serverUrl}"\nhttp_headers_helper = ${helper}\n`,
      );
    }
  });

  it("runs the helper from the plugin cache with HOME but not CODEX_HOME, as codex does", async () => {
    // Each CODEX_HOME's helper finds the project-header in its own cache,
    // through a shell, without the checkout. The other CODEX_HOME goes first,
    // so ~/.codex has no cache for its helper to find by mistake.
    const codex = await setup();
    const odd = join(codex.home, "it's $odd");
    for (const [env, cache] of [
      [{ CODEX_HOME: odd }, odd],
      [{ CODEX_HOME: undefined }, join(codex.home, ".codex")],
    ] as const) {
      await codex.install(env);
      const scripts = join(cache, "plugins/cache/rotta/rotta/2026.1.1/scripts");
      await mkdir(scripts, { recursive: true });
      await writeFile(join(scripts, "project-header"), '#!/bin/sh\necho "{}"\n', { mode: 0o755 });
      const config = await readFile(join(cache, "config.toml"), "utf8");
      const line = config.split("\n").find((l) => l.startsWith("http_headers_helper = "));
      assert.isDefined(line);
      const value = line!.slice("http_headers_helper = ".length);
      const helper = value.startsWith("'") ? value.slice(1, -1) : (JSON.parse(value) as string);
      const result = spawnSync("/bin/sh", ["-c", helper], {
        env: { HOME: codex.home, PATH: "/usr/bin:/bin" },
        encoding: "utf8",
      });
      assert.strictEqual(result.status, 0, result.stderr);
      assert.strictEqual(result.stdout, "{}\n");
    }
  });

  it("refuses without ROTTA_MCP_URL, leaving the config as it was", async () => {
    const before = 'model = "gpt-5.5"\n';
    const codex = await setup({ config: before });
    const { result, calls } = await codex.run({ ROTTA_MCP_URL: "" });
    assert.notStrictEqual(result.status, 0);
    assert.match(result.stderr, /ROTTA_MCP_URL/);
    assert.deepStrictEqual(calls, []);
    assert.strictEqual(await codex.read(), before);
  });

  it("writes ROTTA_MCP_URL after the tables already there", async () => {
    const codex = await setup({
      config: 'model = "gpt-5.5"\n\n[plugins."rotta@rotta"]\nenabled = true\n\n',
      marketplace: checkout,
    });
    await codex.install({ ROTTA_MCP_URL: "http://127.0.0.1:7719/mcp" });
    assert.strictEqual(
      await codex.read(),
      'model = "gpt-5.5"\n\n[plugins."rotta@rotta"]\nenabled = true\n\n' +
        codex.rottaTable("http://127.0.0.1:7719/mcp"),
    );
  });

  it("replaces a rotta server where it sits, with its subtables, leaving other tables alone", async () => {
    const before = (rotta: string) =>
      [
        'model = "gpt-5.5"',
        "",
        "[mcp_servers.node_repl]",
        'command = "node"',
        "",
        "[mcp_servers.node_repl.env]",
        'NODE_ENV = "development"',
        "",
        rotta,
        "# The dev server.",
        "[mcp_servers.rotta-dev]",
        'url = "http://127.0.0.1:7719/mcp"',
        "",
      ].join("\n");
    const codex = await setup({
      config: before(
        [
          "[mcp_servers.rotta] # old",
          'url = "http://old.example/mcp"',
          'http_headers_helper = "/old/project-header"',
          "",
          '[ mcp_servers . "rotta" . env ]',
          'TOKEN = "x"',
          "",
          "[mcp_servers.rotta.http_headers]",
          '"X-Rotta-Project" = "fixed"',
          "",
        ].join("\n"),
      ),
      marketplace: checkout,
    });
    const calls = await codex.install();
    assert.deepStrictEqual(calls, [
      "mcp get rotta",
      "plugin marketplace list",
      "plugin add rotta@rotta",
    ]);
    assert.strictEqual(await codex.read(), before(codex.rottaTable()));
  });

  it("re-points a rotta marketplace registered from elsewhere at the checkout", async () => {
    const codex = await setup({ marketplace: "/elsewhere/rotta" });
    const calls = await codex.install();
    assert.deepStrictEqual(calls, [
      "mcp get rotta",
      "plugin marketplace list",
      "plugin remove rotta@rotta",
      "plugin marketplace remove rotta",
      `plugin marketplace add ${checkout}`,
      "plugin add rotta@rotta",
    ]);
    assert.strictEqual(await codex.read(), codex.rottaTable());
  });

  it("changes nothing on a second run but reinstalling the plugin", async () => {
    const codex = await setup({
      config: '[marketplaces.rotta]\nsource_type = "local"\n\n[profiles.fast]\nmodel = "o4"\n',
    });
    await codex.install();
    const first = await codex.read();
    const calls = await codex.install();
    assert.deepStrictEqual(calls, [
      "mcp get rotta",
      "plugin marketplace list",
      "plugin add rotta@rotta",
    ]);
    assert.strictEqual(await codex.read(), first);
    assert.strictEqual(
      first,
      '[marketplaces.rotta]\nsource_type = "local"\n\n[profiles.fast]\nmodel = "o4"\n\n' +
        codex.rottaTable(),
    );
  });

  it("puts back a config codex can't load after the edit, without installing the plugin", async () => {
    const config = '[mcp_servers]\nrotta = { url = "http://old.example/mcp" }\n';
    const codex = await setup({ config, unloadable: true });
    const { result, calls } = await codex.run();
    assert.strictEqual(result.status, 1);
    assert.match(result.stderr, /left as it was[\s\S]*duplicate key/);
    assert.deepStrictEqual(calls, ["mcp get rotta"]);
    assert.strictEqual(await codex.read(), config);
  });

  it("puts back the config when adding the plugin fails, since the helper lives in the plugin", async () => {
    const config =
      '[mcp_servers.rotta]\nurl = "http://old.example/mcp"\nhttp_headers_helper = "/old/project-header"\n';
    const codex = await setup({ config, marketplace: "/elsewhere/rotta", addFails: true });
    const { result, calls } = await codex.run();
    assert.strictEqual(result.status, 1);
    assert.match(result.stderr, /installing the plugin failed/);
    assert.strictEqual(calls.at(-1), "plugin add rotta@rotta");
    assert.strictEqual(await codex.read(), config);

    const fresh = await setup({ addFails: true });
    assert.strictEqual((await fresh.run()).result.status, 1);
    assert.isFalse(existsSync(fresh.config));
  });

  it("refuses a directory that isn't a rotta checkout before running codex", async () => {
    const elsewhere = await tempDir();
    const result = spawnSync(script, [elsewhere], {
      env: {
        ...process.env,
        ROTTA_MCP_URL: serverUrl,
        CODEX_HOME: join(elsewhere, "codex-home"),
        PATH: "/usr/bin:/bin",
      },
      encoding: "utf8",
    });
    assert.strictEqual(result.status, 1);
    assert.match(result.stderr, /isn't a rotta checkout/);
    assert.isFalse(existsSync(join(elsewhere, "codex-home")));
  });
});
