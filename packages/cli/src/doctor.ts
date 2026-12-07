// `rotta doctor`: every check `rotta status` runs (status.ts), and more that
// status skips because they cost more or only matter when something's
// broken: whether the config file is valid, whether only its owner can read
// credentials.json, whether the relay setup recorded still runs and the
// `relay` file holds the same record, whether Codex runs that relay, whether
// the server and the CLI are on one release, and whether a project's
// `.mcp.json` registers another rotta server.
//
// Each problem says what's wrong and how to fix it. Doctor fixes the ones it
// can by running one step of `rotta setup` again: copying the CLI into place
// and recording it as the relay, registering the relay with Codex, updating
// an agent's integration, or making credentials.json private. The others,
// such as a sign-in (`rotta login`), a project's `.mcp.json`, which belongs
// to the repository, or the server's release, say how to fix them by hand.
// Whether it fixes, asks first or only reports is the caller's choice
// (`FixMode`). After fixing, it checks everything again, since one fix can
// change another check: a new relay record changes what Codex should run.
import { isObject } from "@rotta/core";
import { Effect, FileSystem, Path } from "effect";
import {
  configFile,
  readConfig,
  readOrUndefined,
  recordRelay,
  relayError,
  relayFile,
  relayFileText,
  type RelayRecord,
  withMcpPath,
} from "./config.ts";
import { credentialsFile } from "./credentials.ts";
import { describeCause } from "./describeCause.ts";
import {
  type AdapterContext,
  type AdapterServices,
  type HarnessAdapter,
  relayCommand,
  type StepResult,
} from "./harnesses/adapter.ts";
import { compareVersions } from "./integrationVersion.ts";
import { runProgram } from "./runProgram.ts";
import { installBinary, relayRecord, type RunningCli } from "./setup.ts";
import {
  askAgent,
  type Check,
  type Inspection,
  inspect,
  type IntegrationCheck,
  type StatusOptions,
  type StatusReport,
  commandLine,
} from "./status.ts";

/** One of doctor's checks, by name, with what doctor does to fix it when it can. */
export interface DoctorCheck extends Check {
  /** The check: `server`, `relay`, `integration:pi`, `registration:codex` and so on. */
  readonly name: string;
  /** The check's name for people, such as "Relay" or "Codex". */
  readonly title: string;
  /** Where the check belongs in the report: the connection, this machine's files, or an agent. */
  readonly group: "connection" | "machine" | "agents";
  /** What `rotta doctor --fix` does about a problem, when it can fix it. */
  readonly repair?: string;
  /** What else the check found, as the status check it came from reports it. */
  readonly [field: string]: unknown;
}

/** What became of one fix: it was applied, it failed, or the person said no. */
export interface FixResult {
  readonly check: string;
  readonly title: string;
  readonly repair: string;
  readonly status: "fixed" | "failed" | "declined";
  /** What the fix did, or why it failed. */
  readonly detail?: string;
}

export interface DoctorReport {
  readonly cli: { readonly version: string };
  readonly config: Inspection["identity"]["config"];
  readonly checks: ReadonlyArray<DoctorCheck>;
  /** The fixes doctor tried, in order. */
  readonly fixes: ReadonlyArray<FixResult>;
  /** Whether no check found a problem, after the fixes. */
  readonly ok: boolean;
}

/**
 * Whether doctor fixes what it can: `all` without asking, `ask` before each
 * fix, `none` to only report.
 */
export type FixMode = "all" | "ask" | "none";

export interface DoctorOptions extends StatusOptions {
  readonly fix?: FixMode | undefined;
  /** The running CLI, which a relay fix copies and records. Without it, doctor doesn't fix the relay. */
  readonly cli?: RunningCli | undefined;
  /** Asks whether to apply a check's fix, for `ask`. Default: no. */
  readonly confirm?:
    | ((check: DoctorCheck) => Effect.Effect<boolean, never, AdapterServices>)
    | undefined;
  /** Called once, with the report so far, before the first question. */
  readonly beforeAsking?:
    | ((report: DoctorReport) => Effect.Effect<void, never, AdapterServices>)
    | undefined;
  /** Progress, a line at a time. Default: stderr. */
  readonly log?: ((line: string) => void) | undefined;
  /** How long the recorded relay may take to print its version. Default: 20 seconds. */
  readonly relayTimeoutMs?: number | undefined;
}

