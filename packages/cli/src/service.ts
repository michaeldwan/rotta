// `things service install` and `things service uninstall`: the macOS
// LaunchAgent that starts `things serve` at login and restarts it when it exits.
import { Data, Duration, Effect } from "effect";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { defaultPort, resolvePort } from "./serve.ts";
import { defaultStoreDirectory, resolveDirectory, runsFromCheckout } from "./StoreDirectory.ts";

export class ServiceError extends Data.TaggedError("ServiceError")<{ readonly message: string }> {}

/** The LaunchAgent's label, which names its plist and its launchd service. */
export const label = "dev.things.serve";

/**
 * The environment variable naming the `things` executable a person ran. The
 * launcher scripts/install-cli writes sets it to its own path before it runs
 * node on main.js, since main.js can't otherwise tell what ran it.
 */
export const executableVariable = "THINGS_EXECUTABLE";

/** A launchctl run's exit code and its stdout and stderr together. */
export interface LaunchctlResult {
  readonly code: number;
  readonly output: string;
}

/** What the commands read from, and do to, the machine they run on. */
export interface ServiceHost {
  readonly platform: string;
  /** Whether this CLI runs from a source checkout, as `runsFromCheckout` decides. */
  readonly fromCheckout: boolean;
  /** `THINGS_EXECUTABLE`, when set. */
  readonly executable: string | undefined;
  readonly home: string;
  readonly uid: number;
  /** The port `serve` would bind, as `resolvePort` gives it. */
  readonly port: number;
  readonly launchctl: (args: ReadonlyArray<string>) => Effect.Effect<LaunchctlResult>;
  /** Prints a line telling the person what the command did. */
  readonly print: (line: string) => void;
}

/** Runs `launchctl`, found on PATH, with `args`. */
const runLaunchctl = (args: ReadonlyArray<string>) =>
  Effect.promise(
    () =>
      new Promise<LaunchctlResult>((resolve) => {
        execFile("launchctl", [...args], (error, stdout, stderr) => {
          const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
          const output = `${stdout}${stderr}`.trim() || (error?.message ?? "");
          resolve({ code, output });
        });
      }),
  );

/** The host this process runs on. */
export const currentHost = (): ServiceHost => ({
  platform: process.platform,
  fromCheckout: runsFromCheckout(),
  executable: process.env[executableVariable]?.trim() || undefined,
  home: homedir(),
  uid: process.getuid?.() ?? -1,
  port: resolvePort(),
  launchctl: runLaunchctl,
  print: (line) => process.stdout.write(`${line}\n`),
});

/** Where the plist and the log go under `home`. */
export const servicePaths = (home: string) => ({
  plist: join(home, "Library", "LaunchAgents", `${label}.plist`),
  log: join(home, "Library", "Logs", "things-serve.log"),
});

const escapeXml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

/** Whether `text` holds a control character XML 1.0 can't hold, escaped or not. */
const notXml = (text: string) =>
  [...text].some((char) => {
    const code = char.codePointAt(0)!;
    return (
      (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
      code === 0xfffe ||
      code === 0xffff
    );
  });

/**
 * The plist for a LaunchAgent that runs `executable serve`, logging to `log`,
 * with `environment` as its environment variables.
 */
export const plist = (options: {
  readonly executable: string;
  readonly log: string;
  readonly environment: Readonly<Record<string, string>>;
}): string => {
  const string = (value: string) => `<string>${escapeXml(value)}</string>`;
  const environment = Object.entries(options.environment);
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key>`,
    `  ${string(label)}`,
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    `    ${string(options.executable)}`,
    `    ${string("serve")}`,
    `  </array>`,
    ...(environment.length === 0
      ? []
      : [
          `  <key>EnvironmentVariables</key>`,
          `  <dict>`,
          ...environment.flatMap(([key, value]) => [
            `    <key>${escapeXml(key)}</key>`,
            `    ${string(value)}`,
          ]),
          `  </dict>`,
        ]),
    `  <key>RunAtLoad</key>`,
    `  <true/>`,
    `  <key>KeepAlive</key>`,
    `  <true/>`,
    `  <key>StandardOutPath</key>`,
    `  ${string(options.log)}`,
    `  <key>StandardErrorPath</key>`,
    `  ${string(options.log)}`,
    `</dict>`,
    `</plist>`,
    ``,
  ].join("\n");
};

/** Refuses from a source checkout, and anywhere but macOS. */
const refuseUnsupported = (host: ServiceHost) => {
  if (host.fromCheckout) {
    return Effect.fail(
      new ServiceError({
        message:
          "this things runs from a source checkout, so it manages no service: run the installed things instead",
      }),
    );
  }
  if (host.platform !== "darwin") {
    return Effect.fail(
      new ServiceError({
        message: `things service manages a macOS LaunchAgent, and this is ${host.platform}: run things serve under this system's supervisor instead`,
      }),
    );
  }
  return Effect.void;
};

