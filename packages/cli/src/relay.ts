// `rotta mcp`: the stdio MCP server a harness starts in each session's
// directory. It forwards each request to the rotta server (upstream.ts), so
// the tools, prompts and instructions are the server's, and adds what only
// the session's machine knows: which server and project the directory uses,
// who is calling, the hooks set for it, and the stored sign-in.
//
// - `initialize` answers with the server's instructions, their context block
//   naming the session's project and server, or saying what's missing and
//   how to fix it. They're fetched once, before the relay starts answering.
// - `tools/list` and `prompts/list` are the server's. When it can't be
//   reached, they're the definitions bundled with the CLI, so a session
//   never loses its tools. A client checks each result against the output
//   schema it listed, and a server of another version may have different
//   ones, so the relay then asks the server again every `probeMs` and, once
//   it answers, sends `list_changed` so the client lists the server's. It
//   does the same when a call reaches a server other than the one the lists
//   came from, as after the directory's URL changes.
// - `tools/call` and `prompts/get` go to the server as one stateless
//   (2026-07-28) request each, in the project the call's `project` argument
//   names, else the session directory's, sent as `X-Rotta-Project`.
//
// The directory's server, project and hooks are resolved again for every
// request, so a `rotta config set`, `rotta login` or `git config` made while
// the session runs applies to its next call, with no restart. Every failure
// (no server URL, not signed in, server unreachable, no project, unknown
// project) comes back as the call's result, naming the cause and the fix.
//
// The session and model each request is recorded with come from the
// harness's variables, as `identify` reads them for the harness the relay is
// registered for (`--harness`):
//
// - claude-code: CLAUDE_CODE_SESSION_ID, which Claude Code gives the MCP
//   servers it starts; it gives no model.
// - codex: none in the environment. Codex sends its session and model in
//   each call's `_meta` (`x-codex-turn-metadata`), which is forwarded as is.
// - pi: PI_SESSION_ID, PI_MODEL and optionally PI_PROVIDER (a model without
//   a provider prefix is recorded as `<provider>/<model>`). pi gives an MCP
//   server none of them, so the pi extension sets them in the relay's
//   environment when it registers it.
// - antigravity: none in the MCP server's environment. Antigravity connects as
//   `antigravity-client` (recorded as `antigravity`) and advertises MCP
//   `roots`, which `resolve` in `makeRelay` reads for each session's directory.
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ErrorCode,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListToolsRequestSchema,
  McpError,
  RootsListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { isObject } from "@rotta/core";
import { projectNameError } from "@rotta/core/projectName";
import { contextHeading, listTools, promptList, RottaToolkit } from "@rotta/server";
import { hookValues } from "./config.ts";
import { authorize, credentialsFile, loginFix, originOf } from "./credentials.ts";
import {
  identify,
  readProcessTable,
  type Identity,
  type ProcessEntry,
  type ProjectSource,
} from "./identify.ts";
import { send, type UpstreamOutcome } from "./upstream.ts";
import { version } from "./version.ts";

/** What the relay runs with: its directory, environment and harness, and test seams. */
export interface RelayOptions {
  /** The session's directory. Default: the current directory. */
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  /** The harness the relay is registered for (`--harness`). Default: detected. */
  readonly harness?: string | undefined;
  /** The process table, for detecting the harness. Default: `ps`, read once. */
  readonly processes?: (() => ReadonlyArray<ProcessEntry> | undefined) | undefined;
  /** For every request to the server and the authorization server. */
  readonly fetchFn?: typeof fetch | undefined;
  /** How long the instructions and the lists wait for the server. Default: 5 seconds. */
  readonly listTimeoutMs?: number | undefined;
  /** How long the relay waits for the server's instructions before starting without them. Default: twice `listTimeoutMs`. */
  readonly discoverTimeoutMs?: number | undefined;
  /** How often to ask the server again after listing the bundled definitions. Default: 30 seconds. */
  readonly probeMs?: number | undefined;
}

/** A failure the relay reports as a call's result: what failed, and how to fix it. */
interface Refused {
  readonly code: string;
  readonly message: string;
  readonly fix?: string;
}

type Forwarded =
  | { readonly ok: true; readonly result: Record<string, unknown> }
  | {
      readonly ok: false;
      readonly refused: Refused;
      /** The server answered, with a JSON-RPC error. */
      readonly answered?: boolean;
    };