/** A check, with the fix doctor can apply, which says what it did. */
interface Finding {
  readonly check: DoctorCheck;
  readonly apply?: Effect.Effect<string, { readonly message: string }, AdapterServices>;
}

const octal = (mode: number): string => (mode & 0o777).toString(8).padStart(3, "0");

/** A failure of any kind as a message. */
const failed = (error: unknown) => ({
  message:
    isObject(error) && typeof error["message"] === "string"
      ? error["message"]
      : describeCause(error),
});

// ---------------------------------------------------------------------------
// This machine's files

/** Whether the config file is valid. An invalid one is ignored whole, so nothing in it is used. */
const checkConfig = (config: Inspection["identity"]["config"]): DoctorCheck => {
  const check = { name: "config", title: "Config file", group: "machine" } as const;
  if (config.error !== undefined) {
    return {
      ...check,
      status: "problem",
      file: config.file,
      detail: `${config.file} ${config.error}, so its server URL, relay record, \`paths\` rules and hooks are ignored`,
      fix: `correct ${config.file}, or move it aside and run \`rotta setup --url <the server's URL>\``,
    };
  }
  return {
    ...check,
    status: "ok",
    file: config.file,
    detail: config.exists ? "valid" : "none yet; `rotta setup` writes it",
  };
};

/** Whether credentials.json is readable by its owner alone, as `rotta login` writes it. */
const checkCredentials = (
  env: NodeJS.ProcessEnv,
): Effect.Effect<Finding, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = yield* credentialsFile(env);
    const check = { name: "credentials", title: "Credentials", group: "machine", file } as const;
    const info = yield* fs.stat(file).pipe(Effect.result);
    if (info._tag === "Failure") {
      return info.failure.reason._tag === "NotFound"
        ? { check: { ...check, status: "ok", detail: "no sign-in stored" } }
        : {
            check: {
              ...check,
              status: "unknown",
              detail: `${file} can't be checked: ${describeCause(info.failure)}`,
            },
          };
    }
    const mode = info.success.mode;
    if ((mode & 0o077) === 0) {
      return { check: { ...check, status: "ok", detail: `${file} is readable only by you` } };
    }
    return {
      check: {
        ...check,
        status: "problem",
        mode: octal(mode),
        detail: `${file} has mode ${octal(mode)}, so other users on this machine can read your sign-ins`,
        fix: `run \`chmod 600 ${file}\``,
        repair: `make ${file} readable only by you, with chmod 600`,
      },
      apply: fs
        .chmod(file, 0o600)
        .pipe(Effect.as(`made ${file} readable only by you`), Effect.mapError(failed)),
    };
  });

/**
 * Copies the running CLI into place and records it as the relay, as `rotta
 * setup` does: the binary to its fixed path, or the runtime and script of a
 * CLI run from a checkout.
 */
const reinstallRelay = (cli: RunningCli, env: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    const record = yield* relayRecord(cli, env);
    const copied =
      cli.kind === "binary" ? yield* installBinary(cli.path, record.command) : undefined;
    yield* recordRelay(record, env);
    const copy =
      copied === "copied" && cli.kind === "binary"
        ? `copied ${cli.path} to ${record.command}, and `
        : copied === "made executable"
          ? `made ${record.command} executable, and `
          : "";
    return `${copy}recorded \`${commandLine(record)}\` as the relay`;
  }).pipe(Effect.mapError(failed));

/** What a relay fix does, for `cli`. */
const reinstallRepair = (cli: RunningCli, env: NodeJS.ProcessEnv) =>
  Effect.map(relayRecord(cli, env), (record) =>
    cli.kind === "binary"
      ? `copy this CLI to ${record.command} and record it as the relay, as \`rotta setup\` does`
      : `record this CLI, \`${commandLine(record)}\`, as the relay, as \`rotta setup\` does`,
  );

