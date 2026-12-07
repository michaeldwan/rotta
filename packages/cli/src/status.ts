// `rotta status`: what this machine is connected to, and whether it works.
// It reads the config file, the stored sign-in and each agent's integration,
// and asks the server two things with short timeouts: the `projects` tool,
// whose answer carries the server's version and says whether it has this
// directory's project, and `/_/me`, who the server takes the caller to be.
//
// It changes nothing. In particular it never renews an expired sign-in:
// Cloudflare Access replaces the refresh token on each renewal, so a renewal
// has to be saved to credentials.json, and status doesn't write it. An
// expired access token is reported as one the relay renews on its next call.
//
// Each part is a check `rotta doctor` runs too: `askServer` and the
// `check*` functions build them, `inspect` runs them all and keeps what they
// read for doctor's own checks, and `runStatus` returns the report alone.
import { isObject } from "@rotta/core";
import { isLoopbackHost } from "@rotta/server";
import { Clock, Effect, Path } from "effect";
import { configFile, readConfig, relayError, type RelayRecord, shellPath } from "./config.ts";
import { type FoundSignIn, loginFix, originOf, readSignIn } from "./credentials.ts";
import {
  type AdapterContext,
  type AdapterServices,
  findOnPath,
  type HarnessAdapter,
  HarnessError,
  relayCommand,
  type RunCommand,
  runWith,
} from "./harnesses/adapter.ts";
import { adapters as knownAdapters } from "./harnesses/index.ts";
import {
  type Found,
  identify,
  type Identity,
  type Missing,
  type ProjectSource,
  type UrlSource,
} from "./identify.ts";
import { compareInstalled, expectedVersion } from "./integrationVersion.ts";
import { send } from "./upstream.ts";
import { version } from "./version.ts";

/**
 * How a check came out: `ok`; a `problem`, with its fix when there's one;
 * `unknown` when it couldn't be checked, such as a project on a server that
 * doesn't answer; `none` when there's nothing to check, such as an agent
 * that isn't installed.
 */
export type CheckStatus = "ok" | "problem" | "unknown" | "none";

export interface Check {
  readonly status: CheckStatus;
  /** What was found, or what's wrong. */
  readonly detail: string;
  /** How to fix a problem, when it's known. */
  readonly fix?: string;
}

/** The server this directory uses, and whether it answers. */
export interface ServerCheck extends Check {
  /** The server's MCP URL; absent when none is set. */
  readonly url?: string;
  /** Where the URL came from, as `rotta identify` says. */
  readonly source?: UrlSource;
  /** The `paths` rule the URL came from. */
  readonly path?: string;
  /** Whether the server answered, even if it refused the sign-in. */
  readonly answers?: boolean;
  /** The version the server reports. */
  readonly version?: string;
}

/** The sign-in for the server, as stored and as the server takes it. */
export interface SignInCheck extends Check {
  /** Whether the server needs one: a loopback server doesn't. */
  readonly needed?: boolean;
  /** Who the server takes the caller to be. */
  readonly user?: string;
  /** When the stored access token expires. */
  readonly expires_at?: string;
  /** Whether the relay can renew it when it expires. */
  readonly renews?: boolean;
  /** The credentials file. */
  readonly file?: string;
}

/** This directory's project, and whether the server has it. */
export interface ProjectCheck extends Check {
  readonly name?: string;
  /** Where the name came from, as `rotta identify` says. */
  readonly source?: ProjectSource;
  /** The `paths` rule the name came from. */
  readonly path?: string;
  /** Whether the server has it, when the server could be asked. */
  readonly on_server?: boolean;
  /** The project's own name, when this one is an alias of it. */
  readonly alias_of?: string;
}

/** The command setup recorded for agents to start the relay with. */
export interface RelayCheck extends Check {
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
  /** Whether the record is the `{node, cli}` one an earlier rotta's setup wrote. */
  readonly earlier?: boolean;
}

/** One agent's rotta integration: whether it's installed, and on this CLI's version. */
export interface IntegrationCheck extends Check {
  /** The agent, as `rotta setup` names it. */
  readonly name: string;
  readonly title: string;
  /** Whether the agent itself is on this machine. */
  readonly agent_installed: boolean;
  /** The integration, such as `rotta@rotta`, when it's installed. */
  readonly integration?: string;
  /** Its installed version. */
  readonly installed?: string;
  /** This CLI's release, when the installed version was compared with it. */
  readonly expected?: string;
  /** Whether the integration is installed but turned off in the agent. */
  readonly disabled?: boolean;
}

