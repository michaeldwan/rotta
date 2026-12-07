// One request from the relay (`rotta mcp`) to a rotta server, in MCP's
// stateless 2026-07-28 revision: a JSON-RPC POST that carries its protocol
// version, client and capabilities in `_meta`, with no session to open or
// keep. Each request names its project, if any, in `X-Rotta-Project`, so the
// server routes it as it routes any request, and one relay can work in
// several projects.
//
// The MCP SDK this package uses (1.x) speaks only the 2025 revisions as a
// client. A stateless request is one POST, so it's written out here.
import { isObject } from "@rotta/core";
import { actorHeaders, hooksHeader, projectHeader } from "@rotta/server";
import { Effect } from "effect";

export const protocolVersion = "2026-07-28";

export interface UpstreamRequest {
  readonly url: string;
  readonly method: string;
  readonly params: Record<string, unknown>;
  /** The project for `X-Rotta-Project`; none sends no header. */
  readonly project?: string | undefined;
  /** The harness's own `clientInfo`, which the server records as the agent. */
  readonly clientInfo?: { readonly name: string; readonly version: string } | undefined;
  /** The `_meta` the harness sent, such as Codex's `x-codex-turn-metadata`. */
  readonly meta?: Record<string, unknown> | undefined;
  readonly actor?: {
    readonly host?: string | undefined;
    readonly session?: string | undefined;
    readonly model?: string | undefined;
  };
  /** The hooks for `X-Rotta-Hooks`; none, or an empty object, sends no header. */
  readonly hooks?: Readonly<Record<string, string>> | undefined;
  /** The `authorization` header, when the server needs a sign-in. */
  readonly authorization?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchFn?: typeof fetch | undefined;
}

export type UpstreamOutcome =
  | { readonly kind: "result"; readonly result: Record<string, unknown> }
  | {
      readonly kind: "rpc-error";
      readonly code: number;
      readonly message: string;
      readonly data?: unknown;
    }
  /** 401, or a redirect to a sign-in page, as Cloudflare Access answers: not signed in. */
  | { readonly kind: "unauthorized"; readonly status: number }
  | { readonly kind: "http-error"; readonly status: number; readonly body: string }
  | { readonly kind: "unreachable"; readonly message: string };

/**
 * A header value for a session or model: printable ASCII only, trimmed, up to
 * 200 characters. Undefined when nothing is left.
 */
const headerValue = (value: string | undefined): string | undefined => {
  const clean = value
    ?.replace(/[^\x20-\x7e]/g, "")
    .trim()
    .slice(0, 200);
  return clean || undefined;
};

/**
 * JSON as a header value: fetch refuses a character above U+00FF and any
 * newline in a header, so every character outside printable ASCII is escaped
 * as `\uXXXX`, which JSON reads back as the same string. JSON.stringify has
 * already escaped the control characters.
 */
export const asciiJson = (value: unknown): string =>
  JSON.stringify(value).replace(
    /[^\x20-\x7e]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

let nextId = 0;

/** The JSON-RPC message answering `id` in a `text/event-stream` body. */
const fromEventStream = (body: string, id: number): unknown => {
  for (const event of body.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data) continue;
    try {
      const message = JSON.parse(data) as { id?: unknown };
      if (message.id === id) return message;
    } catch {}
  }
  return undefined;
};

/** Why a fetch failed, with the system error's code (ECONNREFUSED) when there is one. */
const describe = (error: unknown): string => {
  if (!(error instanceof Error)) return String(error);
  if (error.name === "TimeoutError") return "it didn't answer in time";
  const cause = (error as { cause?: unknown }).cause;
  const code = (cause as { code?: unknown } | undefined)?.code;
  return typeof code === "string"
    ? `${error.message} (${code})`
    : cause instanceof Error
      ? `${error.message}: ${cause.message}`
      : error.message;
};

/** The relay's own `clientInfo`, for a request no harness client asked for. */
const relayClient = { name: "rotta-relay", version: "0" };

/**
 * Sends one request and settles what came back. Never fails: a server that
 * can't be reached, or doesn't answer in time, is the `unreachable` outcome.
 */
export const send = (request: UpstreamRequest): Effect.Effect<UpstreamOutcome> =>
  Effect.suspend(() => {
    const id = ++nextId;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": protocolVersion,
      "mcp-method": request.method,
    };
    if (request.project !== undefined) headers[projectHeader] = request.project;
    const name = request.params["name"];
    if (typeof name === "string") headers["mcp-name"] = name;
    for (const [part, header] of Object.entries(actorHeaders)) {
      const value = headerValue(request.actor?.[part as keyof typeof actorHeaders]);
      if (value) headers[header] = value;
    }
    if (request.hooks !== undefined && Object.keys(request.hooks).length > 0) {
      headers[hooksHeader] = asciiJson(request.hooks);
    }
    if (request.authorization) headers["authorization"] = request.authorization;
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: request.method,
      params: {
        ...request.params,
        _meta: {
          ...request.meta,
          "io.modelcontextprotocol/protocolVersion": protocolVersion,
          "io.modelcontextprotocol/clientInfo": request.clientInfo ?? relayClient,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    });
    return Effect.tryPromise({
      try: async (interrupted) => {
        const response = await (request.fetchFn ?? fetch)(request.url, {
          method: "POST",
          headers,
          body,
          // Access answers a request without a sign-in with a redirect to its
          // login page, which is a refusal here, not a page to follow.
          redirect: "manual",
          signal: AbortSignal.any([interrupted, AbortSignal.timeout(request.timeoutMs ?? 120_000)]),
        });
        return { response, text: await response.text() };
      },
      catch: (error) => error,
    }).pipe(
      Effect.map(({ response, text }) => settle(response, text, id)),
      Effect.catch((error) =>
        Effect.succeed<UpstreamOutcome>({ kind: "unreachable", message: describe(error) }),
      ),
    );
  });

/** What the server's response to request `id` comes to. */
const settle = (response: Response, text: string, id: number): UpstreamOutcome => {
  if (
    response.status === 401 ||
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400)
  ) {
    return { kind: "unauthorized", status: response.status };
  }
  const contentType = response.headers.get("content-type") ?? "";
  let message: unknown;
  try {
    message = contentType.includes("text/event-stream")
      ? fromEventStream(text, id)
      : JSON.parse(text);
  } catch {
    message = undefined;
  }
  const envelope = message as
    | {
        result?: Record<string, unknown>;
        error?: { code: number; message: string; data?: unknown };
      }
    | undefined;
  if (typeof envelope?.error?.code === "number" && typeof envelope.error.message === "string") {
    return {
      kind: "rpc-error",
      code: envelope.error.code,
      message: envelope.error.message,
      data: envelope.error.data,
    };
  }
  const result: unknown = envelope?.result;
  // A JSON-RPC result is an object; anything else isn't an MCP server's answer.
  if (!response.ok || !isObject(result)) {
    return { kind: "http-error", status: response.status, body: text.slice(0, 2000) };
  }
  return { kind: "result", result };
};
