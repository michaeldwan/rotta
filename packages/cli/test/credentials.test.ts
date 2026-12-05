// Stored sign-ins: `saveSignIn`, `removeSignIn` and `authorize`, which
// refreshes an expired sign-in under a lock file, against a stand-in
// authorization server on loopback that rotates the refresh token on each
// refresh, as Cloudflare Access does. Also `rotta login` and `rotta logout`
// where they need no browser. Every case runs in a scratch home (home.ts).
import { spawn } from "node:child_process";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, describe, it } from "vitest";
import {
  authorize,
  type CredentialsFile,
  removeSignIn,
  saveSignIn,
  type StoredSignIn,
  storedSignIn,
  withCredentialsLock,
} from "../src/credentials.ts";
import type { SignedIn } from "../src/signIn.ts";
import { scratchHome, type ScratchHome } from "./home.ts";
import { onCleanup, runCli, spawnNode } from "./processes.ts";

const server = "https://rotta.example";
const url = `${server}/mcp`;

const body = async (request: IncomingMessage) => {
  let text = "";
  for await (const chunk of request) text += chunk.toString();
  return text;
};

interface StandInOptions {
  /** How long a refresh takes to answer. */
  readonly delayMs?: number;
  /** Answer every refresh with this status and no OAuth error body. */
  readonly failStatus?: number;
}

/**
 * A token endpoint on loopback. It accepts only the current refresh token,
 * starting at `r0`; each refresh returns access token `a<n>` and refresh token
 * `r<n>` and retires the one it was given.
 */