export interface StatusReport {
  readonly cli: { readonly version: string };
  readonly config: Identity["config"];
  readonly server: ServerCheck;
  readonly sign_in: SignInCheck;
  readonly project: ProjectCheck;
  readonly relay: RelayCheck;
  readonly integrations: ReadonlyArray<IntegrationCheck>;
  /** Whether no check found a problem. */
  readonly ok: boolean;
}

export interface StatusOptions {
  /** The directory whose project to check. Default: the current directory. */
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  /** The integrations to check. Default: every adapter with one. */
  readonly adapters?: ReadonlyArray<HarnessAdapter> | undefined;
  /** Runs the agents' programs. Default: with `env`. */
  readonly run?: RunCommand | undefined;
  /**
   * This CLI's release, which the integrations should be on. Default
   * (`expectedVersion`): the version a packed CLI was built as; none from
   * source, which compares none.
   */
  readonly release?: string | undefined;
  /** For the requests to the server. Default: fetch. */
  readonly fetchFn?: typeof fetch | undefined;
  /** How long each request to the server may take. Default: 5 seconds. */
  readonly timeoutMs?: number | undefined;
  /** How long each question to an agent's CLI may take. Default: 30 seconds. */
  readonly agentTimeoutMs?: number | undefined;
}

/**
 * `ask`, a read-only question to an agent's CLI, failing after `timeoutMs`
 * so an agent that hangs is reported rather than holding up the report.
 */
export const askAgent = <A, E, R>(
  ask: Effect.Effect<A, E, R>,
  timeoutMs: number,
): Effect.Effect<A, E | HarnessError, R> =>
  Effect.timeoutOrElse(ask, {
    duration: `${timeoutMs} millis`,
    orElse: () =>
      Effect.fail(
        new HarnessError({ message: `it didn't answer within ${timeoutMs / 1000} seconds` }),
      ),
  });

// ---------------------------------------------------------------------------
// Asking the server

/** A project as the `projects` tool lists it. */
export interface ListedProject {
  readonly name: string;
  readonly aliases: ReadonlyArray<string>;
}

/**
 * What the server said: it `answered`, with its version, its projects and
 * who it takes the caller to be, each when it said, or why its `projects`
 * tool failed; it `refused` the sign-in; it's `unreachable`; or it `failed`
 * the request.
 */
export type ServerAnswer =
  | {
      readonly kind: "answered";
      readonly version?: string;
      readonly projects?: ReadonlyArray<ListedProject>;
      readonly user?: string;
      readonly toolError?: string;
    }
  | { readonly kind: "refused"; readonly status: number }
  | { readonly kind: "unreachable"; readonly message: string }
  | { readonly kind: "failed"; readonly message: string };

/** The server's version in a result's `_meta`, as every result from a rotta server carries it. */
const serverVersion = (result: Record<string, unknown>): string | undefined => {
  const meta = result["_meta"];
  const info = isObject(meta) ? meta["io.modelcontextprotocol/serverInfo"] : undefined;
  const version = isObject(info) ? info["version"] : undefined;
  return typeof version === "string" ? version : undefined;
};

/** Why a tool's result is an error, or undefined when it isn't one. */
const toolError = (result: Record<string, unknown>): string | undefined => {
  if (result["isError"] !== true) return undefined;
  const content = Array.isArray(result["content"]) ? result["content"] : [];
  const text = content
    .map((part) => (isObject(part) && typeof part["text"] === "string" ? part["text"] : ""))
    .join(" ")
    .trim();
  return text === "" ? "it gave no reason" : text.slice(0, 300);
};

/** The projects in the `projects` tool's result, or undefined when it isn't a listing. */
const listedProjects = (
  result: Record<string, unknown>,
): ReadonlyArray<ListedProject> | undefined => {
  if (result["isError"] === true) return undefined;
  const content = result["structuredContent"];
  const items = isObject(content) ? content["items"] : undefined;
  if (!Array.isArray(items)) return undefined;
  return items.flatMap((item): ReadonlyArray<ListedProject> => {
    if (!isObject(item) || typeof item["name"] !== "string") return [];
    const aliases = Array.isArray(item["aliases"])
      ? item["aliases"].filter((alias): alias is string => typeof alias === "string")
      : [];
    return [{ name: item["name"], aliases }];
  });
};

