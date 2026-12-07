// `rotta status`: each check, against a fake server (`fetchFn`) and fake
// adapters, in a scratch home (home.ts), and that it writes nothing.
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { HarnessError, type HarnessAdapter } from "../src/harnesses/adapter.ts";
import { textStyle } from "../src/output.ts";
import { statusText } from "../src/readable.ts";
import { runStatus, type StatusOptions, type StatusReport } from "../src/status.ts";
import { scratchHome, type ScratchHome } from "./home.ts";
import { runCli } from "./processes.ts";
import { withServices } from "./services.ts";

const scratch = Effect.promise(scratchHome);
const promise = <A>(run: () => Promise<A>) => Effect.promise(run);

/** A request the fake server got: its path, MCP method and authorization. */
interface Seen {
  readonly path: string;
  readonly method: string | null;
  readonly authorization: string | null;
}

/**
 * A fake rotta server: `/mcp` answers the `projects` tool with `projects`
 * and the server's version, and `/_/me` with `user`. `refuse` answers both
 * 401 when the request's authorization isn't `accept`.
 */
const fakeServer = (
  options: {
    readonly projects?: ReadonlyArray<{ name: string; aliases: ReadonlyArray<string> }>;
    readonly user?: string;
    readonly accept?: string;
    readonly toolError?: string;
  } = {},
) => {
  const seen: Array<Seen> = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const headers = new Headers(init?.headers);
    seen.push({
      path: url.pathname,
      method: headers.get("mcp-method"),
      authorization: headers.get("authorization"),
    });
    if (options.accept !== undefined && headers.get("authorization") !== options.accept) {
      return new Response("", { status: 401 });
    }
    if (url.pathname === "/_/me") return Response.json({ user: options.user ?? "dev@example.com" });
    const body = JSON.parse(String(init?.body)) as { id: number };
    const items = options.projects ?? [];
    const _meta = { "io.modelcontextprotocol/serverInfo": { name: "rotta", version: "2026.12.3" } };
    return Response.json({
      jsonrpc: "2.0",
      id: body.id,
      result:
        options.toolError !== undefined
          ? { _meta, isError: true, content: [{ type: "text", text: options.toolError }] }
          : {
              _meta,
              content: [{ type: "text", text: JSON.stringify({ items }) }],
              structuredContent: { items },
            },
    });
  }) as typeof fetch;
  return { fetchFn, seen };
};

/** A server nothing answers at. */
const unreachable = (async () => {
  throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
}) as unknown as typeof fetch;

/** A fake adapter whose agent is installed unless `agent` is false, with its integration at `version`. */
const adapter = (
  name: string,
  version: string | undefined | Error,
  agent = true,
): HarnessAdapter => ({
  name,
  title: `The ${name} agent`,
  detect: () =>
    Effect.succeed(
      agent ? { installed: true, detail: `/bin/${name}` } : { installed: false, reason: "no" },
    ),
  register: () => Effect.die("status changed something"),
  installSkills: () => Effect.die("status changed something"),
  remove: () => Effect.die("status changed something"),
  installedVersion: () =>
    version instanceof Error
      ? Effect.fail(new HarnessError({ message: version.message }))
      : Effect.succeed(
          version === undefined
            ? undefined
            : {
                integration: `${name}-rotta`,
                version,
                updateFix: (expected) => `update ${name}-rotta to ${expected}`,
              },
        ),
});

/** runStatus in a repository whose origin names `project`, with a server URL set. */
const status = (
  s: ScratchHome,
  options: Partial<StatusOptions> & { readonly url?: string; readonly project?: string } = {},
) =>
  Effect.gen(function* () {
    yield* promise(() =>
      s.writeConfig({
        url: options.url ?? "http://127.0.0.1:8787/mcp",
        relay: { command: "/bin/rotta" },
      }),
    );
    const repo = yield* promise(() =>
      s.repository(`src/${options.project ?? "rotta"}`, {
        origin: `git@github.com:me/${options.project ?? "rotta"}.git`,
      }),
    );
    return yield* runStatus({ env: s.env, cwd: repo, adapters: [], ...options });
  });

const remote = "https://rotta.example.com/mcp";

/** Stores a sign-in for rotta.example.com that expires at `expires`, with a refresh token unless `refresh` is false. */
const storeSignIn = (s: ScratchHome, expires: number, refresh = true) =>
  promise(async () => {
    await mkdir(dirname(s.credentialsFile), { recursive: true });
    await writeFile(
      s.credentialsFile,
      JSON.stringify({
        servers: {
          "https://rotta.example.com": {
            access_token: "a1",
            expires_at: expires,
            ...(refresh ? { refresh_token: "r1" } : {}),
            client_id: "c",
            issuer: "https://signin.example",
            metadata: {
              issuer: "https://signin.example",
              authorization_endpoint: "https://signin.example/authorize",
              token_endpoint: "https://signin.example/token",
              response_types_supported: ["code"],
            },
            resource: "https://rotta.example.com",
            saved_at: 0,
          },
        },
      }),
      { mode: 0o600 },
    );
  });