/**
 * Whether the relay setup recorded exists and runs, printing its version,
 * and whether the `relay` file the Claude Code plugin reads holds the same
 * record as the config file.
 */
const checkRelay = (
  inspection: Inspection,
  options: DoctorOptions,
): Effect.Effect<Finding, never, AdapterServices> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { env, record, identity } = inspection;
    const status = inspection.report.relay;
    const check = { name: "relay", title: "Relay", group: "machine" } as const;
    if (identity.config.error !== undefined) {
      return {
        check: {
          ...check,
          status: "unknown",
          detail: "the config file is invalid, so the relay record in it isn't read",
        },
      };
    }
    const cli = options.cli;
    const reinstall =
      cli === undefined
        ? {}
        : {
            repair: yield* reinstallRepair(cli, env),
            apply: reinstallRelay(cli, env),
          };
    const broken = (detail: string): Finding => {
      const { apply, ...repair } = reinstall;
      return {
        check: {
          ...check,
          ...(record === undefined ? {} : { command: record.command, args: record.args }),
          status: "problem",
          detail,
          fix: "run `rotta setup`",
          ...repair,
        },
        ...(apply === undefined ? {} : { apply }),
      };
    };
    // An earlier rotta's integrations read only its record, so setup, which
    // checks their versions first, replaces it.
    if (status.earlier === true) return { check: { ...check, ...status } };
    if (status.status === "problem" || record === undefined) return broken(status.detail);

    const line = `\`${commandLine(record)}\``;
    const info = yield* fs.stat(record.command).pipe(Effect.option);
    if (info._tag === "None") {
      return broken(
        `the recorded relay, ${record.command}, doesn't exist, so agents can't start rotta`,
      );
    }
    if ((info.value.mode & 0o111) === 0) {
      return broken(
        `the recorded relay, ${record.command}, isn't executable, so agents can't start rotta`,
      );
    }
    const ran = yield* runProgram(record.command, [...(record.args ?? []), "--version"], {
      env,
      captureStderr: true,
      timeout: `${options.relayTimeoutMs ?? 20_000} millis`,
    }).pipe(Effect.result);
    if (ran._tag === "Failure") {
      return broken(`the recorded relay, ${line}, didn't run: ${describeCause(ran.failure)}`);
    }
    if (ran.success.exitCode !== 0) {
      const output = `${ran.success.stderr}\n${ran.success.stdout}`.trim();
      return broken(
        `the recorded relay, ${line}, exited ${ran.success.exitCode} on --version${output === "" ? "" : `: ${output.slice(0, 300)}`}`,
      );
    }
    const printed = ran.success.stdout.trim();
    if (!printed.startsWith("rotta ")) {
      return broken(
        `the recorded relay, ${line}, isn't rotta: it printed ${printed === "" ? "nothing" : `\`${printed.split("\n")[0]!.slice(0, 100)}\``} for --version`,
      );
    }
    const reported = printed.replace(/^rotta /, "");

    // The Claude Code plugin's launcher reads the `relay` file, not config.json.
    const file = yield* relayFile(env);
    const text = yield* readOrUndefined(file);
    if (text !== relayFileText(record)) {
      return {
        check: {
          ...check,
          command: record.command,
          ...(record.args === undefined ? {} : { args: record.args }),
          status: "problem",
          detail: `${file} ${text === undefined ? "is missing" : "doesn't hold the relay record in config.json"}, so the Claude Code plugin ${text === undefined ? "can't start the relay" : "may start another command"}`,
          fix: "run `rotta setup`",
          repair: `write config.json's relay record, ${line}, to ${file} again`,
        },
        apply: recordRelay(record, env).pipe(
          Effect.as(`wrote ${line} to ${file}`),
          Effect.mapError(failed),
        ),
      };
    }
    return {
      check: {
        ...check,
        command: record.command,
        ...(record.args === undefined ? {} : { args: record.args }),
        version: reported,
        status: "ok",
        detail: `${commandLine(record)}, which runs (${reported})`,
      },
    };
  });

/**
 * A repository's `.mcp.json` files that register a `rotta` server other than
 * the relay: in the directory and each one above it, since a harness may
 * load one from a directory above the one a session starts in. A `rotta`
 * server that runs `rotta mcp`, or that names the server this directory
 * uses, isn't another server.
 */