/** `work`'s outcome, or `late` once `ms` pass, whichever comes first. Work still running carries on. */
const within = async <A>(work: Promise<A>, ms: number, late: () => A): Promise<A> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<A>((done) => {
        timer = setTimeout(() => done(late()), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const retry = "then retry; the session doesn't need restarting.";

/** A refusal as a tool result: one JSON object, as the server's refusals are. */
const toolError = (refused: Refused | Record<string, unknown>): CallToolResult => ({
  isError: true,
  content: [{ type: "text", text: JSON.stringify(refused) }],
});

/** An upstream failure as the refusal the agent reads. */
const describeFailure = (
  outcome: Exclude<UpstreamOutcome, { kind: "result" }>,
  url: string,
): Refused => {
  switch (outcome.kind) {
    case "unreachable":
      return {
        code: "server_unreachable",
        message: `the rotta server at ${url} can't be reached: ${outcome.message}`,
        fix: `check that the server is running and the URL is right (\`rotta identify\` says where the URL comes from), ${retry}`,
      };
    case "unauthorized":
      return {
        code: "not_signed_in",
        message: `the rotta server at ${originOf(url)} refused the request as not signed in (HTTP ${outcome.status})`,
        fix: `${loginFix(url)} in a terminal (it opens a browser to sign in), ${retry}`,
      };
    case "rpc-error":
      return {
        code: "server_error",
        message: `the rotta server at ${url} refused the request: ${outcome.message} (JSON-RPC error ${outcome.code})`,
      };
    case "http-error":
      return outcome.status === 403
        ? {
            code: "forbidden",
            message: `the rotta server at ${originOf(url)} refused this user (HTTP 403): ${outcome.body}`,
            fix: `the signed-in user isn't allowed by the server's access policy: ${loginFix(url)} to sign in as another user, or ask the server's owner for access`,
          }
        : {
            code: "server_error",
            message: `the rotta server at ${url} answered HTTP ${outcome.status}: ${outcome.body}`,
            fix: `check that the URL is the server's MCP URL, such as https://rotta.example.com/mcp (\`rotta identify\` says where it comes from), ${retry}`,
          };
  }
};

const sourceText: Record<ProjectSource, string> = {
  ROTTA_PROJECT: "ROTTA_PROJECT",
  paths: "a `paths` rule in the rotta config file",
  "git config": "git config rotta.project",
  origin: "the `origin` remote",
};

/**
 * The instructions' context block: the session's project and server, or what's
 * missing and how to fix it. `unknown` marks a project the server lacks;
 * `problem` is why the server couldn't be asked.
 */
export const contextBlock = (
  identity: Identity,
  state: { readonly unknown?: boolean; readonly problem?: Refused } = {},
): string => {
  const lines = [contextHeading, ""];
  const { project, url } = identity;
  if (project.value !== undefined) {
    const from = sourceText[project.source];
    lines.push(
      state.unknown === true
        ? `  project: ${project.value} (from ${from}), which the server doesn't have. Calls without \`project\` are refused until the human names another (\`projects\` lists them) or wants this one created with \`create_project\`.`
        : `  project: ${project.value} (from ${from})`,
    );
  } else {
    lines.push(
      `  project: none. ${project.missing}.`,
      `  Pass \`project\` on each call, or set one for this directory: ${project.fix}. Agree on the name with the human first.`,
    );
  }
  if (url.value === undefined) {
    lines.push(`  server: none. ${url.missing}. Fix: ${url.fix}, ${retry}`);
  } else if (state.problem !== undefined) {
    const { message, fix } = state.problem;
    lines.push(`  server: ${url.value}`, `  problem: ${message}`);
    if (fix !== undefined) lines.push(`  fix: ${fix}`);
  } else {
    lines.push(`  server: ${url.value}`);
  }
  return `${lines.join("\n")}\n`;
};

/** What a session starts with when the server couldn't be asked for its instructions. */
const offlineIntro =
  "rotta tracks notes, tasks, and plans. Its server couldn't be asked for its instructions " +
  "when this session started, so these are incomplete, and each call reports why it can't " +
  "run. Once the cause below is fixed, calls work without restarting the session, and " +
  '`prime {"topic":"reference"}` loads the rules.\n';

/**
 * The instructions for a session: the server's, with the relay's context
 * block in place of the server's, or the offline intro and the context block
 * saying why the server couldn't be asked.
 */
export const sessionInstructions = (identity: Identity, discovered: Forwarded): string => {
  const upstream = discovered.ok ? discovered.result["instructions"] : undefined;
  if (typeof upstream !== "string") {
    const problem = discovered.ok
      ? { code: "server_error", message: "the server's instructions were missing" }
      : discovered.refused;
    return `${offlineIntro}\n${contextBlock(identity, { problem })}`;
  }
  const at = upstream.indexOf(`\n${contextHeading}`);
  const header = at === -1 ? upstream : upstream.slice(0, at);
  const unknown = at !== -1 && /^ {2}project: .*\(unknown\)\s*$/m.test(upstream.slice(at));
  return `${header.trimEnd()}\n\n${contextBlock(identity, { unknown })}`;
};

/** The relay's MCP server, with its instructions fetched, before it's connected to a transport. */
export const makeRelay = async (options: RelayOptions = {}): Promise<Server> => {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const fetchFn = options.fetchFn;
  const listTimeoutMs = options.listTimeoutMs ?? 5_000;
  // The parent processes don't change, so the table is read once, and not
  // at all when the harness is given.
  const table =
    options.harness === undefined ? (options.processes ?? readProcessTable)() : undefined;
  // The client's MCP roots, as directories, when it advertises them. Read on
  // `initialized` and on `notifications/roots/list_changed`; requests wait for
  // the latest read.
  let rootDirs: ReadonlyArray<string> = [];
  let rootsRead: Promise<void> = Promise.resolve();
  const identifyAt = (dir: string) =>
    identify({ cwd: dir, env, harness: options.harness, processes: () => table });
  /**
   * Resolves for the session's directory: the newest root that resolves a
   * project (ACP appends the session's directory after the process's startup
   * directory), else the newest root, else the process's own directory.
   */
  const resolve = (): Identity => {
    let newest: Identity | undefined;
    for (const dir of [...rootDirs].reverse()) {
      const candidate = identifyAt(dir);
      if (candidate.project.value !== undefined) return candidate;
      newest ??= candidate;
    }
    return newest ?? identifyAt(cwd);
  };
  const readRoots = () => {
    rootsRead = within(
      (async () => {
        if (!server?.getClientCapabilities()?.roots) return;
        const { roots } = await server.listRoots();
        // fileURLToPath throws for a URI that isn't a local file.
        rootDirs = roots.flatMap((root) => {
          try {
            return [fileURLToPath(root.uri)];
          } catch {
            return [];
          }
        });
      })().catch(() => {}),
      listTimeoutMs,
      () => {},
    );
  };

  let bundledTools: ReadonlyArray<Record<string, unknown>> | undefined;
  const bundled = () => (bundledTools ??= listTools(RottaToolkit));

  let server: Server | undefined;

  // Where the client's tool and prompt lists each came from: a server's
  // URL, or `bundled` for the definitions built into the CLI. A client checks
  // results against the output schemas it listed, so when a request reaches
  // a server a list didn't come from, the client is told to list it again.
  const listedFrom: { tools?: string | undefined; prompts?: string | undefined } = {};
  // Set while the client holds a bundled list: asks the server again.
  let probe: ReturnType<typeof setInterval> | undefined;
  /** A request reached the server at `url`: have the client list again what came from elsewhere. */
  const reached = (url: string | undefined) => {
    if (url === undefined) return;
    if (listedFrom.tools !== undefined && listedFrom.tools !== url) {
      listedFrom.tools = undefined;
      void server?.sendToolListChanged().catch(() => {});
    }
    if (listedFrom.prompts !== undefined && listedFrom.prompts !== url) {
      listedFrom.prompts = undefined;
      void server?.sendPromptListChanged().catch(() => {});
    }
    if (listedFrom.tools !== "bundled" && listedFrom.prompts !== "bundled") {
      clearInterval(probe);
      probe = undefined;
    }
  };
  /** The client was given a list from `from`; for a bundled one, ask the server again until it answers. */
  const listed = (kind: "tools" | "prompts", from: string) => {
    listedFrom[kind] = from;
    if (from !== "bundled" || probe !== undefined) return;
    // A probe can outlast the interval while a sign-in renewal waits for the
    // lock, so a tick is skipped while the last one is still out.
    let probing = false;
    probe = setInterval(() => {
      if (probing) return;
      probing = true;
      const identity = resolve();
      void forward(identity, "tools/list", {}, { timeoutMs: listTimeoutMs })
        .then((answer) => {
          if (answer.ok || answer.answered === true) reached(identity.url.value);
        })
        .catch(() => {})
        .finally(() => {
          probing = false;
        });
    }, options.probeMs ?? 30_000);
    // The probe doesn't keep the relay running once the harness is done with it.
    probe.unref?.();
  };

  /**
   * The server's list of `kind` within `listTimeoutMs`, counting a sign-in
   * renewal, or the bundled one: a harness waits only so long for a list.
   */
  const list = async (
    kind: "tools" | "prompts",
    params: Record<string, unknown>,
    fallback: () => unknown,
  ): Promise<Record<string, unknown>> => {
    await rootsRead;
    const identity = resolve();
    const answer = await within(
      forward(identity, `${kind}/list`, params, { timeoutMs: listTimeoutMs }).catch(
        (): Forwarded => ({ ok: false, refused: { code: "server_error", message: "" } }),
      ),
      listTimeoutMs,
      (): Forwarded => ({ ok: false, refused: { code: "server_unreachable", message: "" } }),
    );
    if (answer.ok && Array.isArray(answer.result[kind]) && identity.url.value !== undefined) {
      listed(kind, identity.url.value);
      return answer.result;
    }
    listed(kind, "bundled");
    return { [kind]: fallback() };
  };

  /**
   * Sends one request to the session's server, in `project` or none, signed
   * in with the stored sign-in, which is refreshed once if the server refuses
   * it. Fails with the refusal to report when there's no URL or sign-in, or
   * the server doesn't answer with a result.
   */
  const forward = async (
    identity: Identity,
    method: string,
    params: Record<string, unknown>,
    request: {
      /** Default: the session directory's. */
      readonly project?: string | undefined;
      readonly meta?: Record<string, unknown> | undefined;
      readonly timeoutMs?: number | undefined;
    } = {},
  ): Promise<Forwarded> => {
    const url = identity.url.value;
    if (url === undefined) {
      const { missing, fix } = identity.url;
      return {
        ok: false,
        refused: {
          code: identity.config.error === undefined ? "no_server_url" : "invalid_config",
          message: missing,
          fix: `${fix}, ${retry}`,
        },
      };
    }
    const harness = "reason" in identity.harness ? undefined : identity.harness;
    const hooks = hookValues(identity.hooks);
    let stale: string | undefined;
    for (let attempt = 0; ; attempt++) {
      const auth = await authorize(url, { env, stale, fetchFn });
      if (auth.kind === "signed-out") {
        return {
          ok: false,
          refused: {
            code: "not_signed_in",
            message: auth.reason,
            fix: `${auth.fix} in a terminal (it opens a browser to sign in), ${retry}`,
          },
        };
      }
      if (auth.kind === "unavailable") {
        return {
          ok: false,
          refused: {
            code: "sign_in_unavailable",
            message: auth.reason,
            fix: `check the network and retry. If it keeps failing, ${loginFix(url)} to sign in again.`,
          },
        };
      }
      const outcome = await send({
        url,
        method,
        params,
        project: request.project ?? identity.project.value,
        clientInfo: server?.getClientVersion(),
        meta: request.meta,
        actor: {
          host: identity.host.value,
          session: harness?.session,
          model: harness?.model,
        },
        hooks,
        authorization: auth.kind === "bearer" ? `Bearer ${auth.token}` : undefined,
        timeoutMs: request.timeoutMs,
        fetchFn,
      });
      // A refused token may have been revoked or expired early: refresh it once.
      if (outcome.kind === "unauthorized" && auth.kind === "bearer" && attempt === 0) {
        stale = auth.token;
        continue;
      }
      return outcome.kind === "result"
        ? { ok: true, result: outcome.result }
        : {
            ok: false,
            refused: describeFailure(outcome, url),
            answered: outcome.kind === "rpc-error",
          };
    }
  };

  /** A request's own `_meta`, without its progress token, which is the relay's to answer. */
  const metaOf = (params: { readonly _meta?: Record<string, unknown> | undefined }) => {
    const { progressToken: _, ...meta } = params._meta ?? {};
    return meta;
  };

  /** The params to forward: the request's, without `_meta`, which `send` writes. */
  const paramsOf = (params: Record<string, unknown> | undefined) => {
    const { _meta: _, ...rest } = params ?? {};
    return rest;
  };

  const started = resolve();
  // Whatever goes wrong, the relay starts and each call reports its own cause.
  // A harness waits only so long for a server to start, and renewing a
  // sign-in can wait for another relay's lock, so the relay starts without
  // the server's instructions after `discoverTimeoutMs`. A renewal still in
  // flight carries on and saves its token.
  const discoverTimeoutMs = options.discoverTimeoutMs ?? 2 * listTimeoutMs;
  const discovered: Forwarded = await within(
    forward(started, "server/discover", {}, { timeoutMs: listTimeoutMs }).catch(
      (error): Forwarded => ({
        ok: false,
        refused: {
          code: "server_unreachable",
          message: `the rotta server couldn't be asked for its instructions: ${(error as Error).message}`,
        },
      }),
    ),
    discoverTimeoutMs,
    (): Forwarded => ({
      ok: false,
      refused: {
        code: "server_unreachable",
        message: `the rotta server didn't send its instructions within ${discoverTimeoutMs / 1000} seconds`,
      },
    }),
  );
  server = new Server(
    { name: "rotta", version },
    {
      capabilities: { tools: { listChanged: true }, prompts: { listChanged: true } },
      instructions: sessionInstructions(started, discovered),
    },
  );

  server.onclose = () => {
    clearInterval(probe);
    probe = undefined;
  };

  server.oninitialized = readRoots;
  server.setNotificationHandler(RootsListChangedNotificationSchema, readRoots);

  server.setRequestHandler(
    ListToolsRequestSchema,
    async (request) => (await list("tools", paramsOf(request.params), bundled)) as never,
  );

  server.setRequestHandler(
    ListPromptsRequestSchema,
    async (request) => (await list("prompts", paramsOf(request.params), () => promptList)) as never,
  );

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    await rootsRead;
    const identity = resolve();
    const args = request.params.arguments ?? {};
    const named = args["project"];
    // A `project` argument is the call's project, sent as the header the
    // server routes by; one that can't be a header is refused here.
    if (typeof named === "string") {
      const problem = projectNameError(named);
      if (problem !== undefined)
        return toolError({ code: "validation", message: problem, path: "project" });
    }
    const forwarded = await forward(identity, "tools/call", paramsOf(request.params), {
      project: typeof named === "string" ? named : undefined,
      meta: metaOf(request.params),
    });
    // An answer, even an error such as an unknown tool, shows which server the calls reach.
    if (forwarded.ok || forwarded.answered === true) reached(identity.url.value);
    if (!forwarded.ok) return toolError(forwarded.refused);
    return withDirectoryFix(forwarded.result as CallToolResult, identity);
  });

  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    await rootsRead;
    const identity = resolve();
    const forwarded = await forward(identity, "prompts/get", paramsOf(request.params), {
      meta: metaOf(request.params),
    });
    if (forwarded.ok || forwarded.answered === true) reached(identity.url.value);
    if (forwarded.ok) return forwarded.result as never;
    const { message, fix } = forwarded.refused;
    throw new McpError(ErrorCode.InternalError, fix ? `${message}. Fix: ${fix}` : message);
  });

  return server;
};