/**
 * Who the server at `url` takes the caller to be, from `GET /_/me`, which a
 * rotta Worker answers. Undefined when it doesn't say.
 */
const whoAmI = (
  url: string,
  authorization: string | undefined,
  timeoutMs: number,
  fetchFn: typeof fetch,
): Effect.Effect<string | undefined> =>
  Effect.tryPromise({
    try: async (interrupted) => {
      const response = await fetchFn(new URL("/_/me", url), {
        headers: authorization === undefined ? {} : { authorization },
        redirect: "manual",
        signal: AbortSignal.any([interrupted, AbortSignal.timeout(timeoutMs)]),
      });
      if (!response.ok) return undefined;
      const body: unknown = await response.json();
      return isObject(body) && typeof body["user"] === "string" ? body["user"] : undefined;
    },
    catch: (error) => error,
  }).pipe(Effect.orElseSucceed(() => undefined));

/**
 * Asks the server at `url` for its projects, with the sign-in's
 * `authorization` when there's one to send, and who it takes the caller to
 * be. Two requests at once, each with `timeoutMs`. Never fails.
 */
export const askServer = (
  url: string,
  options: {
    readonly authorization?: string | undefined;
    readonly timeoutMs?: number | undefined;
    readonly fetchFn?: typeof fetch | undefined;
  } = {},
): Effect.Effect<ServerAnswer> =>
  Effect.gen(function* () {
    const timeoutMs = options.timeoutMs ?? 5_000;
    const fetchFn = options.fetchFn ?? fetch;
    const [outcome, user] = yield* Effect.all(
      [
        send({
          url,
          method: "tools/call",
          params: { name: "projects", arguments: {} },
          authorization: options.authorization,
          timeoutMs,
          fetchFn,
        }),
        whoAmI(url, options.authorization, timeoutMs, fetchFn),
      ],
      { concurrency: "unbounded" },
    );
    switch (outcome.kind) {
      case "result": {
        const version = serverVersion(outcome.result);
        const projects = listedProjects(outcome.result);
        const failed = toolError(outcome.result);
        return {
          kind: "answered",
          ...(version !== undefined ? { version } : {}),
          ...(projects !== undefined ? { projects } : {}),
          ...(user !== undefined ? { user } : {}),
          ...(failed !== undefined ? { toolError: failed } : {}),
        } as const;
      }
      case "unauthorized":
        return { kind: "refused", status: outcome.status } as const;
      case "unreachable":
        return { kind: "unreachable", message: outcome.message } as const;
      case "rpc-error":
        return { kind: "failed", message: outcome.message } as const;
      case "http-error":
        return {
          kind: "failed",
          message: `HTTP ${outcome.status}${outcome.body.trim() === "" ? "" : `: ${outcome.body.trim().slice(0, 200)}`}`,
        } as const;
    }
  });

// ---------------------------------------------------------------------------
// The checks

/** What a value's source reads as: "the origin remote", "ROTTA_PROJECT". */
const describeSource = (found: Found<string>): string => {
  switch (found.source) {
    case "config":
      return "the config file";
    case "paths":
      return `the config file's rule for ${found.path}`;
    case "git config":
      return "git config rotta.project";
    case "origin":
      return "the origin remote";
    default:
      return found.source;
  }
};

/** Where a found value came from, as a check reports it. */
const sourceOf = <S extends string>(found: Found<S>) => ({
  source: found.source,
  ...(found.path !== undefined ? { path: found.path } : {}),
});

/** The server this directory uses, and how it answered. */
export const checkServer = (
  url: Found<UrlSource> | Missing,
  answer: ServerAnswer | undefined,
): ServerCheck => {
  if (url.value === undefined) return { status: "problem", detail: url.missing, fix: url.fix };
  const found = { url: url.value, ...sourceOf(url) };
  const elsewhere =
    url.source === "ROTTA_MCP_URL"
      ? "ROTTA_MCP_URL"
      : url.source === "paths"
        ? `\`rotta config set url <url> --path ${shellPath(url.path ?? "")}\``
        : "`rotta config set url <url>`";
  if (answer === undefined || answer.kind === "unreachable") {
    return {
      ...found,
      status: "problem",
      answers: false,
      detail: `it doesn't answer: ${answer?.message ?? "it wasn't asked"}`,
      fix: `check that the server is running and your network reaches it; if the URL is wrong, change it with ${elsewhere}`,
    };
  }
  if (answer.kind === "failed") {
    return {
      ...found,
      status: "problem",
      answers: true,
      detail: `it answered with an error: ${answer.message}`,
      fix: `check that it's a rotta server's MCP URL, and change it with ${elsewhere} if it isn't`,
    };
  }
  if (answer.kind === "refused") {
    return { ...found, status: "ok", answers: true, detail: "it answers, and wants a sign-in" };
  }
  if (answer.toolError !== undefined) {
    return {
      ...found,
      status: "problem",
      answers: true,
      ...(answer.version !== undefined ? { version: answer.version } : {}),
      detail: `it answers, but its projects tool failed: ${answer.toolError}`,
      fix: "check the server's logs, or ask whoever runs it",
    };
  }
  return {
    ...found,
    status: "ok",
    answers: true,
    detail: "it answers",
    ...(answer.version !== undefined ? { version: answer.version } : {}),
  };
};