describe("rotta status", () => {
  it.live("shows the server's version, who it takes you to be, and that it has the project", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const server = fakeServer({ projects: [{ name: "rotta", aliases: [] }] });
      const report = yield* status(s, { fetchFn: server.fetchFn });
      assert.include(report.server, {
        status: "ok",
        url: "http://127.0.0.1:8787/mcp",
        source: "config",
        answers: true,
        version: "2026.12.3",
      });
      assert.include(report.sign_in, { status: "ok", needed: false, user: "dev@example.com" });
      assert.include(report.project, {
        status: "ok",
        name: "rotta",
        source: "origin",
        on_server: true,
      });
      assert.include(report.relay, { status: "ok", command: "/bin/rotta" });
      assert.isTrue(report.ok);
      // A loopback server needs no sign-in, so none is sent.
      assert.deepStrictEqual(
        server.seen.map(({ path, authorization }) => [path, authorization]).sort(),
        [
          ["/_/me", null],
          ["/mcp", null],
        ],
      );
      assert.strictEqual(server.seen.find((seen) => seen.path === "/mcp")?.method, "tools/call");
    }).pipe(withServices),
  );

  it.live("finds the project by an alias, in any case", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const server = fakeServer({ projects: [{ name: "acme/web", aliases: ["Web"] }] });
      const report = yield* status(s, { fetchFn: server.fetchFn, project: "web" });
      assert.include(report.project, { status: "ok", on_server: true, alias_of: "acme/web" });
    }).pipe(withServices),
  );

  it.live("says the server hasn't the project, and how to fix it", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const server = fakeServer({ projects: [{ name: "rotta", aliases: [] }] });
      const report = yield* status(s, { fetchFn: server.fetchFn, project: "nowhere" });
      assert.include(report.project, { status: "problem", name: "nowhere", on_server: false });
      assert.include(report.project.fix, "rotta config set project");
      assert.isFalse(report.ok);
      // ROTTA_PROJECT comes before the config file, so the fix is to change it.
      const fromEnv = yield* status(s, {
        fetchFn: server.fetchFn,
        env: { ...s.env, ROTTA_PROJECT: "nowhere" },
      });
      assert.include(fromEnv.project, { status: "problem", source: "ROTTA_PROJECT" });
      assert.include(fromEnv.project.fix, "ROTTA_PROJECT");
      assert.notInclude(fromEnv.project.fix, "rotta config set project");
    }).pipe(withServices),
  );

  it.live("reports a server that doesn't answer, and the project it couldn't ask about", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const report = yield* status(s, { fetchFn: unreachable });
      assert.include(report.server, { status: "problem", answers: false });
      assert.include(report.server.detail, "ECONNREFUSED");
      assert.isDefined(report.server.fix);
      assert.include(report.project, { status: "unknown", name: "rotta" });
      assert.isFalse(report.ok);
    }).pipe(withServices),
  );

  it.live("reports a projects tool that fails as the server's problem", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const report = yield* status(s, {
        fetchFn: fakeServer({ toolError: "the directory is unavailable" }).fetchFn,
      });
      assert.include(report.server, { status: "problem", answers: true, version: "2026.12.3" });
      assert.include(report.server.detail, "the directory is unavailable");
      assert.include(report.project, { status: "unknown" });
      assert.isFalse(report.ok);
    }).pipe(withServices),
  );

  it.live("reports a missing server URL with identify's fix", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const repo = yield* promise(() => s.repository("src/rotta"));
      const report = yield* runStatus({ env: s.env, cwd: repo, adapters: [] });
      assert.strictEqual(report.server.status, "problem");
      assert.include(report.server.fix, "rotta config set url");
      assert.strictEqual(report.sign_in.status, "unknown");
      assert.include(report.relay, { status: "problem", fix: "run `rotta setup`" });
    }).pipe(withServices),
  );

  it.live("sends a stored sign-in that hasn't expired, and reports who it is", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      yield* storeSignIn(s, Date.now() + 3_600_000);
      const server = fakeServer({
        accept: "Bearer a1",
        user: "alice@example.com",
        projects: [{ name: "rotta", aliases: [] }],
      });
      const report = yield* status(s, { url: remote, fetchFn: server.fetchFn });
      assert.include(report.sign_in, {
        status: "ok",
        needed: true,
        user: "alice@example.com",
        renews: true,
      });
      assert.isString(report.sign_in.expires_at);
      assert.strictEqual(report.project.status, "ok");
    }).pipe(withServices),
  );

  it.live("reports a sign-in the server refuses", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      yield* storeSignIn(s, Date.now() + 3_600_000);
      const server = fakeServer({ accept: "Bearer other" });
      const report = yield* status(s, { url: remote, fetchFn: server.fetchFn });
      assert.include(report.server, { status: "ok", answers: true });
      assert.include(report.sign_in, {
        status: "problem",
        fix: "run `rotta login https://rotta.example.com`",
      });
      assert.strictEqual(report.project.status, "unknown");
    }).pipe(withServices),
  );

  it.live("reports no sign-in", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const server = fakeServer({ accept: "Bearer a1" });
      const report = yield* status(s, { url: remote, fetchFn: server.fetchFn });
      assert.include(report.sign_in, { status: "problem", needed: true });
      assert.include(report.sign_in.detail, "not signed in");
    }).pipe(withServices),
  );

  it.live("doesn't renew an expired sign-in, so credentials.json stays as it was", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      yield* storeSignIn(s, 1_000);
      const before = yield* promise(() => readFile(s.credentialsFile));
      const server = fakeServer({ accept: "Bearer a1" });
      const report = yield* status(s, { url: remote, fetchFn: server.fetchFn });
      assert.include(report.sign_in, { status: "unknown", renews: true });
      // Nothing went to the authorization server, and no token to the rotta server.
      assert.isTrue(server.seen.every((seen) => seen.authorization === null));
      assert.isTrue(server.seen.every((seen) => seen.path === "/mcp" || seen.path === "/_/me"));
      assert.deepStrictEqual(yield* promise(() => readFile(s.credentialsFile)), before);
      assert.deepStrictEqual((yield* promise(() => readdir(dirname(s.credentialsFile)))).sort(), [
        "config.json",
        "credentials.json",
      ]);
    }).pipe(withServices),
  );

  it.live("reports a stored sign-in it can't read, rather than failing", () =>
    Effect.gen(function* () {
      for (const entry of [
        null,
        { access_token: "a1", expires_at: "soon" },
        { access_token: "a1", expires_at: 1e300 },
      ]) {
        const s = yield* scratch;
        yield* promise(async () => {
          await mkdir(dirname(s.credentialsFile), { recursive: true });
          await writeFile(
            s.credentialsFile,
            JSON.stringify({ servers: { "https://rotta.example.com": entry } }),
          );
        });
        const report = yield* status(s, { url: remote, fetchFn: fakeServer().fetchFn });
        assert.include(report.sign_in, { status: "problem", needed: true });
        assert.include(report.sign_in.fix, "rotta login");
      }
    }).pipe(withServices),
  );

  it.live("says an expired sign-in with no refresh token needs a login", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      yield* storeSignIn(s, 1_000, false);
      const report = yield* status(s, { url: remote, fetchFn: fakeServer().fetchFn });
      assert.include(report.sign_in, { status: "problem", renews: false });
      assert.include(report.sign_in.fix, "rotta login");
    }).pipe(withServices),
  );

  it.live("checks each agent's integration against the CLI's release", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const report = yield* status(s, {
        fetchFn: fakeServer().fetchFn,
        release: "2026.12.3",
        adapters: [
          adapter("current", "2026.12.3"),
          adapter("behind", "2026.12.2"),
          adapter("missing", undefined),
          adapter("absent", undefined, false),
          adapter("unreadable", new Error("it printed nonsense")),
          { ...adapter("hung", "2026.12.3"), installedVersion: () => Effect.never },
          { ...adapter("generic", "2026.12.3"), onlyWhenNamed: true },
        ],
        agentTimeoutMs: 200,
      });
      const byName = Object.fromEntries(report.integrations.map((check) => [check.name, check]));
      assert.deepStrictEqual(Object.keys(byName), [
        "current",
        "behind",
        "missing",
        "absent",
        "unreadable",
        "hung",
      ]);
      assert.include(byName["current"], {
        status: "ok",
        integration: "current-rotta",
        installed: "2026.12.3",
        expected: "2026.12.3",
      });
      assert.include(byName["behind"], {
        status: "problem",
        installed: "2026.12.2",
        fix: "update behind-rotta to 2026.12.3",
      });
      assert.include(byName["missing"], {
        status: "problem",
        agent_installed: true,
        fix: "run `rotta setup`",
      });
      assert.include(byName["absent"], { status: "none", agent_installed: false });
      assert.include(byName["unreadable"], { status: "unknown" });
      // An agent that doesn't answer is reported, not waited on.
      assert.include(byName["hung"], { status: "unknown" });
      assert.include(byName["hung"]?.detail, "didn't answer");
      assert.isFalse(report.ok);
    }).pipe(withServices),
  );

  it.live("doesn't compare versions for a dev CLI", () =>
    Effect.gen(function* () {
      const s = yield* scratch;
      const report = yield* status(s, {
        fetchFn: fakeServer().fetchFn,
        adapters: [adapter("old", "2020.1.1")],
      });
      assert.include(report.integrations[0], { status: "ok", installed: "2020.1.1" });
      assert.notProperty(report.integrations[0], "expected");
    }).pipe(withServices),
  );
});