const fsError = (action: string, path: string) => (cause: unknown) =>
  new ServiceError({ message: `${action} ${path}: ${String(cause)}` });

/** How long `bootOut` waits for launchd to remove a booted-out service. */
const bootoutWait = { attempts: 50, interval: Duration.millis(100) };

/**
 * Boots the agent out of `domain` if it's loaded there, returning once launchd
 * no longer has it; one that isn't loaded is fine.
 */
const bootOut = (host: ServiceHost, domain: string) =>
  Effect.gen(function* () {
    const service = `${domain}/${label}`;
    // print fails for a service that isn't loaded, so only a loaded one is
    // booted out.
    const loaded = yield* host.launchctl(["print", service]);
    if (loaded.code !== 0) return false;
    const result = yield* host.launchctl(["bootout", service]);
    if (result.code !== 0) {
      return yield* new ServiceError({
        message: `launchctl bootout ${service} failed (exit ${result.code}): ${result.output}`,
      });
    }
    // bootout can return before launchd has removed the service, and a
    // bootstrap under the same label fails with an I/O error until it has.
    for (let attempt = 1; attempt <= bootoutWait.attempts; attempt++) {
      if ((yield* host.launchctl(["print", service])).code !== 0) return true;
      yield* Effect.sleep(bootoutWait.interval);
    }
    return yield* new ServiceError({
      message: `launchctl bootout ${service} succeeded, but launchd still has it after ${Duration.format(Duration.times(bootoutWait.interval, bootoutWait.attempts))}`,
    });
  });

/**
 * Writes the plist for `things serve` on the store `dirFlag` or the default
 * one resolves to, and loads it into the user's launchd domain, booting out an
 * agent already loaded under the label first. The plist runs the
 * `THINGS_EXECUTABLE` the person ran, and sets THINGS_DIR and THINGS_WEB_PORT
 * only when they differ from `serve`'s defaults.
 */
export const installService = (host: ServiceHost, dirFlag: string | undefined) =>
  Effect.gen(function* () {
    yield* refuseUnsupported(host);
    const executable = host.executable;
    if (executable === undefined) {
      return yield* new ServiceError({
        message: `can't tell which things executable to put in the LaunchAgent: ${executableVariable} isn't set. Run the things that scripts/install-cli installed, such as ~/bin/things`,
      });
    }
    if (!isAbsolute(executable) || !existsSync(executable)) {
      return yield* new ServiceError({
        message: `${executableVariable} must be the absolute path of the things executable, and ${executable} isn't one`,
      });
    }
    const dir = yield* resolveDirectory(dirFlag);
    const { plist: path, log } = servicePaths(host.home);
    const environment: Record<string, string> = {};
    if (dir !== defaultStoreDirectory(host.home)) environment["THINGS_DIR"] = dir;
    if (host.port !== defaultPort) environment["THINGS_WEB_PORT"] = String(host.port);
    for (const value of [executable, log, ...Object.values(environment)]) {
      if (notXml(value)) {
        return yield* new ServiceError({
          message: `can't write ${JSON.stringify(value)} into a plist: it holds a control character`,
        });
      }
    }

    for (const parent of [join(path, ".."), join(log, "..")]) {
      yield* Effect.tryPromise({
        try: () => mkdir(parent, { recursive: true }),
        catch: fsError("create", parent),
      });
    }
    yield* Effect.tryPromise({
      try: async () => {
        await writeFile(`${path}.new`, plist({ executable, log, environment }));
        await rename(`${path}.new`, path);
      },
      catch: fsError("write", path),
    });

    const domain = `gui/${host.uid}`;
    if (yield* bootOut(host, domain)) host.print(`booted out the loaded ${label}`);
    const result = yield* host.launchctl(["bootstrap", domain, path]);
    if (result.code !== 0) {
      return yield* new ServiceError({
        message: `wrote ${path}, but launchctl bootstrap ${domain} failed (exit ${result.code}): ${result.output}`,
      });
    }
    host.print(
      `installed ${label}: ${path} runs ${executable} serve on ${dir}, port ${host.port}, at login and whenever it exits; it logs to ${log}`,
    );
  });

/** Boots the agent out of the user's launchd domain if loaded, and removes its plist. */
export const uninstallService = (host: ServiceHost) =>
  Effect.gen(function* () {
    yield* refuseUnsupported(host);
    const { plist: path } = servicePaths(host.home);
    const bootedOut = yield* bootOut(host, `gui/${host.uid}`);
    const existed = existsSync(path);
    yield* Effect.tryPromise({
      try: () => rm(path, { force: true }),
      catch: fsError("remove", path),
    });
    const done = [...(bootedOut ? ["booted it out"] : []), ...(existed ? [`removed ${path}`] : [])];
    host.print(
      done.length > 0
        ? `uninstalled ${label}: ${done.join(" and ")}`
        : `${label} isn't installed: it isn't loaded and ${path} doesn't exist`,
    );
  });
