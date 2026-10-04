// `things service install` and `uninstall` against a scratch home, with
// launchctl calls recorded rather than run. The host is passed in, so the
// macOS path runs on any OS; plutil checks the plist where it exists.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect, Exit } from "effect";
import { assert, describe, it } from "vitest";
import {
  currentHost,
  installService,
  label,
  type LaunchctlResult,
  servicePaths,
  type ServiceHost,
  uninstallService,
} from "../src/service.ts";
import { tempDir } from "./processes.ts";

const hasPlutil = spawnSync("plutil", ["-help"]).error === undefined;

type PlistValue = string | boolean | PlistValue[] | { [key: string]: PlistValue };

const unescape = (text: string) =>
  text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");

/**
 * Parses the plist subset the command writes: dicts, arrays, strings and
 * booleans. Throws on anything else, including a stray `<` or `&` in text.
 */
const parsePlist = (xml: string): PlistValue => {
  const body = /<plist version="1\.0">\s*([\s\S]*)\s*<\/plist>\s*$/.exec(xml)?.[1];
  if (body === undefined) throw new Error("no plist element");
  const tokens = body.match(/<[^>]*>|[^<]+/g)?.filter((token) => token.trim() !== "") ?? [];
  let at = 0;
  const text = (close: string) => {
    let value = "";
    if (tokens[at] !== close) value = tokens[at++] ?? "";
    if (/[<>]|&(?!(lt|gt|quot|apos|amp);)/.test(value)) throw new Error(`bad text: ${value}`);
    if (tokens[at++] !== close) throw new Error(`expected ${close}`);
    return unescape(value);
  };
  const value = (): PlistValue => {
    const token = tokens[at++];
    if (token === "<string>") return text("</string>");
    if (token === "<true/>") return true;
    if (token === "<false/>") return false;
    if (token === "<array>") {
      const items: PlistValue[] = [];
      while (tokens[at] !== "</array>") items.push(value());
      at++;
      return items;
    }
    if (token === "<dict>") {
      const entries: { [key: string]: PlistValue } = {};
      while (tokens[at] !== "</dict>") {
        if (tokens[at++] !== "<key>") throw new Error("expected <key>");
        const key = text("</key>");
        entries[key] = value();
      }
      at++;
      return entries;
    }
    throw new Error(`unexpected ${token}`);
  };
  const result = value();
  if (at !== tokens.length) throw new Error("trailing content");
  return result;
};

/** A scratch home and a host over it whose launchctl records its calls. */
const scratch = async (
  options: {
    readonly host?: Partial<ServiceHost>;
    readonly loaded?: boolean;
    readonly fail?: string;
    /** How many prints after a bootout still find the service, as launchd can. */
    readonly lingers?: number;
  } = {},
) => {
  const home = await tempDir("things-service-");
  const executable = join(home, "bin", "things");
  await mkdir(join(home, "bin"));
  await writeFile(executable, "#!/bin/sh\n", { mode: 0o755 });
  const calls: Array<ReadonlyArray<string>> = [];
  const printed: Array<string> = [];
  let loaded = options.loaded ?? false;
  let lingering = 0;
  const launchctl = (args: ReadonlyArray<string>) =>
    Effect.sync((): LaunchctlResult => {
      calls.push(args);
      if (args[0] === options.fail) return { code: 5, output: "Input/output error" };
      switch (args[0]) {
        case "print": {
          const found = loaded || lingering > 0;
          if (lingering > 0) lingering--;
          return found
            ? { code: 0, output: `${args[1]} = {}` }
            : { code: 113, output: `Could not find service "${label}"` };
        }
        case "bootout":
          if (!loaded) return { code: 113, output: "not loaded" };
          loaded = false;
          lingering = options.lingers ?? 0;
          return { code: 0, output: "" };
        case "bootstrap":
          if (loaded || lingering > 0) return { code: 5, output: "Input/output error" };
          loaded = true;
          return { code: 0, output: "" };
        default:
          return { code: 64, output: "unknown subcommand" };
      }
    });
  const host: ServiceHost = {
    platform: "darwin",
    environment: "production",
    execPath: executable,
    home,
    uid: 501,
    port: 7720,
    launchctl,
    print: (line) => printed.push(line),
    ...options.host,
  };
  return { home, executable, host, calls, printed, isLoaded: () => loaded, ...servicePaths(home) };
};

