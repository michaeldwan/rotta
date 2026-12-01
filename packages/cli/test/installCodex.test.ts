// scripts/install-codex, run with a stub `codex` first on PATH, which records
// its arguments, keeps the `things` marketplace's root in a file, and fails to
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
const serverUrl = "http://127.0.0.1:7719/mcp";

const tempDir = () => makeTempDir("things-install-codex-");

const stubCodex = `#!/bin/sh
printf '%s\\n' "$*" >>"$STUB_STATE/calls"
case "$*" in
  "mcp get things")
    if [ -f "$STUB_STATE/unloadable" ]; then echo "duplicate key" >&2; exit 1; fi ;;
  "plugin marketplace list")
    if [ -f "$STUB_STATE/marketplace" ]; then
      printf 'MARKETPLACE  ROOT\\nthings       %s\\n' "$(cat "$STUB_STATE/marketplace")"
    else
      echo "No plugin marketplaces in scope."
    fi ;;
  "plugin marketplace add "*) printf '%s\\n' "$4" >"$STUB_STATE/marketplace" ;;
  "plugin marketplace remove things") rm "$STUB_STATE/marketplace" ;;
esac
`;

/**
 * A temporary CODEX_HOME holding `config` if given, and a stub codex whose
 * `things` marketplace is at `marketplace` if given, and which fails to load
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
    const { THINGS_MCP_URL: _url, ...inherited } = process.env;
    const result = spawnSync(script, [checkout], {
      env: {
        ...inherited,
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
      const { result, calls } = await run({ THINGS_MCP_URL: serverUrl, ...env });
      assert.strictEqual(result.status, 0, result.stderr);
      return calls;
    },
    read: () => readFile(config, "utf8"),
  };
};

const thingsTable = (url = serverUrl) =>
  `[mcp_servers.things]\nurl = "${url}"\nhttp_headers_helper = "${helper}"\n`;

describe("scripts/install-codex", () => {
  it("requires an explicit URL before writing any configuration", async () => {
    const fresh = await setup();
    const missing = await fresh.run();
    assert.strictEqual(missing.result.status, 1);
    assert.include(missing.result.stderr, "Set THINGS_MCP_URL");
    assert.deepStrictEqual(missing.calls, []);
    assert.isFalse(existsSync(fresh.config));

    const config = thingsTable();
    const existing = await setup({ config });
    const blank = await existing.run({ THINGS_MCP_URL: "  " });
    assert.strictEqual(blank.result.status, 1);
    assert.include(blank.result.stderr, "Set THINGS_MCP_URL");
    assert.deepStrictEqual(blank.calls, []);
    assert.strictEqual(await existing.read(), config);
  });

  it("installs into a fresh CODEX_HOME", async () => {
    const codex = await setup();
    const calls = await codex.install();
    assert.deepStrictEqual(calls, [
      "mcp get things",
      "plugin marketplace list",
      `plugin marketplace add ${checkout}`,
      "plugin add things@things",
    ]);
    assert.strictEqual(await codex.read(), thingsTable());
  });

  it("writes THINGS_MCP_URL after the tables already there", async () => {
    const codex = await setup({
      config: 'model = "gpt-5.5"\n\n[plugins."things@things"]\nenabled = true\n\n',
      marketplace: checkout,
    });
    const url = "http://127.0.0.1:8787/mcp";
    await codex.install({ THINGS_MCP_URL: url });
    assert.strictEqual(
      await codex.read(),
      'model = "gpt-5.5"\n\n[plugins."things@things"]\nenabled = true\n\n' + thingsTable(url),
    );
  });

  it("replaces a things server where it sits, with its subtables, leaving other tables alone", async () => {
    const before = (things: string) =>
      [
        'model = "gpt-5.5"',
        "",
        "[mcp_servers.node_repl]",
        'command = "node"',
        "",
        "[mcp_servers.node_repl.env]",
        'NODE_ENV = "development"',
        "",
        things,
        "# The dev server.",
        "[mcp_servers.things-dev]",
        'url = "http://127.0.0.1:7719/mcp"',
        "",
      ].join("\n");
    const codex = await setup({
      config: before(
        [
          "[mcp_servers.things] # old",
          'url = "http://old.example/mcp"',
          'http_headers_helper = "/old/project-header"',
          "",
          '[ mcp_servers . "things" . env ]',
          'TOKEN = "x"',
          "",
          "[mcp_servers.things.http_headers]",
          '"X-Things-Project" = "fixed"',
          "",
        ].join("\n"),
      ),
      marketplace: checkout,
    });
    const calls = await codex.install();
    assert.deepStrictEqual(calls, [
      "mcp get things",
      "plugin marketplace list",
      "plugin add things@things",
    ]);
    assert.strictEqual(await codex.read(), before(thingsTable()));
  });

  it("re-points a things marketplace registered from elsewhere at the checkout", async () => {
    const codex = await setup({ marketplace: "/elsewhere/things" });
    const calls = await codex.install();
    assert.deepStrictEqual(calls, [
      "mcp get things",
      "plugin marketplace list",
      "plugin remove things@things",
      "plugin marketplace remove things",
      `plugin marketplace add ${checkout}`,
      "plugin add things@things",
    ]);
    assert.strictEqual(await codex.read(), thingsTable());
  });

  it("changes nothing on a second run but reinstalling the plugin", async () => {
    const codex = await setup({
      config: '[marketplaces.things]\nsource_type = "local"\n\n[profiles.fast]\nmodel = "o4"\n',
    });
    await codex.install();
    const first = await codex.read();
    const calls = await codex.install();
    assert.deepStrictEqual(calls, [
      "mcp get things",
      "plugin marketplace list",
      "plugin add things@things",
    ]);
    assert.strictEqual(await codex.read(), first);
    assert.strictEqual(
      first,
      '[marketplaces.things]\nsource_type = "local"\n\n[profiles.fast]\nmodel = "o4"\n\n' +
        thingsTable(),
    );
  });

  it("puts back a config codex can't load after the edit, without installing the plugin", async () => {
    const config = '[mcp_servers]\nthings = { url = "http://old.example/mcp" }\n';
    const codex = await setup({ config, unloadable: true });
    const { result, calls } = await codex.run({ THINGS_MCP_URL: serverUrl });
    assert.strictEqual(result.status, 1);
    assert.match(result.stderr, /left as it was[\s\S]*duplicate key/);
    assert.deepStrictEqual(calls, ["mcp get things"]);
    assert.strictEqual(await codex.read(), config);
  });

  it("refuses a directory that isn't a things checkout before running codex", async () => {
    const elsewhere = await tempDir();
    const result = spawnSync(script, [elsewhere], {
      env: { ...process.env, CODEX_HOME: join(elsewhere, "codex-home"), PATH: "/usr/bin:/bin" },
      encoding: "utf8",
    });
    assert.strictEqual(result.status, 1);
    assert.match(result.stderr, /isn't a things checkout/);
    assert.isFalse(existsSync(join(elsewhere, "codex-home")));
  });
});