/**
 * The sign-in for the server at `url`: `found` as stored (none for a
 * loopback server, which needs none), whether its access token was sent,
 * and how the server answered.
 */
export const checkSignIn = (
  url: string | undefined,
  found: FoundSignIn | undefined,
  sent: boolean,
  answer: ServerAnswer | undefined,
): SignInCheck => {
  if (url === undefined) return { status: "unknown", detail: "there's no server URL" };
  const user = answer?.kind === "answered" ? answer.user : undefined;
  const who = user !== undefined ? { user } : {};
  if (isLoopbackHost(new URL(url).host)) {
    return { status: "ok", needed: false, ...who, detail: "a loopback server needs none" };
  }
  const fix = loginFix(url);
  if (found === undefined) return { status: "unknown", needed: true, detail: "it wasn't read" };
  const { file } = found;
  if (found.error !== undefined) {
    return {
      status: "problem",
      needed: true,
      file,
      detail: found.error,
      fix: `${fix}, which replaces it`,
    };
  }
  const entry = found.entry;
  if (entry === undefined) {
    return {
      status: "problem",
      needed: true,
      file,
      detail: `not signed in to ${originOf(url)}`,
      fix,
    };
  }
  const stored = {
    needed: true,
    file,
    ...(entry.expires_at !== undefined
      ? { expires_at: new Date(entry.expires_at).toISOString() }
      : {}),
    renews: entry.refresh_token !== undefined,
  };
  if (!sent) {
    // Its access token has expired, so it wasn't sent.
    const expired = `expired${stored.expires_at === undefined ? "" : ` at ${stored.expires_at}`}`;
    return entry.refresh_token !== undefined
      ? {
          ...stored,
          status: "unknown",
          detail: `its access token ${expired}; the relay renews it on its next call`,
        }
      : {
          ...stored,
          status: "problem",
          detail: `it ${expired}, and the server gave no refresh token to renew it`,
          fix,
        };
  }
  if (answer?.kind === "refused") {
    return { ...stored, status: "problem", detail: "the server refused it", fix };
  }
  if (answer?.kind === "answered") {
    return { ...stored, ...who, status: "ok", detail: "the server takes it" };
  }
  const until = stored.expires_at === undefined ? "" : ` until ${stored.expires_at}`;
  return {
    ...stored,
    status: "unknown",
    detail: `stored${until}, but the server couldn't check it`,
  };
};

/** Why a server that didn't answer the `projects` tool couldn't say whether it has a project. */
const notAsked = (answer: ServerAnswer | undefined): string => {
  if (answer === undefined) return "there's no server to ask";
  switch (answer.kind) {
    case "refused":
      return "the server wants a sign-in first";
    case "answered":
      return answer.toolError !== undefined
        ? "the server's projects tool failed"
        : "the server didn't list its projects";
    default:
      return "the server couldn't be asked";
  }
};