const checkMcpJson = (
  inspection: Inspection,
): Effect.Effect<DoctorCheck, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const check = { name: "mcp_json", title: "Project MCP", group: "machine" } as const;
    const url = inspection.report.server.url;
    const record = inspection.record;
    const others: Array<{ readonly file: string; readonly registers: string }> = [];
    const unreadable: Array<string> = [];
    let dir = inspection.identity.directory;
    for (;;) {
      const file = path.join(dir, ".mcp.json");
      const text = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => undefined));
      if (text !== undefined) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch (error) {
          unreadable.push(`${file} isn't JSON: ${(error as Error).message}`);
        }
        const servers = isObject(parsed) ? parsed["mcpServers"] : undefined;
        const entry = isObject(servers) ? servers["rotta"] : undefined;
        const registers =
          entry === undefined ? undefined : otherServer(entry, url, record, path, inspection.env);
        if (registers !== undefined) others.push({ file, registers });
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    if (others.length > 0) {
      const files = others.map((other) => other.file);
      return {
        ...check,
        status: "problem",
        files,
        detail: others
          .map(
            (other) =>
              `${other.file} registers a rotta server, ${other.registers}, which agents started under ${path.dirname(other.file)} load besides the relay`,
          )
          .join("\n"),
        fix: `remove the \`rotta\` server from ${files.join(" and ")}, or have the repository's owners remove it: the file belongs to the repository, so doctor doesn't change it`,
      };
    }
    if (unreadable.length > 0) {
      return { ...check, status: "unknown", detail: unreadable.join("\n") };
    }
    return {
      ...check,
      status: "ok",
      detail: "no project .mcp.json registers another rotta server",
    };
  });

/**
 * `text` with its `${VAR}` and `${VAR:-default}` references to `env`
 * expanded, as Claude Code expands a `.mcp.json` server's values. Undefined
 * when one names a variable that's unset and has no default, which Claude
 * Code leaves as it is.
 */
const expand = (text: string, env: NodeJS.ProcessEnv): string | undefined => {
  let unset = false;
  const expanded = text.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,
    (reference, name: string, fallback: string | undefined) => {
      const value = env[name] ?? fallback;
      if (value === undefined) unset = true;
      return value ?? reference;
    },
  );
  return unset ? undefined : expanded;
};

/**
 * Whether `named` is the server at `url`, after expanding its references to
 * `env`. One that names an unset variable can't be told apart, so it
 * counts as the same.
 */
const sameServer = (named: string, url: string | undefined, env: NodeJS.ProcessEnv): boolean => {
  const value = expand(named, env);
  if (value === undefined) return true;
  try {
    return url !== undefined && withMcpPath(value) === url;
  } catch {
    return false;
  }
};

/** What a `.mcp.json`'s `rotta` entry runs when it isn't the relay, or undefined when it is. */
const otherServer = (
  entry: unknown,
  url: string | undefined,
  record: RelayRecord | undefined,
  path: Path.Path,
  env: NodeJS.ProcessEnv,
): string | undefined => {
  if (!isObject(entry)) return "an entry that isn't an object";
  if (typeof entry["url"] === "string") {
    const named = entry["url"];
    return sameServer(named, url, env) ? undefined : `the server at ${named}`;
  }
  if (typeof entry["command"] === "string") {
    // Claude Code runs the command and arguments with their references expanded.
    const value = (text: string) => expand(text, env) ?? text;
    const raw = [entry["command"], ...(Array.isArray(entry["args"]) ? entry["args"] : [])];
    const [command, ...args] = raw.map((part) => value(String(part)));
    const shown = `\`${raw.map(String).join(" ")}\``;
    const relay =
      args.includes("mcp") &&
      (command === record?.command || path.basename(command ?? "") === "rotta");
    if (!relay) return shown;
    // The relay reaches the server its environment's ROTTA_MCP_URL names
    // before the config file's, unless it's empty.
    const named = isObject(entry["env"]) ? entry["env"]["ROTTA_MCP_URL"] : undefined;
    return typeof named !== "string" || expand(named, env) === "" || sameServer(named, url, env)
      ? undefined
      : `${shown} with ROTTA_MCP_URL ${named}`;
  }
  return "an entry with no command or URL";
};