const authorizationServer = async (options: StandInOptions = {}) => {
  let current = "r0";
  let issued = 0;
  const refreshes: Array<string> = [];
  const http = createServer((request, response) => {
    void body(request).then(async (text) => {
      const params = new URLSearchParams(text);
      const json = (status: number, value: unknown) =>
        response
          .writeHead(status, { "content-type": "application/json" })
          .end(JSON.stringify(value));
      if (request.url !== "/token" || params.get("grant_type") !== "refresh_token") {
        json(404, { error: "not_found" });
        return;
      }
      const given = params.get("refresh_token") ?? "";
      refreshes.push(given);
      if (options.failStatus) {
        response.writeHead(options.failStatus).end("unavailable");
        return;
      }
      if (params.get("client_id") !== "rotta-cli" || params.get("resource") !== `${server}/`) {
        json(400, { error: "invalid_request" });
        return;
      }
      if (given !== current) {
        json(400, { error: "invalid_grant", error_description: "refresh token already used" });
        return;
      }
      issued += 1;
      current = `r${issued}`;
      const tokens = {
        access_token: `a${issued}`,
        token_type: "Bearer",
        expires_in: 300,
        refresh_token: current,
      };
      if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      json(200, tokens);
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("no stand-in address");
  onCleanup(
    () =>
      new Promise<void>((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections();
      }),
  );
  const issuer = `http://127.0.0.1:${address.port}`;
  return {
    issuer,
    /** The refresh tokens each refresh request carried. */
    refreshes,
    /** A stored sign-in for `server` whose access token `a0` expires at `expiresAt`. */
    signIn: (
      expiresAt: number | undefined,
      options: { readonly refresh?: string | undefined } = {},
    ): StoredSignIn => {
      const refresh = "refresh" in options ? options.refresh : "r0";
      return {
        access_token: "a0",
        ...(expiresAt !== undefined ? { expires_at: expiresAt } : {}),
        ...(refresh !== undefined ? { refresh_token: refresh } : {}),
        client_id: "rotta-cli",
        issuer,
        metadata: {
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          response_types_supported: ["code"],
        },
        resource: `${server}/`,
        saved_at: 0,
      };
    },
  };
};

const writeCredentials = async (s: ScratchHome, servers: Record<string, StoredSignIn>) => {
  await mkdir(join(s.home, ".config", "rotta"), { recursive: true });
  await writeFile(s.credentialsFile, JSON.stringify({ servers }));
};

const readCredentials = async (s: ScratchHome) =>
  JSON.parse(await readFile(s.credentialsFile, "utf8")) as CredentialsFile;

const signedIn = (access: string): SignedIn => ({
  tokens: { access_token: access, token_type: "Bearer", expires_in: 300, refresh_token: "r0" },
  clientId: "rotta-cli",
  issuer: "https://signin.example",
  metadata: {
    issuer: "https://signin.example",
    authorization_endpoint: "https://signin.example/authorize",
    response_types_supported: ["code"],
  } as SignedIn["metadata"],
  resource: `${server}/`,
});

const hour = 3_600_000;

describe("stored sign-ins", () => {
  it("are saved by server origin in a file only the user can read, beside the config file", async () => {
    const s = await scratchHome();
    const before = Date.now();
    const file = await saveSignIn(url, signedIn("a0"), s.env);
    assert.strictEqual(file, s.credentialsFile);
    assert.strictEqual((await stat(file)).mode & 0o777, 0o600);
    assert.strictEqual((await stat(join(s.home, ".config", "rotta"))).mode & 0o777, 0o700);
    await saveSignIn("https://other.example/mcp", signedIn("other"), s.env);
    const { servers } = await readCredentials(s);
    assert.deepStrictEqual(Object.keys(servers), [server, "https://other.example"]);
    const entry = storedSignIn(`${server}/elsewhere`, s.env)!;
    assert.strictEqual(entry.access_token, "a0");
    assert.strictEqual(entry.refresh_token, "r0");
    assert.strictEqual(entry.client_id, "rotta-cli");
    assert.isAtLeast(entry.expires_at!, before + 300_000);
  });

  it("are replaced by a new sign-in, and removed one server at a time", async () => {
    const s = await scratchHome();
    await saveSignIn(url, signedIn("a0"), s.env);
    await saveSignIn("https://other.example/mcp", signedIn("other"), s.env);
    await saveSignIn(url, signedIn("a1"), s.env);
    assert.strictEqual(storedSignIn(url, s.env)?.access_token, "a1");
    assert.isTrue(await removeSignIn(url, s.env));
    assert.isFalse(await removeSignIn(url, s.env));
    assert.deepStrictEqual(Object.keys((await readCredentials(s)).servers), [
      "https://other.example",
    ]);
  });
});

describe("authorize", () => {
  it("needs no sign-in on loopback", async () => {
    const s = await scratchHome();
    for (const loopback of ["http://127.0.0.1:8787/mcp", "http://localhost:8787/mcp"]) {
      assert.deepStrictEqual(await authorize(loopback, { env: s.env }), { kind: "none" });
    }
  });

  it("is signed out without a stored sign-in, naming rotta login", async () => {
    const s = await scratchHome();
    assert.deepStrictEqual(await authorize(url, { env: s.env }), {
      kind: "signed-out",
      reason: `not signed in to ${server}`,
      fix: `run \`rotta login ${server}\``,
    });
    await writeCredentials(s, {});
    await writeFile(s.credentialsFile, "not json");
    const unreadable = await authorize(url, { env: s.env });
    assert.strictEqual(unreadable.kind, "signed-out");
  });

  it("uses an access token that hasn't expired, without a request", async () => {
    const s = await scratchHome();
    const stand = await authorizationServer();
    await writeCredentials(s, { [server]: stand.signIn(Date.now() + hour) });
    assert.deepStrictEqual(await authorize(url, { env: s.env }), {
      kind: "bearer",
      header: "Bearer a0",
      token: "a0",
    });
    // An expiry the server didn't give is taken as unexpired.
    await writeCredentials(s, { [server]: stand.signIn(undefined) });
    assert.strictEqual((await authorize(url, { env: s.env })).kind, "bearer");
    assert.deepStrictEqual(stand.refreshes, []);
  });

  it("refreshes an expired or refused token, storing the rotated refresh token", async () => {
    const s = await scratchHome();
    const stand = await authorizationServer();
    // Within the margin before expiry counts as expired.
    await writeCredentials(s, { [server]: stand.signIn(Date.now() + 10_000) });
    assert.deepStrictEqual(await authorize(url, { env: s.env }), {
      kind: "bearer",
      header: "Bearer a1",
      token: "a1",
    });
    const entry = (await readCredentials(s)).servers[server]!;
    assert.strictEqual(entry.refresh_token, "r1");
    assert.isAbove(entry.expires_at!, Date.now() + 200_000);
    assert.strictEqual((await stat(s.credentialsFile)).mode & 0o777, 0o600);
    // A token the server refused is refreshed though it hasn't expired.
    assert.strictEqual((await authorize(url, { env: s.env })).kind, "bearer");
    const refused = await authorize(url, { env: s.env, stale: "a1" });
    assert.deepStrictEqual(refused, { kind: "bearer", header: "Bearer a2", token: "a2" });
    assert.deepStrictEqual(stand.refreshes, ["r0", "r1"]);
  });

  it("uses the sign-in another process renewed first when its own renewal is refused", async () => {
    const s = await scratchHome();
    const stand = await authorizationServer();
    await writeCredentials(s, { [server]: stand.signIn(Date.now() - hour) });
    // Another relay renews with the same refresh token just before this one's request arrives.
    const fetchFn = (async () => {
      await writeCredentials(s, {
        [server]: { ...stand.signIn(Date.now() + hour, { refresh: "r1" }), access_token: "a1" },
      });
      return Response.json(
        { error: "invalid_grant", error_description: "refresh token already used" },
        { status: 400 },
      );
    }) as typeof fetch;
    const result = await authorize(url, { env: s.env, fetchFn });
    assert.deepStrictEqual(result, { kind: "bearer", header: "Bearer a1", token: "a1" });
  });

  it("is signed out when the server refuses the refresh token, keeping the entry", async () => {
    const s = await scratchHome();
    const stand = await authorizationServer();
    await writeCredentials(s, {
      [server]: stand.signIn(Date.now() - hour, { refresh: "retired" }),
    });
    const result = await authorize(url, { env: s.env });
    assert.strictEqual(result.kind, "signed-out");
    assert.include(result.kind === "signed-out" ? result.reason : "", "refused to renew");
    assert.include(result.kind === "signed-out" ? result.fix : "", "rotta login");
    assert.strictEqual(storedSignIn(url, s.env)?.refresh_token, "retired");
  });

  it("is signed out when an expired sign-in has no refresh token", async () => {
    const s = await scratchHome();
    const stand = await authorizationServer();
    await writeCredentials(s, {
      [server]: stand.signIn(Date.now() - hour, { refresh: undefined }),
    });
    const result = await authorize(url, { env: s.env });
    assert.strictEqual(result.kind, "signed-out");
    assert.deepStrictEqual(stand.refreshes, []);
  });

  it("is unavailable when the authorization server fails or can't be reached, keeping the entry", async () => {
    const s = await scratchHome();
    const failing = await authorizationServer({ failStatus: 503 });
    await writeCredentials(s, { [server]: failing.signIn(Date.now() - hour) });
    assert.strictEqual((await authorize(url, { env: s.env })).kind, "unavailable");
    const unreachable = failing.signIn(Date.now() - hour);
    await writeCredentials(s, {
      [server]: {
        ...unreachable,
        metadata: { ...unreachable.metadata, token_endpoint: "http://127.0.0.1:1/token" },
      },
    });
    const result = await authorize(url, { env: s.env });
    assert.strictEqual(result.kind, "unavailable");
    assert.strictEqual(storedSignIn(url, s.env)?.refresh_token, "r0");
  });

  it("is unavailable, not thrown, when the lock stays held past the wait", async () => {
    const s = await scratchHome();
    const stand = await authorizationServer();
    await writeCredentials(s, { [server]: stand.signIn(Date.now() - hour) });
    const lock = `${s.credentialsFile}.lock`;
    await mkdir(lock);
    await writeFile(join(lock, "pid"), `${process.pid}\n`);
    const result = await authorize(url, { env: s.env, lockWaitMs: 100 });
    assert.strictEqual(result.kind, "unavailable");
    assert.include(result.kind === "unavailable" ? result.reason : "", lock);
    assert.deepStrictEqual(stand.refreshes, []);
  });

  it("returns the renewed token when it can't be saved", async () => {
    const s = await scratchHome();
    const stand = await authorizationServer();
    await writeCredentials(s, { [server]: stand.signIn(Date.now() - hour) });
    // A directory where the temporary file goes makes the write fail.
    await mkdir(`${s.credentialsFile}.${process.pid}.tmp`);
    const result = await authorize(url, { env: s.env });
    assert.strictEqual(result.kind, "bearer");
    assert.strictEqual(result.kind === "bearer" ? result.token : "", "a1");
    assert.include(result.kind === "bearer" ? (result.warning ?? "") : "", "couldn't be saved");
  });

  it("refreshes once when several relays find the token expired together", async () => {
    const s = await scratchHome();
    const stand = await authorizationServer({ delayMs: 300 });
    await writeCredentials(s, { [server]: stand.signIn(Date.now() - hour) });
    const go = join(s.home, "go");
    const script = fileURLToPath(new URL("./authorizeProcess.ts", import.meta.url));
    const relays = Array.from({ length: 3 }, () => spawnNode([script, url, go], { env: s.env }));
    // Start them together, once each is running.
    await Promise.all(
      relays.map(async (relay) => {
        while (!relay.stdout().includes("ready\n")) {
          if (relay.child.exitCode !== null) assert.fail(relay.stderr());
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }),
    );
    await writeFile(go, "");
    const codes = await Promise.all(relays.map((relay) => relay.exited));
    assert.deepStrictEqual(codes, [0, 0, 0], relays.map((relay) => relay.stderr()).join("\n"));
    for (const relay of relays) {
      const result = JSON.parse(relay.stdout().split("\n")[1]!);
      assert.deepStrictEqual(result, { kind: "bearer", header: "Bearer a1", token: "a1" });
    }
    assert.deepStrictEqual(stand.refreshes, ["r0"]);
    assert.strictEqual(storedSignIn(url, s.env)?.refresh_token, "r1");
  });
});

describe("the credentials lock", () => {
  it("isn't removed by a holder whose lock another process has taken over", async () => {
    const s = await scratchHome();
    const lock = `${s.credentialsFile}.lock`;
    await withCredentialsLock(s.credentialsFile, async () => {
      // Another process took the lock over meanwhile.
      await writeFile(join(lock, "pid"), `${process.pid + 1}\n`);
    });
    assert.isTrue((await stat(lock)).isDirectory());
  });

  it("waits for a live holder, and takes over a lock whose holder has exited", async () => {
    const s = await scratchHome();
    const lock = `${s.credentialsFile}.lock`;
    await mkdir(lock, { recursive: true });
    await writeFile(join(lock, "pid"), `${process.pid}\n`);
    const order: Array<string> = [];
    const waiting = withCredentialsLock(s.credentialsFile, async () => {
      order.push("second");
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    order.push("first");
    await rm(lock, { recursive: true });
    await waiting;
    assert.deepStrictEqual(order, ["first", "second"]);

    // A process that has exited left its lock behind.
    const exited = spawn(process.execPath, ["-e", ""]);
    await new Promise((resolve) => exited.once("exit", resolve));
    await mkdir(lock);
    await writeFile(join(lock, "pid"), `${exited.pid}\n`);
    assert.strictEqual(
      await withCredentialsLock(s.credentialsFile, async () => "ran", 1_000),
      "ran",
    );
    await stat(lock).then(
      () => assert.fail("the lock is still there"),
      () => undefined,
    );
  });
});

describe("rotta login and rotta logout", () => {
  it("login needs no sign-in for a loopback server", async () => {
    const s = await scratchHome();
    const result = await runCli(["login", "http://127.0.0.1:8787/mcp"], { env: s.env });
    assert.strictEqual(result.code, 0, result.stderr);
    assert.deepStrictEqual(JSON.parse(result.stdout), {
      server: "http://127.0.0.1:8787",
      signed_in: false,
      reason: "a loopback server needs no sign-in",
    });
  });

  it("logout removes the stored sign-in for the URL given, or the one identify resolves", async () => {
    const s = await scratchHome();
    await saveSignIn(url, signedIn("a0"), s.env);
    await saveSignIn("https://other.example/mcp", signedIn("other"), s.env);
    const given = await runCli(["logout", "https://other.example/mcp"], { env: s.env });
    assert.strictEqual(given.code, 0, given.stderr);
    assert.deepStrictEqual(JSON.parse(given.stdout), {
      server: "https://other.example",
      removed: true,
    });
    const none = await runCli(["logout"], { cwd: s.home, env: s.env });
    assert.strictEqual(none.code, 1);
    assert.include(none.stderr, "rotta config set url");
    await s.writeConfig({ url });
    const configured = await runCli(["logout"], { cwd: s.home, env: s.env });
    assert.strictEqual(configured.code, 0, configured.stderr);
    assert.deepStrictEqual(JSON.parse(configured.stdout), { server, removed: true });
    assert.deepStrictEqual((await readCredentials(s)).servers, {});
  });
});