/** This directory's project, and whether the server has it, by name or alias, in any case. */
export const checkProject = (
  project: Found<ProjectSource> | Missing,
  directory: string,
  answer: ServerAnswer | undefined,
): ProjectCheck => {
  if (project.value === undefined) {
    return { status: "problem", detail: project.missing, fix: project.fix };
  }
  const found = { name: project.value, ...sourceOf(project) };
  const projects = answer?.kind === "answered" ? answer.projects : undefined;
  if (projects === undefined) {
    return {
      ...found,
      status: "unknown",
      detail: `from ${describeSource(project)}; ${notAsked(answer)}`,
    };
  }
  const name = project.value.toLowerCase();
  const match = projects.find(
    (listed) =>
      listed.name.toLowerCase() === name ||
      listed.aliases.some((alias) => alias.toLowerCase() === name),
  );
  if (match === undefined) {
    // ROTTA_PROJECT comes before the config file, so a config change wouldn't take.
    const another =
      project.source === "ROTTA_PROJECT"
        ? "set ROTTA_PROJECT to another, or unset it"
        : `use another with \`rotta config set project <name> --path ${shellPath(directory)}\``;
    return {
      ...found,
      status: "problem",
      on_server: false,
      detail: `from ${describeSource(project)}; the server has no project by that name`,
      fix: `ask an agent to create it with create_project, or ${another}`,
    };
  }
  const alias = match.name.toLowerCase() === name ? {} : { alias_of: match.name };
  return {
    ...found,
    ...alias,
    status: "ok",
    on_server: true,
    detail: `from ${describeSource(project)}; the server has it${match.name.toLowerCase() === name ? "" : ` as ${match.name}`}`,
  };
};

/** A relay record as the command line a harness runs. */
export const commandLine = (record: RelayRecord): string =>
  [record.command, ...(record.args ?? [])].join(" ");

/** The relay command recorded in the config file's `relay`. */
export const checkRelay = (
  relay: unknown,
  problem: string | undefined,
  file: string,
): RelayCheck => {
  if (relay === undefined) {
    return {
      status: "problem",
      detail: `${file} has no relay command, so agents can't start rotta`,
      fix: "run `rotta setup`",
    };
  }
  if (problem !== undefined) {
    // This release's integrations run only a recorded command.
    const earlier =
      isObject(relay) &&
      relay["command"] === undefined &&
      (typeof relay["node"] === "string" || typeof relay["cli"] === "string");
    return earlier
      ? {
          status: "problem",
          earlier: true,
          detail: `${file} holds the relay record of an earlier rotta, which this release's integrations can't run`,
          fix: "run `rotta setup`, which replaces it once every integration is on this release",
        }
      : {
          status: "problem",
          detail: `${file}'s relay record can't be run: ${problem}`,
          fix: "run `rotta setup`",
        };
  }
  const record = relay as RelayRecord;
  return {
    status: "ok",
    command: record.command,
    ...(record.args !== undefined && record.args.length > 0 ? { args: record.args } : {}),
    detail: commandLine(record),
  };
};

/**
 * Each agent's rotta integration: whether the agent is installed, whether
 * the integration is, and whether its version matches `release`. Adapters
 * set up only when named, as `generic`, and those with no integration of
 * their own to read are left out. Reads only.
 */
export const checkIntegrations = (
  adapters: ReadonlyArray<HarnessAdapter>,
  context: AdapterContext,
  release: string | undefined,
  timeoutMs: number,
): Effect.Effect<ReadonlyArray<IntegrationCheck>, never, AdapterServices> => {
  const expected = expectedVersion({ kind: "published" }, release);
  return Effect.forEach(
    adapters.filter(
      (adapter) => adapter.onlyWhenNamed !== true && adapter.installedVersion !== undefined,
    ),
    (adapter): Effect.Effect<IntegrationCheck, never, AdapterServices> =>
      Effect.gen(function* () {
        const agent = { name: adapter.name, title: adapter.title };
        const detected = yield* adapter.detect(context);
        if (!detected.installed) {
          return {
            ...agent,
            agent_installed: false,
            status: "none",
            detail: detected.reason,
          } as const;
        }
        const read = yield* askAgent(adapter.installedVersion!(context), timeoutMs).pipe(
          Effect.result,
        );
        if (read._tag === "Failure") {
          return {
            ...agent,
            agent_installed: true,
            status: "unknown",
            detail: `couldn't read its rotta integration: ${read.failure.message}`,
          } as const;
        }
        const installed = read.success;
        if (installed === undefined) {
          return {
            ...agent,
            agent_installed: true,
            status: "problem",
            detail: "rotta isn't installed in it",
            fix: "run `rotta setup`",
          } as const;
        }
        const { step, ...versions } = compareInstalled(adapter, installed, expected);
        const off = installed.disabled === true;
        const found = {
          ...agent,
          agent_installed: true,
          integration: installed.integration,
          ...versions,
          ...(off ? { disabled: true } : {}),
        };
        const named = `${installed.integration} ${installed.version}`;
        const turnedOff = `turned off, so ${adapter.title} doesn't load it`;
        if (step.status === "failed") {
          return {
            ...found,
            status: "problem",
            detail: off ? `${step.detail}; it's also ${turnedOff}` : step.detail,
            ...(step.fix !== undefined ? { fix: step.fix } : {}),
          };
        }
        return off
          ? {
              ...found,
              status: "problem",
              detail: `${named} is installed but ${turnedOff}`,
              fix: "run `rotta setup`",
            }
          : {
              ...found,
              status: "ok",
              detail:
                expected.kind === "release" ? named : `${named}, not compared with this dev CLI`,
            };
      }),
    { concurrency: "unbounded" },
  );
};