// ---------------------------------------------------------------------------
// The server

/** Whether the server and this CLI are on one release. A dev build on either side isn't compared. */
export const checkRelease = (report: Pick<StatusReport, "cli" | "server">): DoctorCheck => {
  const check = { name: "release", title: "Release", group: "connection" } as const;
  const { server, cli } = report;
  if (server.status !== "ok" || server.version === undefined) {
    return {
      ...check,
      status: "unknown",
      cli: cli.version,
      detail: `this CLI is ${cli.version}; the server ${server.status === "ok" ? "didn't say its version" : "couldn't be asked"}`,
    };
  }
  const versions = { cli: cli.version, server: server.version };
  const order = compareVersions(cli.version, server.version);
  if (order === undefined) {
    return {
      ...check,
      ...versions,
      status: "ok",
      detail: `the server is ${server.version}, and this CLI ${cli.version}; a dev build isn't compared`,
    };
  }
  if (order === 0)
    return { ...check, ...versions, status: "ok", detail: `both are ${cli.version}` };
  const detail = `the server is ${server.version}, and this CLI ${cli.version}`;
  return {
    ...check,
    ...versions,
    status: "problem",
    detail,
    fix:
      order < 0
        ? `update this CLI to ${server.version}, then run \`rotta setup\``
        : `update the server to ${cli.version}: deploy @michaeldwan/rotta-worker ${cli.version}, or ask whoever runs it; or use a CLI of ${server.version}`,
  };
};

// ---------------------------------------------------------------------------
// The agents

/** The context an agent's fix runs with: the relay as recorded when it runs, since an earlier fix may have changed it. */
const fixContext = (inspection: Inspection) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const { env } = inspection;
    const { config, error } = yield* readConfig(yield* configFile(env));
    const problem = config.relay === undefined ? "there's none" : yield* relayError(config.relay);
    if (error !== undefined || problem !== undefined) {
      return yield* Effect.fail({
        message: `the relay record can't be read (${error ?? problem}); fix the relay first`,
      });
    }
    const record = config.relay as RelayRecord;
    return {
      ...inspection.context,
      relay: (harness: string) => relayCommand(record, harness, env, path),
    } satisfies AdapterContext;
  });

/** Runs setup's steps for one agent, as `rotta setup <agent>` does, failing when one fails. */
const setUpAgain = (
  adapter: HarnessAdapter,
  inspection: Inspection,
  steps: ReadonlyArray<"register" | "installSkills">,
) =>
  Effect.gen(function* () {
    const context = yield* fixContext(inspection);
    const done: Array<string> = [];
    for (const step of steps) {
      const result: StepResult = yield* adapter[step](context).pipe(Effect.mapError(failed));
      if (result.status === "failed") {
        return yield* Effect.fail({
          message: result.fix === undefined ? result.detail : `${result.detail}; ${result.fix}`,
        });
      }
      if (result.status === "changed") done.push(result.summary ?? result.detail);
    }
    return done.length > 0 ? done.join(", ") : "nothing changed";
  });

/** An agent's integration check, with setup's steps as the fix when it's missing, turned off, or behind this CLI. */
const integrationFinding = (integration: IntegrationCheck, inspection: Inspection): Finding => {
  const { name, ...rest } = integration;
  const check: DoctorCheck = {
    ...rest,
    agent: name,
    name: `integration:${name}`,
    title: integration.title,
    group: "agents",
  };
  const adapter = inspection.adapters.find((each) => each.name === integration.name);
  if (check.status !== "problem" || adapter === undefined || !integration.agent_installed) {
    return { check };
  }
  const { installed, expected } = integration;
  if (installed === undefined) {
    return {
      check: { ...check, repair: `install rotta in ${integration.title}, as \`rotta setup\` does` },
      apply: setUpAgain(adapter, inspection, ["register", "installSkills"]),
    };
  }
  // Only an integration behind this CLI's release can be brought up to it.
  const behind = expected !== undefined && (compareVersions(installed, expected) ?? 0) < 0;
  const off = integration.disabled === true;
  if (!behind && !off) return { check };
  const named = integration.integration ?? "its integration";
  const change =
    off && behind ? `turn on and update ${named}` : off ? `turn ${named} on` : `update ${named}`;
  return {
    check: { ...check, repair: `${change} in ${integration.title}, as \`rotta setup\` does` },
    apply: setUpAgain(adapter, inspection, ["register", "installSkills"]),
  };
};