/** Runs `effect`, returning its failure's message, or undefined on success. */
const failure = async (effect: Effect.Effect<unknown, { message: string }>) => {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) return undefined;
  const error = exit.cause.reasons[0];
  if (error?._tag !== "Fail") throw new Error(`died: ${String(exit.cause)}`);
  return error.error.message;
};

const readPlist = async (path: string) => {
  const xml = await readFile(path, "utf8");
  const parsed = parsePlist(xml);
  if (hasPlutil) {
    const lint = spawnSync("plutil", ["-lint", path], { encoding: "utf8" });
    assert.strictEqual(lint.status, 0, lint.stdout + lint.stderr);
    const json = spawnSync("plutil", ["-convert", "json", "-o", "-", path], { encoding: "utf8" });
    assert.strictEqual(json.status, 0, json.stderr);
    assert.deepStrictEqual(JSON.parse(json.stdout), parsed);
  }
  return parsed as { [key: string]: PlistValue };
};

describe("things service install", () => {
  it("writes a plist that runs the things executable with serve at load and keeps it alive", async () => {
    const { home, executable, host, calls, printed, plist, log, isLoaded } = await scratch();
    const dir = join(home, ".config", "things");

    assert.isUndefined(await failure(installService(host, dir)));

    assert.deepStrictEqual(await readPlist(plist), {
      Label: label,
      ProgramArguments: [executable, "serve"],
      RunAtLoad: true,
      KeepAlive: true,
      StandardOutPath: log,
      StandardErrorPath: log,
    });
    assert.isTrue(existsSync(join(home, "Library", "Logs")));
    assert.deepStrictEqual(calls, [
      ["print", `gui/501/${label}`],
      ["bootstrap", "gui/501", plist],
    ]);
    assert.isTrue(isLoaded());
    assert.lengthOf(printed, 1);
    assert.include(printed[0], `${executable} serve on ${dir}`);
  });

  it("boots out a loaded agent before bootstrapping the new one", async () => {
    const { home, host, calls, plist, isLoaded } = await scratch({ loaded: true });
    await mkdir(join(home, "Library", "LaunchAgents"), { recursive: true });
    await writeFile(plist, "a hand-written plist");

    assert.isUndefined(await failure(installService(host, join(home, "store"))));

    assert.deepStrictEqual(calls, [
      ["print", `gui/501/${label}`],
      ["bootout", `gui/501/${label}`],
      ["print", `gui/501/${label}`],
      ["bootstrap", "gui/501", plist],
    ]);
    assert.isTrue(isLoaded());
    assert.deepStrictEqual((await readPlist(plist))["ProgramArguments"], [host.execPath, "serve"]);
  });

  it("waits for launchd to remove a booted-out agent before bootstrapping", async () => {
    const { home, host, calls, plist, isLoaded } = await scratch({ loaded: true, lingers: 2 });

    assert.isUndefined(await failure(installService(host, join(home, "store"))));

    assert.deepStrictEqual(
      calls.map((args) => args[0]),
      ["print", "bootout", "print", "print", "print", "bootstrap"],
    );
    assert.isTrue(isLoaded());
    assert.isTrue(existsSync(plist));
  });

  it("sets THINGS_DIR for a store other than the default, and THINGS_WEB_PORT for another port", async () => {
    const { home, host, plist } = await scratch({ host: { port: 7721 } });
    const store = join(home, "store");

    assert.isUndefined(await failure(installService(host, store)));

    assert.deepStrictEqual((await readPlist(plist))["EnvironmentVariables"], {
      THINGS_DIR: store,
      THINGS_WEB_PORT: "7721",
    });
  });

  it("escapes paths that hold XML's special characters", async () => {
    const { home, host, plist } = await scratch();
    const executable = join(home, `a&b <"c'd>`, "things");
    await mkdir(join(home, `a&b <"c'd>`));
    await writeFile(executable, "#!/bin/sh\n", { mode: 0o755 });
    const store = join(home, `store & <'more'>`);

    assert.isUndefined(await failure(installService({ ...host, execPath: executable }, store)));

    const written = await readPlist(plist);
    assert.deepStrictEqual(written["ProgramArguments"], [executable, "serve"]);
    assert.deepStrictEqual(written["EnvironmentVariables"], { THINGS_DIR: store });
  });

  it("refuses a path holding a control character XML can't hold", async () => {
    const { home, host, calls, plist } = await scratch();
    const message = await failure(installService(host, join(home, "store\u0001")));
    assert.include(message, "control character");
    assert.isFalse(existsSync(plist));
    assert.deepStrictEqual(calls, []);
  });

  it("refuses outside production, on another OS, and when its own path isn't an absolute one that exists, changing nothing", async () => {
    for (const [overrides, expected] of [
      [{ environment: "development" }, "runs in development"],
      [{ environment: "test" }, "runs in test"],
      [{ platform: "linux" }, "macOS"],
      [{ execPath: "bin/things" }, "absolute path"],
      [{ execPath: "/nonexistent/things" }, "absolute path"],
    ] as const) {
      const { home, host, calls, plist } = await scratch({ host: overrides });
      const message = await failure(installService(host, join(home, "store")));
      assert.include(message, expected);
      assert.isFalse(existsSync(plist));
      assert.deepStrictEqual(calls, []);
    }
  });

  it("fails when launchctl bootstrap fails, and when bootout of a loaded agent fails", async () => {
    const bootstrap = await scratch({ fail: "bootstrap" });
    assert.include(
      await failure(installService(bootstrap.host, join(bootstrap.home, "store"))),
      "launchctl bootstrap gui/501 failed",
    );

    const bootout = await scratch({ loaded: true, fail: "bootout" });
    assert.include(
      await failure(installService(bootout.host, join(bootout.home, "store"))),
      "launchctl bootout",
    );
    assert.deepStrictEqual(
      bootout.calls.map((args) => args[0]),
      ["print", "bootout"],
    );
  });
});