describe("rotta status's readable text", () => {
  const plain = textStyle(false);
  const report: StatusReport = {
    cli: { version: "2026.12.3" },
    config: { file: "/home/a/.config/rotta/config.json", exists: true },
    server: {
      status: "ok",
      url: "https://rotta.example.com/mcp",
      source: "config",
      answers: true,
      version: "2026.12.3",
      detail: "it answers",
    },
    sign_in: {
      status: "ok",
      needed: true,
      user: "alice@example.com",
      expires_at: "2026-12-07T10:00:00.000Z",
      renews: true,
      detail: "the server takes it",
    },
    project: {
      status: "problem",
      name: "nowhere",
      source: "origin",
      on_server: false,
      detail: "from the origin remote; the server has no project by that name",
      fix: "ask an agent to create it",
    },
    relay: { status: "ok", command: "/bin/rotta", detail: "/bin/rotta" },
    integrations: [
      {
        name: "claude-code",
        title: "Claude Code",
        agent_installed: true,
        status: "ok",
        detail: "rotta@rotta 2026.12.3",
      },
      { name: "pi", title: "pi", agent_installed: false, status: "none", detail: "no pi on PATH" },
    ],
    ok: false,
  };

  it("shows a line per check, with a problem's fix under it", () => {
    assert.strictEqual(
      statusText(report, plain),
      [
        "rotta 2026.12.3",
        "Config: /home/a/.config/rotta/config.json",
        "",
        "✓ Server       https://rotta.example.com/mcp, version 2026.12.3",
        "✓ Sign-in      signed in as alice@example.com; the relay renews it after 2026-12-07 10:00:00Z",
        "✗ Project      nowhere, from the origin remote; the server has no project by that name",
        "               Fix: ask an agent to create it",
        "✓ Relay        /bin/rotta",
        "",
        "✓ Claude Code  rotta@rotta 2026.12.3",
        "– pi           not installed",
      ].join("\n"),
    );
  });

  it("marks what it couldn't check, and a server that doesn't answer", () => {
    const text = statusText(
      {
        ...report,
        server: {
          status: "problem",
          url: "http://127.0.0.1:8787/mcp",
          source: "ROTTA_MCP_URL",
          answers: false,
          detail: "it doesn't answer: fetch failed (ECONNREFUSED)",
          fix: "check that the server is running",
        },
        sign_in: { status: "ok", needed: false, detail: "a loopback server needs none" },
        project: {
          status: "unknown",
          name: "rotta",
          source: "origin",
          detail: "from the origin remote; the server couldn't be asked",
        },
      },
      plain,
    );
    assert.include(
      text,
      "✗ Server       http://127.0.0.1:8787/mcp (from ROTTA_MCP_URL): it doesn't answer: fetch failed (ECONNREFUSED)\n               Fix: check that the server is running",
    );
    assert.include(text, "✓ Sign-in      none needed on loopback\n");
    assert.include(
      text,
      "? Project      rotta, from the origin remote; the server couldn't be asked",
    );
  });
});

describe("rotta status, as a process", () => {
  it("prints the report as JSON with --json, and text without", async () => {
    const s = await scratchHome();
    await s.writeConfig({ url: "http://127.0.0.1:1/mcp" });
    const env = { ...s.env, PATH: "/usr/bin:/bin" };
    const json = await runCli(["status", "--json", s.home], { env });
    assert.strictEqual(json.code, 0, json.stderr);
    const report = JSON.parse(json.stdout) as StatusReport;
    assert.include(report.server, { status: "problem", answers: false });
    assert.deepStrictEqual(
      report.integrations.map((check) => [check.name, check.status]),
      [
        ["claude-code", "none"],
        ["codex", "none"],
        ["pi", "none"],
        ["antigravity", "none"],
      ],
    );
    const text = await runCli(["status", "--no-json", s.home], { env });
    assert.strictEqual(text.code, 0, text.stderr);
    assert.match(text.stdout, /^rotta dev /);
    assert.include(text.stdout, "✗ Server       http://127.0.0.1:1/mcp: it doesn't answer");
  });
});