/** Whether each installed agent that registers the relay itself, as Codex does, runs the recorded one. */
const checkRegistrations = (
  inspection: Inspection,
): Effect.Effect<ReadonlyArray<Finding>, never, AdapterServices> =>
  Effect.forEach(
    inspection.adapters.filter(
      (adapter) =>
        adapter.registration !== undefined &&
        inspection.report.integrations.some(
          (integration) => integration.name === adapter.name && integration.agent_installed,
        ),
    ),
    (adapter) =>
      Effect.gen(function* () {
        const check = {
          name: `registration:${adapter.name}`,
          title: `${adapter.title} relay`,
          group: "agents",
        } as const;
        if (inspection.record === undefined) {
          return {
            check: {
              ...check,
              status: "unknown",
              detail:
                inspection.identity.config.error === undefined
                  ? "there's no relay record to compare its registration with"
                  : "the config file is invalid, so there's no relay record to compare its registration with",
            },
          };
        }
        const read = yield* askAgent(
          adapter.registration!(inspection.context),
          inspection.agentTimeoutMs,
        ).pipe(Effect.result);
        if (read._tag === "Failure") {
          return {
            check: {
              ...check,
              status: "unknown",
              detail: `couldn't read its registration: ${read.failure.message}`,
            },
          };
        }
        if (read.success.matches) {
          return { check: { ...check, status: "ok", detail: read.success.detail } };
        }
        return {
          check: {
            ...check,
            status: "problem",
            detail: read.success.detail,
            fix: `run \`rotta setup ${adapter.name}\``,
            repair: `register the recorded relay with ${adapter.title}, as \`rotta setup\` does`,
          },
          apply: setUpAgain(adapter, inspection, ["register"]),
        } satisfies Finding;
      }),
    { concurrency: "unbounded" },
  );

// ---------------------------------------------------------------------------

/** Every check, with the fixes doctor can apply. Changes nothing. */
const diagnose = (
  options: DoctorOptions,
): Effect.Effect<
  { readonly inspection: Inspection; readonly findings: ReadonlyArray<Finding> },
  never,
  AdapterServices
> =>
  Effect.gen(function* () {
    const inspection = yield* inspect(options);
    const { report, identity } = inspection;
    // An invalid config file is one problem, reported once: a value it would
    // have given is unknown, not missing.
    const ignored = <C extends Check>(check: C, missing: boolean, what: string): Check =>
      identity.config.error !== undefined && missing && check.status === "problem"
        ? { status: "unknown", detail: `the config file is invalid, so ${what} isn't read from it` }
        : check;
    const [credentials, relay, mcpJson, registrations] = yield* Effect.all(
      [
        checkCredentials(inspection.env),
        checkRelay(inspection, options),
        checkMcpJson(inspection),
        checkRegistrations(inspection),
      ],
      { concurrency: "unbounded" },
    );
    // Their own `name`s become `project` and `agent`, since a doctor check's `name` names the check.
    const { name: _project, ...project } = report.project;
    const connection: ReadonlyArray<Finding> = [
      {
        check: {
          ...ignored(report.server, report.server.url === undefined, "the server URL"),
          name: "server",
          title: "Server",
          group: "connection",
        },
      },
      { check: { ...report.sign_in, name: "sign_in", title: "Sign-in", group: "connection" } },
      {
        check: {
          ...ignored(project, report.project.name === undefined, "the project"),
          ...(report.project.name === undefined ? {} : { project: report.project.name }),
          name: "project",
          title: "Project",
          group: "connection",
        },
      },
      { check: checkRelease(report) },
    ];
    const machine: ReadonlyArray<Finding> = [
      { check: checkConfig(identity.config) },
      credentials,
      relay,
      { check: mcpJson },
    ];
    const agents = report.integrations.flatMap((integration) => [
      integrationFinding(integration, inspection),
      ...registrations.filter(
        (finding) => finding.check.name === `registration:${integration.name}`,
      ),
    ]);
    return { inspection, findings: [...connection, ...machine, ...agents] };
  });

