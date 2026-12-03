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
const helper = join(checkout, "harness", "codex", "scripts", "project-header");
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
esac
`;

/**
 * A temporary CODEX_HOME holding `config` if given, and a stub codex whose
 * `rotta` marketplace is at `marketplace` if given, and which fails to load
 * the config if `unloadable`.
 */
const setup = async (
  options: { config?: string; marketplace?: string; unloadable?: boolean } = {},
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
  if (options.config !== undefined) {
    await mkdir(codexHome);
    await writeFile(join(codexHome, "config.toml"), options.config);
  }
  const config = join(codexHome, "config.toml");
  /** Runs the script, returning its result and the codex commands it ran. */
  const run = async (env: Record<string, string> = {}) => {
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
    run,
    /** Runs the script, which must succeed, returning the codex commands it ran. */
    install: async (env: Record<string, string> = {}) => {
      const { result, calls } = await run(env);
      assert.strictEqual(result.status, 0, result.stderr);
      return calls;
    },
    read: () => readFile(config, "utf8"),
  };
};

const rottaTable = (url = serverUrl) =>
  `[mcp_servers.rotta]\nurl = "${url}"\nhttp_headers_helper = "${helper}"\n`;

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
    assert.strictEqual(await codex.read(), rottaTable());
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
        rottaTable("http://127.0.0.1:7719/mcp"),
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
    assert.strictEqual(await codex.read(), before(rottaTable()));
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
    assert.strictEqual(await codex.read(), rottaTable());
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
        rottaTable(),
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
