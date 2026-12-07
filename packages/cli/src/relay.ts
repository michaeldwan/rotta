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
// It's the MCP SDK's low-level `Server`, with Effects as its request
// handlers. Effect's `McpServer` serves only the tools and prompts registered
// with it and refuses calls to others, so it can't pass the server's lists and
// calls through. The SDK starts each request's handler as it arrives, so a
// request waiting on git doesn't hold up the others.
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
} from "@modelcontextprotocol/sdk/types.js";
import { isObject } from "@rotta/core";
import { projectNameError } from "@rotta/core/projectName";
import { contextHeading, listTools, promptList, RottaToolkit } from "@rotta/server";
import { Cause, Deferred, Effect, Exit, Fiber, type Scope } from "effect";
import { hookValues } from "./config.ts";
import { authorize, credentialsFile, loginFix, originOf } from "./credentials.ts";
import {
  identify,
  readProcessTable,
  type Identity,
  type IdentifyServices,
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

/** What the relay's handlers run with: what `identify` and the sign-in read with. */
export type RelayServices = IdentifyServices;

/**
 * The relay's MCP server, with its instructions fetched, before it's
 * connected to a transport. Work it starts in the background, such as asking
 * the server again after listing the bundled definitions, ends when the
 * scope closes.
 */
export const makeRelay = (
  options: RelayOptions = {},
): Effect.Effect<Server, never, RelayServices | Scope.Scope> =>
  Effect.gen(function* () {
    const env = options.env ?? process.env;
    const cwd = options.cwd ?? process.cwd();
    const fetchFn = options.fetchFn;
    const listTimeoutMs = options.listTimeoutMs ?? 5_000;
    const scope = yield* Effect.scope;
    const runExit = Effect.runPromiseExitWith(yield* Effect.context<RelayServices>());
    // The parent processes don't change, so the table is read once, and not
    // at all when the harness is given.
    const table =
      options.harness === undefined
        ? options.processes !== undefined
          ? options.processes()
          : yield* readProcessTable
        : undefined;
    // Resolved again for each request. Its git calls are child processes, so
    // other requests are answered while they run.
    const resolve = identify({
      cwd,
      env,
      harness: options.harness,
      processes: Effect.succeed(table),
    });

    let bundledTools: ReadonlyArray<Record<string, unknown>> | undefined;
    const bundled = () => (bundledTools ??= listTools(RottaToolkit));

    let server: Server | undefined;

    /** `work`'s outcome, or `late` once `ms` pass, whichever comes first. Work still running carries on. */
    const within = <A>(
      work: Effect.Effect<A, never, RelayServices>,
      ms: number,
      late: () => A,
    ): Effect.Effect<A, never, RelayServices> =>
      Effect.flatMap(Effect.forkIn(work, scope), (fiber) =>
        Fiber.join(fiber).pipe(
          Effect.timeoutOrElse({ duration: ms, orElse: () => Effect.sync(late) }),
        ),
      );

    // Where the client's tool and prompt lists each came from: a server's
    // URL, or `bundled` for the definitions built into the CLI. A client checks
    // results against the output schemas it listed, so when a request reaches
    // a server a list didn't come from, the client is told to list it again.
    const listedFrom: { tools?: string | undefined; prompts?: string | undefined } = {};
    const holdsBundled = () => listedFrom.tools === "bundled" || listedFrom.prompts === "bundled";
    // Asks the server again while the client holds a bundled list.
    let probe: Fiber.Fiber<void> | undefined;

    /** Tells the client a list changed. A client that's gone needn't hear it. */
    const notify = (send: (server: Server) => Promise<void>) =>
      Effect.suspend(() => {
        const to = server;
        return to === undefined ? Effect.void : Effect.ignore(Effect.tryPromise(() => send(to)));
      });

    /** A request reached the server at `url`: have the client list again what came from elsewhere. */
    const reached = (url: string | undefined) =>
      Effect.gen(function* () {
        if (url === undefined) return;
        if (listedFrom.tools !== undefined && listedFrom.tools !== url) {
          listedFrom.tools = undefined;
          yield* notify((server) => server.sendToolListChanged());
        }
        if (listedFrom.prompts !== undefined && listedFrom.prompts !== url) {
          listedFrom.prompts = undefined;
          yield* notify((server) => server.sendPromptListChanged());
        }
      });

    /**
     * Asks the server for its tools every `probeMs` until a list the client
     * holds is no longer the bundled one. One ask runs at a time: a sign-in
     * renewal can outlast the interval while it waits for the lock.
     */
    const probing = Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep(options.probeMs ?? 30_000);
        // Checked and cleared in one step, so `listed` starts a new probe
        // once this one has decided to end.
        if (!holdsBundled()) {
          probe = undefined;
          return;
        }
        const identity = yield* resolve;
        const answer = yield* forward(identity, "tools/list", {}, { timeoutMs: listTimeoutMs });
        if (answer.ok || answer.answered === true) yield* reached(identity.url.value);
      }
    });

    /** The client was given a list from `from`; for a bundled one, ask the server again until it answers. */
    const listed = (kind: "tools" | "prompts", from: string) =>
      Effect.gen(function* () {
        listedFrom[kind] = from;
        if (from !== "bundled" || probe !== undefined) return;
        probe = yield* Effect.forkIn(probing, scope);
      });

    /**
     * Sends one request to the session's server, in `project` or none, signed
     * in with the stored sign-in, which is refreshed once if the server refuses
     * it. Fails with the refusal to report when there's no URL or sign-in, or
     * the server doesn't answer with a result.
     */
    const forward = (
      identity: Identity,
      method: string,
      params: Record<string, unknown>,
      request: {
        /** Default: the session directory's. */
        readonly project?: string | undefined;
        readonly meta?: Record<string, unknown> | undefined;
        readonly timeoutMs?: number | undefined;
      } = {},
    ): Effect.Effect<Forwarded, never, RelayServices> =>
      Effect.gen(function* () {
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
          } as const;
        }
        const harness = "reason" in identity.harness ? undefined : identity.harness;
        const hooks = hookValues(identity.hooks);
        let stale: string | undefined;
        for (let attempt = 0; ; attempt++) {
          const auth = yield* authorize(url, { env, stale, fetchFn });
          if (auth.kind === "signed-out") {
            return {
              ok: false,
              refused: {
                code: "not_signed_in",
                message: auth.reason,
                fix: `${auth.fix} in a terminal (it opens a browser to sign in), ${retry}`,
              },
            } as const;
          }
          if (auth.kind === "unavailable") {
            return {
              ok: false,
              refused: {
                code: "sign_in_unavailable",
                message: auth.reason,
                fix: `check the network and retry. If it keeps failing, ${loginFix(url)} to sign in again.`,
              },
            } as const;
          }
          const outcome = yield* send({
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
            ? ({ ok: true, result: outcome.result } as const)
            : ({
                ok: false,
                refused: describeFailure(outcome, url),
                answered: outcome.kind === "rpc-error",
              } as const);
        }
      });

    /**
     * The server's list of `kind` within `listTimeoutMs`, counting a sign-in
     * renewal, or the bundled one: a harness waits only so long for a list.
     */
    const list = (
      kind: "tools" | "prompts",
      params: Record<string, unknown>,
      fallback: () => unknown,
    ): Effect.Effect<Record<string, unknown>, never, RelayServices> =>
      Effect.gen(function* () {
        const identity = yield* resolve;
        const answer = yield* within(
          forward(identity, `${kind}/list`, params, { timeoutMs: listTimeoutMs }).pipe(
            Effect.catchDefect((): Effect.Effect<Forwarded> =>
              Effect.succeed({ ok: false, refused: { code: "server_error", message: "" } }),
            ),
          ),
          listTimeoutMs,
          (): Forwarded => ({ ok: false, refused: { code: "server_unreachable", message: "" } }),
        );
        if (answer.ok && Array.isArray(answer.result[kind]) && identity.url.value !== undefined) {
          yield* listed(kind, identity.url.value);
          return answer.result;
        }
        yield* listed(kind, "bundled");
        return { [kind]: fallback() };
      });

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

    /**
     * Runs a request's handler with the relay's services. The SDK starts each
     * request's handler as it arrives, without waiting for earlier ones, and
     * aborts `signal` when the client cancels the request.
     */
    const handle = <A>(
      effect: Effect.Effect<A, McpError, RelayServices>,
      signal: AbortSignal,
    ): Promise<A> =>
      runExit(effect, { signal }).then((exit) => {
        if (Exit.isSuccess(exit)) return exit.value;
        throw Cause.squash(exit.cause);
      });

    const started = yield* resolve;
    // Whatever goes wrong, the relay starts and each call reports its own cause.
    // A harness waits only so long for a server to start, and renewing a
    // sign-in can wait for another relay's lock, so the relay starts without
    // the server's instructions after `discoverTimeoutMs`. A renewal still in
    // flight carries on and saves its token.
    const discoverTimeoutMs = options.discoverTimeoutMs ?? 2 * listTimeoutMs;
    const discovered = yield* within(
      forward(started, "server/discover", {}, { timeoutMs: listTimeoutMs }).pipe(
        Effect.catchDefect((error): Effect.Effect<Forwarded> =>
          Effect.succeed({
            ok: false,
            refused: {
              code: "server_unreachable",
              message: `the rotta server couldn't be asked for its instructions: ${(error as Error).message}`,
            },
          }),
        ),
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
    const relay = new Server(
      { name: "rotta", version: yield* version },
      {
        capabilities: { tools: { listChanged: true }, prompts: { listChanged: true } },
        instructions: sessionInstructions(started, discovered),
      },
    );
    server = relay;

    relay.onclose = () => {
      const running = probe;
      probe = undefined;
      if (running !== undefined) Effect.runFork(Fiber.interrupt(running));
    };

    relay.setRequestHandler(ListToolsRequestSchema, (request, extra) =>
      handle(list("tools", paramsOf(request.params), bundled), extra.signal),
    );

    relay.setRequestHandler(ListPromptsRequestSchema, (request, extra) =>
      handle(
        list("prompts", paramsOf(request.params), () => promptList),
        extra.signal,
      ),
    );

    relay.setRequestHandler(CallToolRequestSchema, (request, extra) =>
      handle(
        Effect.gen(function* () {
          const identity = yield* resolve;
          const args = request.params.arguments ?? {};
          const named = args["project"];
          // A `project` argument is the call's project, sent as the header the
          // server routes by; one that can't be a header is refused here.
          if (typeof named === "string") {
            const problem = projectNameError(named);
            if (problem !== undefined)
              return toolError({ code: "validation", message: problem, path: "project" });
          }
          const forwarded = yield* forward(identity, "tools/call", paramsOf(request.params), {
            project: typeof named === "string" ? named : undefined,
            meta: metaOf(request.params),
          });
          // An answer, even an error such as an unknown tool, shows which server the calls reach.
          if (forwarded.ok || forwarded.answered === true) yield* reached(identity.url.value);
          if (!forwarded.ok) return toolError(forwarded.refused);
          return withDirectoryFix(forwarded.result as CallToolResult, identity);
        }),
        extra.signal,
      ),
    );

    relay.setRequestHandler(GetPromptRequestSchema, (request, extra) =>
      handle(
        Effect.gen(function* () {
          const identity = yield* resolve;
          const forwarded = yield* forward(identity, "prompts/get", paramsOf(request.params), {
            meta: metaOf(request.params),
          });
          if (forwarded.ok || forwarded.answered === true) yield* reached(identity.url.value);
          if (forwarded.ok) return forwarded.result as never;
          const { message, fix } = forwarded.refused;
          return yield* Effect.fail(
            new McpError(ErrorCode.InternalError, fix ? `${message}. Fix: ${fix}` : message),
          );
        }),
        extra.signal,
      ),
    );

    return relay;
  });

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

/** Runs the relay on stdin and stdout until the harness closes it, or until interrupted. */
export const runRelay = (options: RelayOptions = {}): Effect.Effect<void, never, RelayServices> =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* makeRelay(options);
      const closed = yield* Deferred.make<void>();
      const stop = server.onclose;
      server.onclose = () => {
        stop?.();
        Deferred.doneUnsafe(closed, Effect.void);
      };
      yield* Effect.acquireRelease(
        Effect.promise(() => server.connect(new StdioServerTransport())),
        () => Effect.promise(() => server.close()),
      );
      // A harness that closes stdin is done with the relay.
      yield* Effect.sync(() => process.stdin.once("end", () => void server.close()));
      const [running, signIns] = yield* Effect.all([
        version,
        credentialsFile(options.env ?? process.env),
      ]);
      yield* Effect.sync(() =>
        process.stderr.write(
          `rotta mcp ${running}: relaying for ${options.cwd ?? process.cwd()}; sign-ins in ${signIns}\n`,
        ),
      );
      yield* Deferred.await(closed);
    }),
  );