const reportOf = (
  inspection: Inspection,
  findings: ReadonlyArray<Finding>,
  fixes: ReadonlyArray<FixResult>,
): DoctorReport => {
  // A problem whose fix ran and didn't clear it is left to be fixed by hand.
  const ran = new Set(fixes.filter((each) => each.status !== "declined").map((each) => each.check));
  const checks = findings.map(({ check }) => {
    // What says which check it is and how it came out comes first.
    const { name, title, group, status, detail, fix, ...rest } = check;
    const { repair, ...others } = rest;
    const kept = ran.has(name) ? undefined : repair;
    return {
      name,
      title,
      group,
      status,
      detail,
      ...(fix === undefined ? {} : { fix }),
      ...(kept === undefined ? {} : { repair: kept }),
      ...others,
    } satisfies DoctorCheck;
  });
  return {
    cli: inspection.report.cli,
    config: inspection.identity.config,
    checks,
    fixes,
    ok: checks.every((check) => check.status !== "problem"),
  };
};

/** How many times doctor checks again after fixing, for problems a fix uncovers. */
const rounds = 3;

/**
 * Runs every check and, as `options.fix` says, fixes what it can, asking
 * first with `ask`. After fixing, it checks again, and fixes a problem a fix
 * uncovered, up to a few times. Each fix is tried once. Reports where things
 * stand at the end.
 */
export const runDoctor = (
  options: DoctorOptions = {},
): Effect.Effect<DoctorReport, never, AdapterServices> =>
  Effect.gen(function* () {
    const mode = options.fix ?? "none";
    const log = options.log ?? ((line: string) => process.stderr.write(`rotta doctor: ${line}\n`));
    let { inspection, findings } = yield* diagnose(options);
    const fixes: Array<FixResult> = [];
    if (mode === "none") return reportOf(inspection, findings, fixes);
    const tried = new Set<string>();
    let asked = false;
    for (let round = 0; round < rounds; round++) {
      const todo = findings.filter(
        (finding) =>
          finding.check.status === "problem" &&
          finding.apply !== undefined &&
          !tried.has(finding.check.name),
      );
      if (todo.length === 0) break;
      let applied = 0;
      for (const { check, apply } of todo) {
        tried.add(check.name);
        const repair = check.repair ?? "fix it";
        const result = { check: check.name, title: check.title, repair };
        if (mode === "ask") {
          if (!asked && options.beforeAsking !== undefined) {
            yield* options.beforeAsking(reportOf(inspection, findings, fixes));
          }
          asked = true;
          const yes = options.confirm === undefined ? false : yield* options.confirm(check);
          if (!yes) {
            fixes.push({ ...result, status: "declined" });
            continue;
          }
        }
        // At a terminal, the question says what's being fixed.
        if (mode === "all") yield* Effect.sync(() => log(`${check.title}: ${repair}`));
        const outcome = yield* apply!.pipe(Effect.result);
        applied++;
        fixes.push(
          outcome._tag === "Success"
            ? { ...result, status: "fixed", detail: outcome.success }
            : { ...result, status: "failed", detail: outcome.failure.message },
        );
      }
      if (applied === 0) break;
      ({ inspection, findings } = yield* diagnose(options));
    }
    // A fix that ran but left its problem didn't fix it.
    const left = new Set(
      findings.filter((finding) => finding.check.status === "problem").map((f) => f.check.name),
    );
    const outcomes = fixes.map((fix): FixResult =>
      fix.status === "fixed" && left.has(fix.check)
        ? {
            ...fix,
            status: "failed",
            detail: `${fix.detail ?? "it ran"}, but the problem is still there`,
          }
        : fix,
    );
    return reportOf(inspection, findings, outcomes);
  });
