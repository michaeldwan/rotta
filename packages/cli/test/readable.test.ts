// The readable text the commands print for a person (readable.ts), from
// results as they print them with --json.
import { assert, describe, it } from "vitest";
import type { HarnessReport, SetupReport } from "../src/setup.ts";
import { textStyle } from "../src/output.ts";
import {
  configText,
  loginText,
  logoutText,
  pullText,
  pushText,
  setupText,
  uninstallText,
} from "../src/readable.ts";

const plain = textStyle(false);

const claudeCode = (steps: NonNullable<HarnessReport["steps"]>): HarnessReport => ({
  name: "claude-code",
  title: "Claude Code",
  detected: { installed: true, detail: "/bin/claude" },
  steps,
});

const report = (overrides: Partial<SetupReport>): SetupReport => ({
  config: "/home/a/.config/rotta/config.json",
  url: { value: "http://127.0.0.1:8787/mcp", changed: false },
  sign_in: { status: "not_needed", server: "http://127.0.0.1:8787" },
  relay: { command: "/home/a/.local/share/rotta/bin/rotta", changed: false },
  source: { kind: "published" },
  harnesses: [],
  ok: true,
  ...overrides,
});

describe("setup's readable report", () => {
  it("says what it connected to, a line per agent, and what to do next", () => {
    const text = setupText(
      report({
        harnesses: [
          claudeCode({
            register: {
              status: "changed",
              detail: "installed rotta@rotta; restart running Claude Code sessions",
              summary: "installed rotta@rotta",
            },
            skills: { status: "skipped", detail: "the plugin carries them" },
          }),
          {
            name: "codex",
            title: "Codex",
            detected: { installed: true, detail: "/bin/codex" },
            steps: {
              register: {
                status: "changed",
                detail: "registered…",
                summary: "registered the relay",
              },
              skills: { status: "changed", detail: "…", summary: "installed rotta@rotta" },
              version: { status: "unchanged", detail: "rotta@rotta 2026.12.3 matches this CLI" },
            },
            version: { installed: "2026.12.3", expected: "2026.12.3" },
          },
          {
            name: "pi",
            title: "pi",
            detected: { installed: false, reason: "no pi on PATH" },
          },
        ],
      }),
      plain,
    );
    assert.strictEqual(
      text,
      [
        "Connected to http://127.0.0.1:8787 (no sign-in needed on loopback)",
        "",
        "✓ Claude Code  installed rotta@rotta",
        "✓ Codex        registered the relay, installed rotta@rotta",
        "– pi           not installed",
        "",
        "Next: restart Claude Code and start a new Codex thread. Then, in a repo, run /rotta:plan in Claude Code or $rotta:plan in Codex.",
      ].join("\n"),
    );
  });

  it("puts a failed step's detail and fix in place of the ✓", () => {
    const text = setupText(
      report({
        ok: false,
        relay: {
          command: "/home/a/.local/share/rotta/bin/rotta",
          changed: false,
          not_recorded: "the rotta integration for Claude Code isn't on this CLI's version",
        },
        harnesses: [
          claudeCode({
            register: { status: "unchanged", detail: "current" },
            skills: { status: "skipped", detail: "the plugin carries them" },
            version: {
              status: "failed",
              detail: "rotta@rotta is 2026.12.2, and this CLI is 2026.12.3",
              fix: "run `rotta setup` again once the marketplace has 2026.12.3",
            },
          }),
        ],
      }),
      plain,
    );
    assert.include(
      text,
      "✗ Claude Code  rotta@rotta is 2026.12.2, and this CLI is 2026.12.3\n" +
        "               Fix: run `rotta setup` again once the marketplace has 2026.12.3",
    );
    assert.include(text, "✗ The rotta integration for Claude Code isn't on this CLI's version");
    assert.notInclude(text, "✓");
    assert.match(text, /Fix the problems above, then run `rotta setup` again\.$/);
  });

  it("gives a failed sign-in's reason and fix", () => {
    const text = setupText(
      report({
        ok: false,
        sign_in: {
          status: "failed",
          server: "https://rotta.example.com",
          reason: "sign-in failed: the browser closed",
          fix: "run `rotta login https://rotta.example.com` to try again",
        },
      }),
      plain,
    );
    assert.include(
      text,
      "✗ Couldn't sign in to https://rotta.example.com: sign-in failed: the browser closed\n" +
        "  Fix: run `rotta login https://rotta.example.com` to try again",
    );
  });

  it("marks a harness named but not installed as the failure", () => {
    const text = setupText(
      report({
        ok: false,
        harnesses: [
          { name: "pi", title: "pi", detected: { installed: false, reason: "no pi on PATH" } },
        ],
        note: "none of the named harnesses is installed",
      }),
      plain,
    );
    assert.include(text, "✗ pi  not installed");
    assert.include(text, "None of the named harnesses is installed");
  });

  it("shows the generic MCP server entry to paste into a client's config", () => {
    const entry = {
      mcpServers: {
        rotta: {
          type: "stdio",
          command: "/home/a/.local/share/rotta/bin/rotta",
          args: ["mcp", "--harness", "generic"],
        },
      },
    };
    const text = setupText(
      report({
        harnesses: [
          {
            name: "generic",
            title: "Other agent",
            detected: { installed: true, detail: "named" },
            steps: {
              register: { status: "manual", detail: "add `entry`", summary: "add it", entry },
              skills: { status: "changed", detail: "wrote", summary: "installed the skills" },
            },
          },
        ],
      }),
      plain,
    );
    assert.include(text, "✓ Other agent  add it, installed the skills");
    assert.include(text, `  ${JSON.stringify(entry, null, 2).replaceAll("\n", "\n  ")}`);
    assert.include(
      text,
      "Next: restart your agent, then run the rotta-plan skill or planning prompt in a repo.",
    );
  });

  it("says when everything was already set up", () => {
    const text = setupText(
      report({
        harnesses: [
          claudeCode({
            register: { status: "unchanged", detail: "current" },
            version: { status: "unchanged", detail: "matches" },
          }),
        ],
      }),
      plain,
    );
    assert.include(text, "✓ Claude Code  up to date\n\nNext: run /rotta:plan in a repo.");
  });
});

