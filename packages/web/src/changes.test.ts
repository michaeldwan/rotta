import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  followChanges,
  parseVersion,
  POLL_MS,
  RECONNECT_MAX_MS,
  RECONNECT_MS,
  SOCKET_ATTEMPTS,
  socketUrl,
} from "./changes";

// A WebSocket the test drives: it records each one made, and opens, delivers
// and closes only when told.
class FakeSocket {
  static made: FakeSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: (() => void) | null = null;
  closedWith: number | undefined;
  constructor(readonly url: string) {
    FakeSocket.made.push(this);
  }
  open() {
    this.onopen?.();
  }
  push(data: string) {
    this.onmessage?.({ data } as MessageEvent);
  }
  drop() {
    this.onclose?.();
  }
  close(code?: number) {
    this.closedWith = code ?? 1005;
  }
}

const latest = () => FakeSocket.made[FakeSocket.made.length - 1]!;

function follow(changes: "poll" | "socket", version = vi.fn(() => Promise.resolve(1))) {
  const versions: number[] = [];
  const errors: unknown[] = [];
  const stop = followChanges({
    changes,
    socketUrl: "ws://things.test/p/-/api/changes",
    version,
    onVersion: (v) => versions.push(v),
    onError: (e) => errors.push(e),
    WebSocket: FakeSocket as unknown as new (url: string) => WebSocket,
  });
  return { versions, errors, version, stop };
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.made = [];
});
afterEach(() => {
  vi.useRealTimers();
});

describe("followChanges polling", () => {
  it("reads api/version at once and every POLL_MS, until stopped", async () => {
    const { versions, version, stop } = follow("poll");
    await vi.advanceTimersByTimeAsync(0);
    expect(version).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(POLL_MS * 2);
    expect(version).toHaveBeenCalledTimes(3);
    expect(versions).toEqual([1, 1, 1]);
    stop();
    await vi.advanceTimersByTimeAsync(POLL_MS * 4);
    expect(version).toHaveBeenCalledTimes(3);
    expect(FakeSocket.made).toEqual([]);
  });

  it("reports a failed read", async () => {
    const { errors } = follow(
      "poll",
      vi.fn(() => Promise.reject(new Error("down"))),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(errors).toEqual([new Error("down")]);
  });
});

describe("followChanges over the socket", () => {
  it("reports each pushed data version and never reads api/version", async () => {
    const { versions, version } = follow("socket");
    expect(latest().url).toBe("ws://things.test/p/-/api/changes");
    latest().open();
    latest().push(JSON.stringify({ data_version: 7 }));
    latest().push("not json");
    latest().push(JSON.stringify({ data_version: 8 }));
    await vi.advanceTimersByTimeAsync(POLL_MS * 10);
    expect(versions).toEqual([7, 8]);
    expect(version).not.toHaveBeenCalled();
  });

  it("reconnects after a socket that opened closes, waiting longer after each failure", async () => {
    const { versions, errors } = follow("socket");
    latest().open();
    latest().drop();
    expect(errors).toHaveLength(1);
    expect(FakeSocket.made).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(RECONNECT_MS);
    expect(FakeSocket.made).toHaveLength(2);
    // Failing again doubles the wait.
    latest().drop();
    await vi.advanceTimersByTimeAsync(RECONNECT_MS * 2 - 1);
    expect(FakeSocket.made).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeSocket.made).toHaveLength(3);
    // Opening resets it, and the first message catches the page up.
    latest().open();
    latest().push(JSON.stringify({ data_version: 9 }));
    expect(versions).toEqual([9]);
    latest().drop();
    await vi.advanceTimersByTimeAsync(RECONNECT_MS);
    expect(FakeSocket.made).toHaveLength(4);
  });

  it("waits at most RECONNECT_MAX_MS between attempts", async () => {
    follow("socket");
    latest().open();
    for (let i = 0; i < 12; i++) {
      latest().drop();
      await vi.advanceTimersByTimeAsync(RECONNECT_MAX_MS);
    }
    expect(FakeSocket.made).toHaveLength(13);
  });

  it("polls while sockets keep failing to open, until one opens", async () => {
    const { version, versions, errors } = follow("socket");
    for (let i = 1; i < SOCKET_ATTEMPTS; i++) {
      latest().drop();
      await vi.advanceTimersByTimeAsync(RECONNECT_MAX_MS);
    }
    expect(version).not.toHaveBeenCalled();
    latest().drop();
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(version).toHaveBeenCalledTimes(2);
    expect(versions).toEqual([1, 1]);
    // Polling reports a server that's down; the failed sockets didn't.
    expect(errors).toEqual([]);
    // It keeps trying the socket, and stops polling once one opens.
    await vi.advanceTimersByTimeAsync(RECONNECT_MAX_MS);
    expect(FakeSocket.made).toHaveLength(SOCKET_ATTEMPTS + 1);
    latest().open();
    const polled = version.mock.calls.length;
    await vi.advanceTimersByTimeAsync(POLL_MS * 10);
    expect(version).toHaveBeenCalledTimes(polled);
  });

  it("polls after a socket that opened is lost and reconnecting keeps failing", async () => {
    const { version, errors } = follow("socket");
    latest().open();
    latest().drop();
    for (let i = 0; i < SOCKET_ATTEMPTS; i++) {
      await vi.advanceTimersByTimeAsync(RECONNECT_MAX_MS);
      latest().drop();
    }
    expect(errors).toHaveLength(SOCKET_ATTEMPTS);
    await vi.advanceTimersByTimeAsync(0);
    expect(version).toHaveBeenCalled();
  });

  it("closes the socket and stops reconnecting when stopped", async () => {
    const { stop, versions } = follow("socket");
    const first = latest();
    first.open();
    stop();
    expect(first.closedWith).toBe(1000);
    first.push(JSON.stringify({ data_version: 3 }));
    first.drop();
    await vi.advanceTimersByTimeAsync(RECONNECT_MAX_MS);
    expect(FakeSocket.made).toHaveLength(1);
    expect(versions).toEqual([]);
  });
});

describe("parseVersion", () => {
  it("reads a data version and ignores anything else", () => {
    expect(parseVersion('{"data_version":12}')).toBe(12);
    expect(parseVersion('{"data_version":"12"}')).toBeUndefined();
    expect(parseVersion("{")).toBeUndefined();
    expect(parseVersion(new ArrayBuffer(1))).toBeUndefined();
  });
});

describe("socketUrl", () => {
  it("is the API path on the page's server, wss: for an https: page", () => {
    expect(socketUrl("/a/b/-/api/changes", { href: "https://things.example/a/b/-/4" })).toBe(
      "wss://things.example/a/b/-/api/changes",
    );
    expect(socketUrl("/p/-/api/changes", { href: "http://127.0.0.1:8787/p/" })).toBe(
      "ws://127.0.0.1:8787/p/-/api/changes",
    );
  });
});
