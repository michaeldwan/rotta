import { Schema } from "effect";

// How a project's page learns that its data changed, as api/meta's `changes`
// says: by reading api/version on a timer (`poll`, the local server), or from
// the server over the api/changes WebSocket (`socket`, the hosted one), which
// sends the current data version on connecting and each new one after a
// write. Either way the page gets data versions, and refreshes its reads when
// one is new. This is the Solid dashboard's `changes.ts`, carried over.

/** How often polling reads api/version. */
export const pollMs = 500;
/** The wait before the first reconnect after a socket closes; each failed attempt doubles it, up to `reconnectMaxMs`. */
export const reconnectMs = 500;
export const reconnectMaxMs = 15_000;
/**
 * Once this many attempts in a row fail to open a socket, the page also polls
 * until one opens: so a network that won't carry WebSockets still gets
 * changes, and a server that's down is reported.
 */
export const socketAttempts = 3;

export interface Follow {
  readonly changes: "poll" | "socket";
  /** The api/changes WebSocket's URL. */
  readonly socketUrl: string;
  /** Reads api/version. */
  readonly version: () => Promise<number>;
  /** A data version, polled or pushed. Also says the server is reachable again. */
  readonly onVersion: (version: number) => void;
  /** Why the page can't currently hear from the server. */
  readonly onError: (error: unknown) => void;
  readonly WebSocket?: new (url: string) => WebSocket;
}

/**
 * Reports each data version the server gives until the returned function
 * stops it. A socket that closes reconnects, waiting longer after each
 * failure, and its first message on reconnecting catches the page up on
 * anything written while it was gone.
 */
export const followChanges = (follow: Follow): (() => void) => {
  let stopped = false;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let socket: WebSocket | undefined;

  const poll = () => {
    follow.version().then(
      (v) => stopped || follow.onVersion(v),
      (e: unknown) => stopped || follow.onError(e),
    );
  };
  const startPolling = () => {
    if (pollTimer !== undefined) return;
    poll();
    pollTimer = setInterval(poll, pollMs);
  };
  const stopPolling = () => {
    clearInterval(pollTimer);
    pollTimer = undefined;
  };

  let delay = reconnectMs;
  let everOpened = false;
  // Attempts in a row that didn't open.
  let failures = 0;
  const Socket = follow.WebSocket ?? WebSocket;

  const connect = () => {
    const ws = new Socket(follow.socketUrl);
    socket = ws;
    let opened = false;
    ws.onopen = () => {
      opened = true;
      everOpened = true;
      failures = 0;
      delay = reconnectMs;
      stopPolling();
    };
    ws.onmessage = (event: MessageEvent) => {
      const version = parseVersion(event.data);
      if (!stopped && version !== undefined) follow.onVersion(version);
    };
    ws.onclose = () => {
      if (stopped || socket !== ws) return;
      socket = undefined;
      if (!opened) failures++;
      if (failures >= socketAttempts) startPolling();
      // Polling reports a server that's down. A socket that never opened
      // says nothing yet: polling decides, if it keeps failing.
      else if (everOpened) follow.onError(new Error("lost the connection to the server"));
      retryTimer = setTimeout(connect, delay);
      delay = Math.min(delay * 2, reconnectMaxMs);
    };
  };

  if (follow.changes === "socket") connect();
  else startPolling();

  return () => {
    stopped = true;
    clearInterval(pollTimer);
    clearTimeout(retryTimer);
    socket?.close(1000);
    socket = undefined;
  };
};

/** A pushed message: `{"data_version": n}`, as api/version answers. Anything else is ignored. */
export const parseVersion = (data: unknown): number | undefined => {
  if (typeof data !== "string") return undefined;
  try {
    const version = (JSON.parse(data) as { data_version?: unknown }).data_version;
    return typeof version === "number" ? version : undefined;
  } catch {
    return undefined;
  }
};

/** The WebSocket URL for an API path on the page's own server: wss: for an https: page, ws: for http:. */
export const socketUrl = (path: string, page: { readonly href: string }): string => {
  const url = new URL(path, page.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
};

/**
 * What the page last heard from the server about a project: the data
 * version, whether it is hearing changes now (`connecting` before the first
 * answer, `live`, or `lost` while it can't reach the server), when it last
 * caught up with a new version or a restored connection (ms since the
 * epoch), and why it can't hear, when it can't.
 */
export const SyncState = Schema.Struct({
  version: Schema.NullOr(Schema.Number),
  connection: Schema.Literals(["connecting", "live", "lost"]),
  syncedAt: Schema.NullOr(Schema.Number),
  error: Schema.optionalKey(Schema.String),
});
export type SyncState = typeof SyncState.Type;

export const connecting: SyncState = { version: null, connection: "connecting", syncedAt: null };
