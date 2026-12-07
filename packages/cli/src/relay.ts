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
// - antigravity: none in the MCP server's environment. Antigravity connects as
//   `antigravity-client` (recorded as `antigravity`) and sends its conversation
//   id in each tool call's `_meta` (`antigravity.google/conversation_id`),
//   which is forwarded as is.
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
import { agentOfClient, isObject } from "@rotta/core";
import { projectNameError } from "@rotta/core/projectName";
import { contextHeading, listTools, promptList, RottaToolkit } from "@rotta/server";
import { Cause, Deferred, Effect, Exit, Fiber, FileSystem, type Scope } from "effect";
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
      /** Workspace roots changed before the request was sent. */
      readonly superseded?: boolean;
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
  state: {
    readonly unknown?: boolean;
    readonly problem?: Refused;
    /**
     * Set for a harness whose sessions can switch workspace roots after
     * `initialize` (Antigravity ACP): don't present the startup directory's
     * project as fixed for the whole session.
     */
    readonly dynamicWorkspace?: boolean;
  } = {},
): string => {
  const lines = [contextHeading, ""];
  const { project, url } = identity;
  if (state.dynamicWorkspace === true) {
    if (project.value !== undefined && state.unknown !== true) {
      const from = sourceText[project.source];
      lines.push(
        `  project: ${project.value} (from ${from} at startup; calls without \`project\` follow the active workspace root)`,
      );
    } else {
      lines.push(
        "  project: follows the active workspace root (resolved after initialization). Omit `project` to use the active workspace's project, or pass `project` explicitly.",
      );
    }
  } else if (project.value !== undefined) {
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
  if (state.dynamicWorkspace === true) {
    if (url.value === undefined) {
      lines.push(
        `  server: none at startup (calls follow the active workspace root's server when configured). If the active workspace also has no server: ${url.fix}, ${retry}`,
      );
    } else if (state.problem !== undefined) {
      const { message, fix } = state.problem;
      lines.push(
        `  server: ${url.value} (at startup; calls follow the active workspace root)`,
        `  startup problem: ${message}`,
      );
      if (fix !== undefined) {
        lines.push(`  fix (if the active workspace uses this server): ${fix}`);
      }
    } else {
      lines.push(`  server: ${url.value} (at startup; calls follow the active workspace root)`);
    }
  } else if (url.value === undefined) {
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

const dynamicOfflineIntro =
  "rotta tracks notes, tasks, and plans. The startup directory's server couldn't be asked " +
  "for its instructions when this session started, so these are incomplete. Calls resolve " +
  "the server and project from the active workspace root; if that workspace reaches a server, " +
  'calls work without restarting and `prime {"topic":"reference"}` loads the rules.\n';

/**
 * The instructions for a session: the server's, with the relay's context
 * block in place of the server's, or the offline intro and the context block
 * saying why the server couldn't be asked.
 */
export const sessionInstructions = (
  identity: Identity,
  discovered: Forwarded,
  options: { readonly dynamicWorkspace?: boolean } = {},
): string => {
  const upstream = discovered.ok ? discovered.result["instructions"] : undefined;
  if (typeof upstream !== "string") {
    const problem = discovered.ok
      ? { code: "server_error", message: "the server's instructions were missing" }
      : discovered.refused;
    const intro = options.dynamicWorkspace === true ? dynamicOfflineIntro : offlineIntro;
    return `${intro}\n${contextBlock(identity, { problem, ...options })}`;
  }
  const at = upstream.indexOf(`\n${contextHeading}`);
  const header = at === -1 ? upstream : upstream.slice(0, at);
  const unknown = at !== -1 && /^ {2}project: .*\(unknown\)\s*$/m.test(upstream.slice(at));
  return `${header.trimEnd()}\n\n${contextBlock(identity, { unknown, ...options })}`;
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
    const services = yield* Effect.context<RelayServices>();
    const runExit = Effect.runPromiseExitWith(services);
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
    const identifyAt = (dir: string) =>
      identify({
        cwd: dir,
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

    // Antigravity ACP exposes open workspace directories via MCP `roots` (sorted
    // lexicographically) and fires `notifications/roots/list_changed` when
    // workspaces change. Track the previous root set so a newly added root
    // identifies the active workspace unambiguously regardless of sort order;
    // refuse ambiguous multi-root states rather than guessing.
    type RootsState =
      | { readonly kind: "unused" }
      | { readonly kind: "ready"; readonly dir: string }
      | { readonly kind: "stale"; readonly reason: string };
    let rootsState: RootsState = { kind: "unused" };
    let knownRoots: ReadonlySet<string> | undefined;
    let activeRootUri: string | undefined;
    let rootsGeneration = 0;
    let rootsReady: Deferred.Deferred<void> | undefined;
    let rootsChanged = Deferred.makeUnsafe<void>();
    let rootsFiber: Fiber.Fiber<void> | undefined;

    const isAntigravity = () =>
      options.harness === "antigravity" ||
      agentOfClient(server?.getClientVersion()?.name) === "antigravity";

    const isExistingDirectory = (dir: string) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const info = yield* fs.stat(dir).pipe(Effect.orElseSucceed(() => undefined));
        return info !== undefined && info.type === "Directory";
      });

    /**
     * Resolves the active session's identity, waiting for the latest in-flight
     * roots read, revalidating a cached active root on disk, and bounding all
     * waits within `timeoutMs` when given. Retries automatically if roots change
     * mid-lookup, and refuses when the workspace roots are unavailable.
     */
    const resolveSession = (
      timeoutMs?: number,
    ): Effect.Effect<
      | {
          readonly ok: true;
          readonly identity: Identity;
          readonly generation: number;
          readonly changed: Deferred.Deferred<void>;
        }
      | { readonly ok: false; readonly refused: Refused },
      never,
      RelayServices
    > =>
      Effect.gen(function* () {
        const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
        while (true) {
          while (rootsReady !== undefined) {
            const waiting = rootsReady;
            if (deadline === undefined) {
              yield* Deferred.await(waiting);
            } else {
              const remaining = deadline - Date.now();
              if (remaining <= 0) break;
              yield* Deferred.await(waiting).pipe(
                Effect.timeoutOrElse({ duration: remaining, orElse: () => Effect.void }),
              );
            }
          }
          if (rootsReady !== undefined) {
            return {
              ok: false,
              refused: {
                code: "workspace_unavailable",
                message: "couldn't read the active workspace from the client's MCP roots in time",
                fix: "retry the call once the workspace is ready.",
              },
            } as const;
          }
          if (rootsState.kind === "stale") {
            const reason = rootsState.reason;
            readRoots();
            return {
              ok: false,
              refused: {
                code: "workspace_unavailable",
                message: `couldn't read the active workspace from the client's MCP roots: ${reason}`,
                fix: "retry the call once the workspace is ready.",
              },
            } as const;
          }
          const generation = rootsGeneration;
          const changed = rootsChanged;
          const activeDir = rootsState.kind === "ready" ? rootsState.dir : undefined;
          if (activeDir !== undefined) {
            let valid: boolean | undefined;
            if (deadline === undefined) {
              valid = yield* isExistingDirectory(activeDir);
            } else {
              const remaining = deadline - Date.now();
              if (remaining <= 0) {
                return {
                  ok: false,
                  refused: {
                    code: "workspace_unavailable",
                    message: "identifying the active workspace didn't finish in time",
                    fix: "retry the call once the workspace is ready.",
                  },
                } as const;
              }
              valid = yield* isExistingDirectory(activeDir).pipe(
                Effect.timeoutOrElse({
                  duration: remaining,
                  orElse: () => Effect.succeed(undefined),
                }),
              );
            }
            if (rootsGeneration !== generation) continue;
            if (valid === undefined) {
              return {
                ok: false,
                refused: {
                  code: "workspace_unavailable",
                  message: "identifying the active workspace didn't finish in time",
                  fix: "retry the call once the workspace is ready.",
                },
              } as const;
            }
            if (!valid) {
              const reason = `active root ${activeDir} is no longer an existing directory`;
              rootsState = { kind: "stale", reason };
              yield* syncLists("bundled");
              readRoots();
              return {
                ok: false,
                refused: {
                  code: "workspace_unavailable",
                  message: `couldn't read the active workspace from the client's MCP roots: ${reason}`,
                  fix: "retry the call once the workspace is ready.",
                },
              } as const;
            }
          }
          const dir = activeDir ?? cwd;
          let identity: Identity | undefined;
          if (deadline === undefined) {
            identity = yield* identifyAt(dir);
          } else {
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
              return {
                ok: false,
                refused: {
                  code: "workspace_unavailable",
                  message: "identifying the active workspace didn't finish in time",
                  fix: "retry the call once the workspace is ready.",
                },
              } as const;
            }
            identity = yield* within(identifyAt(dir), remaining, () => undefined);
            if (identity === undefined) {
              return {
                ok: false,
                refused: {
                  code: "workspace_unavailable",
                  message: "identifying the active workspace didn't finish in time",
                  fix: "retry the call once the workspace is ready.",
                },
              } as const;
            }
          }
          if (rootsGeneration !== generation) continue;
          return { ok: true, identity, generation, changed } as const;
        }
      });

    const readRoots = () => {
      const active = server;
      if (!isAntigravity() || active === undefined || !active.getClientCapabilities()?.roots) {
        return;
      }
      const gen = ++rootsGeneration;
      const previous = rootsReady;
      const previousChanged = rootsChanged;
      const previousFiber = rootsFiber;
      const done = Deferred.makeUnsafe<void>();
      rootsReady = done;
      rootsChanged = Deferred.makeUnsafe<void>();
      // Wake waiters awaiting the superseded refresh or racing an upstream list against a switch.
      if (previous !== undefined) Deferred.doneUnsafe(previous, Effect.void);
      Deferred.doneUnsafe(previousChanged, Effect.void);
      if (previousFiber !== undefined) Effect.runFork(Fiber.interrupt(previousFiber));

      type RootCommit = {
        readonly roots?: ReadonlySet<string> | undefined;
        readonly activeUri?: string | undefined;
      };
      const finish = (next: RootsState, commit?: RootCommit) => {
        if (gen !== rootsGeneration) return false;
        if (commit?.roots !== undefined) knownRoots = commit.roots;
        if (commit !== undefined && "activeUri" in commit) activeRootUri = commit.activeUri;
        rootsState = next;
        rootsReady = undefined;
        Deferred.doneUnsafe(done, Effect.void);
        return true;
      };
      const markStale = (reason: string, commit?: RootCommit) =>
        Effect.gen(function* () {
          if (finish({ kind: "stale", reason }, commit)) yield* syncLists("bundled");
        });

      const work = Effect.gen(function* () {
        const { roots } = yield* Effect.tryPromise({
          try: (signal) => active.listRoots(undefined, { signal }),
          catch: (error) => error,
        });
        if (gen !== rootsGeneration) return;
        // Antigravity returns the open workspace roots sorted lexicographically.
        // Commit the new root set and active-root selection atomically in
        // `finish` so a superseding duplicate notification cannot lose a switch,
        // and refuse ambiguous multi-root sets rather than guessing by sort order.
        const uris = roots.map((root) => root.uri);
        const uriSet = new Set(uris);
        const previousRoots = knownRoots;
        if (uris.length === 0) {
          yield* markStale("the client advertised no active workspace roots", {
            roots: uriSet,
            activeUri: undefined,
          });
          return;
        }
        let targetUri: string;
        if (uris.length === 1) {
          targetUri = uris[0]!;
        } else if (previousRoots === undefined) {
          yield* markStale(
            "multiple workspace roots are open at startup; pass `project` explicitly or open a single workspace",
            { roots: uriSet, activeUri: undefined },
          );
          return;
        } else {
          const added = uris.filter((uri) => !previousRoots.has(uri));
          if (added.length === 1) {
            targetUri = added[0]!;
          } else if (added.length > 1) {
            yield* markStale(
              "multiple workspace roots were added at once; pass `project` explicitly",
              { roots: uriSet, activeUri: undefined },
            );
            return;
          } else if (activeRootUri !== undefined && uriSet.has(activeRootUri)) {
            targetUri = activeRootUri;
          } else {
            yield* markStale("the active workspace root was closed and multiple roots remain", {
              roots: uriSet,
              activeUri: undefined,
            });
            return;
          }
        }
        let activeDir: string;
        try {
          activeDir = fileURLToPath(targetUri);
        } catch (error) {
          // Preserve `activeUri` as a retry candidate if the set stays the same.
          yield* markStale(
            `active root ${targetUri} isn't a local file path: ${error instanceof Error ? error.message : String(error)}`,
            { roots: uriSet, activeUri: targetUri },
          );
          return;
        }
        const valid = yield* isExistingDirectory(activeDir);
        if (gen !== rootsGeneration) return;
        if (!valid) {
          // Keep `activeUri` remembered so a retry succeeds once the directory appears.
          yield* markStale(`active root ${activeDir} is not an existing directory`, {
            roots: uriSet,
            activeUri: targetUri,
          });
          return;
        }
        if (!finish({ kind: "ready", dir: activeDir }, { roots: uriSet, activeUri: targetUri })) {
          return;
        }
        // If switching workspaces routes to a different server or none, invalidate cached lists.
        const nextIdentity = yield* identifyAt(activeDir);
        if (gen !== rootsGeneration) return;
        yield* syncLists(nextIdentity.url.value ?? "bundled");
      }).pipe(
        Effect.catch((error) => markStale(error instanceof Error ? error.message : String(error))),
      );

      // Single cancellable lifetime: interrupting `rootsFiber` aborts `listRoots`
      // and stops the timeout together.
      const bounded = work.pipe(
        Effect.timeoutOrElse({
          duration: listTimeoutMs,
          orElse: () =>
            markStale(`roots/list didn't answer within ${listTimeoutMs / 1000} seconds`),
        }),
      );
      rootsFiber = Effect.runFork(Effect.provide(bounded, services));
    };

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

    /** Invalidates any cached list whose source isn't `target` (a server URL or `"bundled"`). */
    const syncLists = (target: string) =>
      Effect.gen(function* () {
        if (listedFrom.tools !== undefined && listedFrom.tools !== target) {
          listedFrom.tools = undefined;
          yield* notify((server) => server.sendToolListChanged());
        }
        if (listedFrom.prompts !== undefined && listedFrom.prompts !== target) {
          listedFrom.prompts = undefined;
          yield* notify((server) => server.sendPromptListChanged());
        }
      });

    /** A request reached the server at `url`: have the client list again what came from elsewhere. */
    const reached = (url: string | undefined) => (url === undefined ? Effect.void : syncLists(url));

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
        const resolved = yield* resolveSession(listTimeoutMs);
        if (!resolved.ok) continue;
        const { identity, generation } = resolved;
        const answer = yield* forward(
          identity,
          "tools/list",
          {},
          {
            timeoutMs: listTimeoutMs,
            expectedGeneration: generation,
          },
        );
        if ((answer.ok || answer.answered === true) && rootsGeneration === generation) {
          yield* reached(identity.url.value);
        }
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
        readonly expectedGeneration?: number | undefined;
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
          if (
            request.expectedGeneration !== undefined &&
            rootsGeneration !== request.expectedGeneration
          ) {
            return {
              ok: false,
              superseded: true,
              refused: {
                code: "workspace_changed",
                message: "the active workspace changed while preparing the request",
                fix: "retry the call.",
              },
            } as const;
          }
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
        const deadline = Date.now() + listTimeoutMs;
        while (true) {
          const waitBudget = deadline - Date.now();
          if (waitBudget <= 0) break;
          const resolved = yield* resolveSession(waitBudget);
          const remaining = deadline - Date.now();
          if (!resolved.ok || remaining <= 0) break;
          const { identity, generation, changed } = resolved;
          const fetchList = within(
            forward(identity, `${kind}/list`, params, {
              timeoutMs: remaining,
              expectedGeneration: generation,
            }).pipe(
              Effect.catchDefect((): Effect.Effect<Forwarded> =>
                Effect.succeed({ ok: false, refused: { code: "server_error", message: "" } }),
              ),
            ),
            remaining,
            (): Forwarded => ({ ok: false, refused: { code: "server_unreachable", message: "" } }),
          );
          // Wake immediately if workspace roots change while awaiting an unresponsive server.
          const answer = yield* Effect.raceFirst(
            fetchList,
            Effect.as(Deferred.await(changed), {
              ok: false,
              superseded: true,
              refused: { code: "workspace_changed", message: "" },
            } satisfies Forwarded),
          );
          if ((!answer.ok && answer.superseded === true) || rootsGeneration !== generation) {
            continue;
          }
          if (answer.ok && Array.isArray(answer.result[kind]) && identity.url.value !== undefined) {
            yield* listed(kind, identity.url.value);
            return answer.result;
          }
          break;
        }
        yield* listed(kind, "bundled");
        return { [kind]: fallback() };
      });

    /**
     * Resolves the active workspace, forwards `method` with its generation,
     * retries if roots change before dispatch, and updates cached list tracking
     * only for answers from the current generation.
     */
    const dispatch = (
      method: string,
      params: Record<string, unknown>,
      request: {
        readonly project?: string | undefined;
        readonly meta?: Record<string, unknown> | undefined;
      } = {},
    ): Effect.Effect<
      | { readonly ok: true; readonly identity: Identity; readonly result: Record<string, unknown> }
      | { readonly ok: false; readonly refused: Refused },
      never,
      RelayServices
    > =>
      Effect.gen(function* () {
        while (true) {
          const resolved = yield* resolveSession();
          if (!resolved.ok) return resolved;
          const { identity, generation } = resolved;
          const forwarded = yield* forward(identity, method, params, {
            ...request,
            expectedGeneration: generation,
          });
          if (!forwarded.ok && forwarded.superseded === true) continue;
          // An answer, even an error such as an unknown tool, shows which server the calls reach.
          if ((forwarded.ok || forwarded.answered === true) && rootsGeneration === generation) {
            yield* reached(identity.url.value);
          }
          if (!forwarded.ok) return { ok: false, refused: forwarded.refused } as const;
          return { ok: true, identity, result: forwarded.result } as const;
        }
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

    const started = yield* identifyAt(cwd);
    const startedHarness = "reason" in started.harness ? undefined : started.harness.name;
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
        instructions: sessionInstructions(started, discovered, {
          dynamicWorkspace: options.harness === "antigravity" || startedHarness === "antigravity",
        }),
      },
    );
    server = relay;

    relay.onclose = () => {
      const running = probe;
      probe = undefined;
      if (running !== undefined) Effect.runFork(Fiber.interrupt(running));
      const reading = rootsFiber;
      rootsFiber = undefined;
      if (reading !== undefined) Effect.runFork(Fiber.interrupt(reading));
      const pending = rootsReady;
      rootsReady = undefined;
      if (pending !== undefined) Deferred.doneUnsafe(pending, Effect.void);
      Deferred.doneUnsafe(rootsChanged, Effect.void);
    };

    relay.oninitialized = readRoots;
    relay.setNotificationHandler(RootsListChangedNotificationSchema, readRoots);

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
          const args = request.params.arguments ?? {};
          const named = args["project"];
          // A `project` argument is the call's project, sent as the header the
          // server routes by; one that can't be a header is refused here.
          if (typeof named === "string") {
            const problem = projectNameError(named);
            if (problem !== undefined)
              return toolError({ code: "validation", message: problem, path: "project" });
          }
          const outcome = yield* dispatch("tools/call", paramsOf(request.params), {
            project: typeof named === "string" ? named : undefined,
            meta: metaOf(request.params),
          });
          if (!outcome.ok) return toolError(outcome.refused);
          return withDirectoryFix(outcome.result as CallToolResult, outcome.identity);
        }),
        extra.signal,
      ),
    );

    relay.setRequestHandler(GetPromptRequestSchema, (request, extra) =>
      handle(
        Effect.gen(function* () {
          const outcome = yield* dispatch("prompts/get", paramsOf(request.params), {
            meta: metaOf(request.params),
          });
          if (outcome.ok) return outcome.result as never;
          const { message, fix } = outcome.refused;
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