// ---------------------------------------------------------------------------

/** What `inspect` read and asked on the way to a status report, for `rotta doctor`'s own checks. */
export interface Inspection {
  readonly report: StatusReport;
  readonly identity: Identity;
  /** How the server answered, when there's a URL to ask. */
  readonly answer: ServerAnswer | undefined;
  /** The environment the checks read. */
  readonly env: NodeJS.ProcessEnv;
  /** The config file's `relay`, when it's a record this CLI's setup writes. */
  readonly record: RelayRecord | undefined;
  /** What the integration checks ran with. */
  readonly context: AdapterContext;
  /** How long each question to an agent's CLI may take. */
  readonly agentTimeoutMs: number;
  readonly adapters: ReadonlyArray<HarnessAdapter>;
}

/**
 * Runs every status check at once, and keeps what they read. Changes
 * nothing.
 */
export const inspect = (
  options: StatusOptions = {},
): Effect.Effect<Inspection, never, AdapterServices> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const env = options.env ?? process.env;
    const identity = yield* identify({
      cwd: options.cwd,
      env,
      // Status doesn't need the harness, so it doesn't read the process table.
      processes: Effect.succeed(undefined),
    });
    const url = identity.url.value;
    const local = url !== undefined && !isLoopbackHost(new URL(url).host);
    const found = local ? yield* readSignIn(url, env) : undefined;
    const now = yield* Clock.currentTimeMillis;
    // Only an access token that hasn't expired is sent: renewing one writes credentials.json.
    const token =
      found?.entry !== undefined &&
      (found.entry.expires_at === undefined || found.entry.expires_at > now)
        ? found.entry.access_token
        : undefined;

    const file = yield* configFile(env);
    const { config } = yield* readConfig(file);
    const problem = config.relay === undefined ? undefined : yield* relayError(config.relay);
    const record =
      config.relay !== undefined && problem === undefined
        ? (config.relay as RelayRecord)
        : undefined;
    // Status reads each integration's version, which doesn't start the relay.
    const context: AdapterContext = {
      env,
      source: { kind: "published" },
      relay: (harness) => relayCommand(record ?? { command: "rotta" }, harness, env, path),
      which: (program) => findOnPath(program, env),
      run: options.run ?? runWith(env),
    };
    const adapters = options.adapters ?? knownAdapters;
    const agentTimeoutMs = options.agentTimeoutMs ?? 30_000;

    const [cli, answer, integrations] = yield* Effect.all(
      [
        version,
        url === undefined
          ? Effect.succeed(undefined)
          : askServer(url, {
              authorization: token === undefined ? undefined : `Bearer ${token}`,
              timeoutMs: options.timeoutMs,
              fetchFn: options.fetchFn,
            }),
        checkIntegrations(adapters, context, options.release, agentTimeoutMs),
      ],
      { concurrency: "unbounded" },
    );
    const checks = {
      server: checkServer(identity.url, answer),
      sign_in: checkSignIn(url, found, token !== undefined, answer),
      project: checkProject(identity.project, identity.directory, answer),
      relay: checkRelay(config.relay, problem, file),
      integrations,
    };
    const ok = [checks.server, checks.sign_in, checks.project, checks.relay, ...integrations].every(
      (check) => check.status !== "problem",
    );
    const report = { cli: { version: cli }, config: identity.config, ...checks, ok };
    return { report, identity, answer, env, record, context, adapters, agentTimeoutMs };
  });

/**
 * What this machine is connected to and whether it works, for `rotta
 * status`: every check, run at once. Changes nothing.
 */
export const runStatus = (
  options: StatusOptions = {},
): Effect.Effect<StatusReport, never, AdapterServices> =>
  Effect.map(inspect(options), (inspection) => inspection.report);