describe("things service uninstall", () => {
  it("boots the agent out and removes its plist", async () => {
    const { home, host, calls, plist, isLoaded } = await scratch();
    assert.isUndefined(await failure(installService(host, join(home, "store"))));
    calls.length = 0;

    assert.isUndefined(await failure(uninstallService(host)));

    assert.deepStrictEqual(calls, [
      ["print", `gui/501/${label}`],
      ["bootout", `gui/501/${label}`],
      ["print", `gui/501/${label}`],
    ]);
    assert.isFalse(isLoaded());
    assert.isFalse(existsSync(plist));
  });

  it("removes a plist that isn't loaded, and succeeds with nothing installed", async () => {
    const { home, host, calls, printed, plist } = await scratch();
    await mkdir(join(home, "Library", "LaunchAgents"), { recursive: true });
    await writeFile(plist, "unloaded");

    assert.isUndefined(await failure(uninstallService(host)));
    assert.isFalse(existsSync(plist));
    assert.isUndefined(await failure(uninstallService(host)));
    assert.deepStrictEqual(
      calls.map((args) => args[0]),
      ["print", "print"],
    );
    assert.include(printed[0], `removed ${plist}`);
    assert.include(printed[1], "isn't installed");
  });

  it("refuses outside production and on another OS, changing nothing", async () => {
    for (const [overrides, expected] of [
      [{ environment: "development" }, "runs in development"],
      [{ platform: "linux" }, "macOS"],
    ] as const) {
      const { home, host, calls, plist } = await scratch({ host: overrides, loaded: true });
      await mkdir(join(home, "Library", "LaunchAgents"), { recursive: true });
      await writeFile(plist, "installed");
      assert.include(await failure(uninstallService(host)), expected);
      assert.isTrue(existsSync(plist));
      assert.deepStrictEqual(calls, []);
    }
  });
});

describe("currentHost", () => {
  it("runs in test under vitest", () => {
    assert.strictEqual(currentHost().environment, "test");
  });
});