describe("uninstall's readable report", () => {
  const codex: HarnessReport = {
    name: "codex",
    title: "Codex",
    detected: { installed: true, detail: "/bin/codex" },
    steps: { remove: { status: "unchanged", detail: "no rotta server" } },
  };
  const uninstalled = claudeCode({
    remove: {
      status: "changed",
      detail: "uninstalled rotta@rotta; restart running Claude Code sessions",
      summary: "uninstalled rotta@rotta",
    },
  });

  it("says which agents it took rotta out of, and that the rest stays", () => {
    assert.strictEqual(
      uninstallText({ scope: "agents", harnesses: [uninstalled, codex], ok: true }, plain),
      [
        "Took rotta out of these agents. The config file, sign-ins and binary stay:",
        "",
        "✓ Claude Code  uninstalled rotta@rotta",
        "✓ Codex        nothing to remove",
      ].join("\n"),
    );
  });

  it("lists what it removed from the machine, and the command for a CLI it left", () => {
    const text = uninstallText(
      {
        scope: "machine",
        harnesses: [
          uninstalled,
          { name: "pi", title: "pi", detected: { installed: false, reason: "no pi on PATH" } },
        ],
        removed: [
          { what: "sign-ins", path: "/home/a/.config/rotta/credentials.json" },
          { what: "binary", path: "/home/a/.local/share/rotta/bin/rotta" },
        ],
        cli_left: {
          path: "/usr/lib/node_modules/rotta/node_modules/@michaeldwan/rotta-linux-x64/bin/rotta",
          installed_by: "npm",
          command: "npm uninstall -g rotta",
        },
        ok: true,
      },
      plain,
    );
    assert.strictEqual(
      text,
      [
        "Took rotta out of this machine's agents:",
        "",
        "✓ Claude Code  uninstalled rotta@rotta",
        "– pi           not installed",
        "",
        "Removed:",
        "  the sign-ins            /home/a/.config/rotta/credentials.json",
        "  the rotta binary        /home/a/.local/share/rotta/bin/rotta",
        "",
        "The rotta CLI that npm installed is left, at /usr/lib/node_modules/rotta/node_modules/@michaeldwan/rotta-linux-x64/bin/rotta. Remove it with:",
        "",
        "  npm uninstall -g rotta",
      ].join("\n"),
    );
  });

  it("says when there was nothing to remove, and when a failure left the files", () => {
    assert.include(
      uninstallText({ scope: "machine", harnesses: [], removed: [], ok: true }, plain),
      "No config file, sign-ins or binary to remove.",
    );
    const failed = uninstallText(
      {
        scope: "machine",
        harnesses: [claudeCode({ remove: { status: "failed", detail: "claude refused" } })],
        note: "rotta is still in Claude Code, so the config file, sign-ins and binary stay",
        ok: false,
      },
      plain,
    );
    assert.include(failed, "✗ Claude Code  claude refused");
    assert.include(
      failed,
      "Rotta is still in Claude Code, so the config file, sign-ins and binary stay.",
    );
    assert.include(failed, "run `rotta uninstall` again");
    assert.notInclude(failed, "Removed:");
  });
});

describe("the other commands' readable output", () => {
  it("says what config set and unset changed", () => {
    const file = "/home/a/.config/rotta/config.json";
    assert.strictEqual(
      configText({ file, at: "url", value: "https://a/mcp", changed: true }),
      `Set url to "https://a/mcp" in ${file}`,
    );
    assert.strictEqual(
      configText({ file, at: "url", value: "https://a/mcp", changed: false }),
      `url is already "https://a/mcp" in ${file}`,
    );
    assert.strictEqual(
      configText({ file, at: "hooks.after_run", changed: true }),
      `Removed hooks.after_run from ${file}`,
    );
  });

  it("says who's signed in, and what logout forgot", () => {
    assert.include(
      loginText({
        server: "https://a",
        signed_in: true,
        file: "/c.json",
        expires_at: "2026-12-08T00:00:00.000Z",
        refreshable: true,
      }),
      "Signed in to https://a. The relay renews it before 2026-12-08T00:00:00.000Z",
    );
    assert.include(
      loginText({ server: "http://127.0.0.1:8787", signed_in: false, reason: "on loopback" }),
      "No sign-in needed",
    );
    assert.strictEqual(
      logoutText({ server: "https://a", removed: true }),
      "Forgot the sign-in for https://a",
    );
  });

  it("says what push and pull copied", () => {
    const rows = { things: 3, edges: 0, comments: 2 };
    assert.strictEqual(
      pushText({
        project: "web",
        server: "https://a",
        from: "web",
        snapshot: "/s/backups/web/1.db",
        rows,
        saved: "/s/backups/@hosted/web/2.db",
      }),
      [
        "Pushed web to https://a",
        "Rows: things 3, comments 2",
        "Sent the backup /s/backups/web/1.db",
        "Saved the rows it replaced in /s/backups/@hosted/web/2.db. To put them back, push that file with --snapshot and --replace",
      ].join("\n"),
    );
    assert.strictEqual(
      pullText({
        project: "web",
        server: "https://a",
        from: "acme/web",
        database: "/s/projects/web.db",
        created: true,
        rows,
      }),
      "Pulled acme/web from https://a into the new local project web, /s/projects/web.db\nRows: things 3, comments 2",
    );
  });
});
