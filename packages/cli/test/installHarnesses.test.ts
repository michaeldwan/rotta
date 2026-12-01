// Exercise the dogfood flow with only runtime utilities and selected
// stub harnesses on PATH. Every home/config and installation artifact is scratch.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, describe, it } from "vitest";
import { tempDir } from "./processes.ts";

const checkout = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
const script = join(checkout, "scripts/install-harnesses");
const harnesses = ["claude", "pi", "codex"] as const;
const labels = { claude: "Claude Code", pi: "pi", codex: "Codex" };

const stub = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const name = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const command = args.join(' ');
const state = process.env.STUB_STATE;
const file = path.join(state, name);
const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = value => fs.writeFileSync(file, JSON.stringify(value));
fs.appendFileSync(path.join(state, 'calls'), JSON.stringify([name, ...args]) + '\n');
if (process.env.STUB_FAIL === name + ' ' + command) {
  console.error('stub failure: ' + name + ' ' + command);
  process.exit(23);
}
if (name === 'claude') {
  const current = read();
  if (command.endsWith('list --json')) {
    if (process.env.STUB_INVALID === command) {
      console.log(process.env.STUB_JSON);
    } else if (command === 'plugin marketplace list --json') {
      console.log(JSON.stringify(current.marketplace ? [{name: 'things', path: current.marketplace}] : []));
    } else {
      console.log(JSON.stringify(current.installed ? [{id: 'things@things', scope: 'user'}] : []));
    }
  } else if (command === 'plugin marketplace remove things') {
    write({marketplace: null, installed: false});
  } else if (args.slice(0, 3).join(' ') === 'plugin marketplace add') {
    write({...current, marketplace: args[3]});
  } else if (command === 'plugin install things@things') {
    write({...current, installed: true});
  } else { throw new Error('unexpected Claude command: ' + command); }
} else if (name === 'pi') {
  if (command === 'list') {
    console.log(read().installed ? '  ' + read().installed : 'No packages installed');
  } else if (args[0] === 'install') {
    write({installed: args[1]});
  } else { throw new Error('unexpected pi command: ' + command); }
} else if (name === 'codex') {
  const current = read();
  if (command === 'mcp get things') {
    if (!fs.readFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), 'utf8').includes('[mcp_servers.things]')) {
      throw new Error('missing server config');
    }
  } else if (command === 'plugin marketplace list') {
    console.log(current.marketplace ? 'MARKETPLACE ROOT\nthings ' + current.marketplace : 'No plugin marketplaces in scope.');
  } else if (command === 'plugin remove things@things') {
    write({...current, installed: false});
  } else if (command === 'plugin marketplace remove things') {
    write({marketplace: null, installed: false});
  } else if (args.slice(0, 3).join(' ') === 'plugin marketplace add') {
    write({...current, marketplace: args[3]});
  } else if (command === 'plugin add things@things') {
    write({...current, installed: true});
  } else { throw new Error('unexpected Codex command: ' + command); }
}
`;

const setup = async (available: readonly string[], existing = true, executable = true) => {
  const dir = await tempDir("things-dogfood-");
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  const state = join(dir, "state");
  const codexHome = join(dir, "codex-home");
  const extension = join(home, ".pi/agent/extensions/things");
  for (const directory of [bin, state, codexHome, extension]) {
    await mkdir(directory, { recursive: true });
  }
  // No inherited PATH: real agent executables cannot be discovered.
  for (const utility of ["bash", "dirname", "rm", "grep", "mkdir", "mktemp", "cp", "awk"]) {
    const executable = ["/usr/bin", "/bin"].map((p) => join(p, utility)).find(existsSync);
    if (!executable) throw new Error(`missing utility: ${utility}`);
    await symlink(executable, join(bin, utility));
  }
  await symlink(process.execPath, join(bin, "node"));
  for (const name of available) {
    await writeFile(join(bin, name), stub, { mode: executable ? 0o755 : 0o644 });
  }
  const before = {
    claude: JSON.stringify({ marketplace: existing ? "/old/checkout" : null, installed: existing }),
    pi: JSON.stringify({ installed: existing ? "/old/checkout/harness/pi" : null }),
    codex: JSON.stringify({ marketplace: existing ? "/old/checkout" : null, installed: existing }),
  };
  for (const name of harnesses) await writeFile(join(state, name), before[name]);
  const config = join(codexHome, "config.toml");
  const originalConfig = '# keep this comment\nmodel = "example"\n';
  await writeFile(config, originalConfig);
  await writeFile(join(extension, "keep"), "original extension");
  await writeFile(join(state, "calls"), "");
  const run = (env: Record<string, string> = {}) =>
    spawnSync(script, [], {
      cwd: dir, // Script finds its checkout, independent of cwd.
      env: {
        PATH: bin,
        HOME: home,
        CODEX_HOME: codexHome,
        CLAUDE_CONFIG_DIR: state,
        PI_CODING_AGENT_DIR: join(home, ".pi/agent"),
        XDG_CONFIG_HOME: join(home, ".config"),
        TMPDIR: dir,
        STUB_STATE: state,
        THINGS_MCP_URL: "http://127.0.0.1:7719/mcp",
        ...env,
      },
      encoding: "utf8",
      timeout: 10_000,
    });
  return {
    run,
    before,
    extension,
    config,
    originalConfig,
    read: (name: string) => readFile(join(state, name), "utf8"),
    calls: async () =>
      (await readFile(join(state, "calls"), "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[]),
    clearCalls: () => writeFile(join(state, "calls"), ""),
  };
};

describe("dogfood harness installation", () => {
  it("requires an explicit URL before installing when Codex is available", async () => {
    const flow = await setup(harnesses);
    const result = flow.run({ THINGS_MCP_URL: "" });
    assert.strictEqual(result.status, 1);
    assert.include(result.stderr, "Set THINGS_MCP_URL");
    assert.deepStrictEqual(await flow.calls(), []);
    assert.strictEqual(await readFile(flow.config, "utf8"), flow.originalConfig);
  });

  it("installs Claude Code and pi without a URL when Codex is absent", async () => {
    const flow = await setup(["claude", "pi"]);
    const result = flow.run({ THINGS_MCP_URL: "" });
    assert.strictEqual(result.status, 0, result.stderr);
    const calls = await flow.calls();
    assert.deepInclude(calls, ["claude", "plugin", "install", "things@things"]);
    assert.deepInclude(calls, ["pi", "install", join(checkout, "harness/pi")]);
  });

  for (let mask = 0; mask < 8; mask++) {
    const available = harnesses.filter((_, index) => mask & (1 << index));
    it(`installs and repeats with ${available.join(", ") || "no harnesses"}`, async () => {
      const flow = await setup(available);
      let configAfterFirst = "";
      for (let run = 0; run < 2; run++) {
        await flow.clearCalls();
        const result = flow.run();
        assert.strictEqual(result.status, 0, result.stderr);
        const calls = await flow.calls();
        for (const name of harnesses) {
          const present = available.includes(name);
          assert.strictEqual(
            result.stdout.includes(`Skipping ${labels[name]} integration`),
            !present,
          );
          assert.strictEqual(
            calls.some((call) => call[0] === name),
            present,
          );
          if (!present) {
            assert.strictEqual(await flow.read(name), flow.before[name]);
          } else if (name === "pi") {
            assert.deepStrictEqual(JSON.parse(await flow.read(name)), {
              installed: join(checkout, "harness/pi"),
            });
          } else {
            assert.deepStrictEqual(JSON.parse(await flow.read(name)), {
              marketplace: checkout,
              installed: true,
            });
          }
        }
        if (available.includes("pi")) assert.isFalse(existsSync(flow.extension));
        else
          assert.strictEqual(
            await readFile(join(flow.extension, "keep"), "utf8"),
            "original extension",
          );
        const config = await readFile(flow.config, "utf8");
        if (available.includes("codex")) {
          assert.include(config, flow.originalConfig);
          assert.include(config, "[mcp_servers.things]");
          assert.include(config, join(checkout, "harness/codex/scripts/project-header"));
        } else assert.strictEqual(config, flow.originalConfig);
        if (run === 0) configAfterFirst = config;
        else {
          assert.strictEqual(config, configAfterFirst);
          assert.isFalse(calls.some((call) => call[0] === "claude" && call.includes("install")));
          assert.isFalse(calls.some((call) => call[0] === "pi" && call.includes("install")));
          assert.isFalse(calls.some((call) => call.includes("remove") || call.includes(checkout)));
        }
      }
    });
  }

  for (const name of harnesses) {
    it(`skips a non-executable ${name} on PATH without changing integration files`, async () => {
      const flow = await setup([name], true, false);
      const result = flow.run();
      assert.strictEqual(result.status, 0, result.stderr);
      assert.include(result.stdout, `Skipping ${labels[name]} integration`);
      assert.deepStrictEqual(await flow.calls(), []);
      for (const harness of harnesses) {
        assert.strictEqual(await flow.read(harness), flow.before[harness]);
      }
      assert.strictEqual(
        await readFile(join(flow.extension, "keep"), "utf8"),
        "original extension",
      );
      assert.strictEqual(await readFile(flow.config, "utf8"), flow.originalConfig);
    });
  }

  it("installs fresh integrations when successful listings report absence", async () => {
    const flow = await setup(harnesses, false);
    const result = flow.run();
    assert.strictEqual(result.status, 0, result.stderr);
    const calls = await flow.calls();
    assert.deepInclude(calls, ["claude", "plugin", "install", "things@things"]);
    assert.deepInclude(calls, ["pi", "install", join(checkout, "harness/pi")]);
    assert.deepInclude(calls, ["codex", "plugin", "add", "things@things"]);
  });

  const failures = [
    "claude plugin marketplace list --json",
    "claude plugin list --json",
    "claude plugin marketplace remove things",
    `claude plugin marketplace add ${checkout}`,
    "claude plugin install things@things",
    "pi list",
    `pi install ${checkout}/harness/pi`,
    "codex mcp get things",
    "codex plugin marketplace list",
    "codex plugin remove things@things",
    "codex plugin marketplace remove things",
    `codex plugin marketplace add ${checkout}`,
    "codex plugin add things@things",
  ];
  for (const command of failures) {
    it(`fails visibly on ${command}`, async () => {
      const name = command.split(" ")[0]!;
      const flow = await setup([name]);
      const result = flow.run({ STUB_FAIL: command });
      assert.isNotNull(result.status);
      assert.notStrictEqual(result.status, 0);
      assert.include(result.stderr, `stub failure: ${command}`);
      assert.notInclude(
        result.stdout,
        `Skipping ${labels[name as keyof typeof labels]} integration`,
      );
      if (command === "pi list") assert.isTrue(existsSync(flow.extension));
      if (command === "codex mcp get things") {
        assert.strictEqual(await readFile(flow.config, "utf8"), flow.originalConfig);
      }
    });
  }

  for (const command of ["plugin marketplace list --json", "plugin list --json"]) {
    for (const json of ["not json", "{}", "null", "[null]", '[{"name":42,"id":42}]']) {
      it(`rejects ${json} from Claude ${command}`, async () => {
        const flow = await setup(["claude"]);
        const result = flow.run({ STUB_INVALID: command, STUB_JSON: json });
        assert.notStrictEqual(result.status, 0);
        assert.isNotEmpty(result.stderr);
        assert.notInclude(result.stdout, "Skipping Claude Code integration");
        assert.isFalse((await flow.calls()).some((call) => call.includes("install")));
      });
    }
  }

  it("wires dogfood to the harness installer", async () => {
    const mise = await readFile(join(checkout, "mise.toml"), "utf8");
    const dogfood = mise.split("[tasks.dogfood]")[1]!;
    assert.match(dogfood, /run = "\.\/scripts\/install-harnesses"/);
  });
});