/**
 * A server result, with what's missing for the session's directory added to
 * a `no_project` refusal, which the server can't know.
 */
const withDirectoryFix = (result: CallToolResult, identity: Identity): CallToolResult => {
  if (result.isError !== true || identity.project.value !== undefined) return result;
  const first = result.content?.[0];
  if (first?.type !== "text") return result;
  let refusal: unknown;
  try {
    refusal = JSON.parse(first.text);
  } catch {
    return result;
  }
  if (!isObject(refusal)) return result;
  const { code, fix: serverFix } = refusal;
  if (code !== "no_project") return result;
  const { missing, fix } = identity.project;
  const directory = `The session's directory has none (${missing}); to set one for it, ${fix}.`;
  return toolError({
    ...refusal,
    fix: typeof serverFix === "string" ? `${serverFix} ${directory}` : directory,
  });
};

/** Runs the relay on stdin and stdout until the harness closes it. */
export const runRelay = async (options: RelayOptions = {}): Promise<void> => {
  const server = await makeRelay(options);
  const closed = new Promise<void>((resolve) => {
    const stop = server.onclose;
    server.onclose = () => {
      stop?.();
      resolve();
    };
  });
  await server.connect(new StdioServerTransport());
  // A harness that closes stdin is done with the relay.
  process.stdin.once("end", () => void server.close());
  process.stderr.write(
    `rotta mcp ${version}: relaying for ${options.cwd ?? process.cwd()}; sign-ins in ${credentialsFile(options.env ?? process.env)}\n`,
  );
  await closed;
};
