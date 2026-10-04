import { Effect, Exit } from "effect";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { assert, describe, it } from "vitest";
import { runCommand, summaryOutputLimit } from "../src/summaryCommand.ts";
import { freePort, spawnCli, tempDir, waitForServer } from "./processes.ts";

const node = process.execPath;

/** Runs a command, returning its output or its error's message. */
const outcome = async (
  command: readonly [string, ...Array<string>],
  input: string,
  timeout?: number,
) => {
  const exit = await Effect.runPromiseExit(
    runCommand(command, input, timeout === undefined ? {} : { timeout }),
  );
  return Exit.isSuccess(exit)
    ? { output: exit.value }
    : { error: String((exit.cause.reasons[0] as { error?: Error }).error?.message) };
};

describe("runCommand", () => {
  it("writes the input on stdin and returns stdout", async () => {
    const result = await outcome(
      [node, "-e", "process.stdin.pipe(process.stdout)", "--"],
      "a prompt\nof two lines",
    );
    assert.deepStrictEqual(result, { output: "a prompt\nof two lines" });
  });

  it("fails on a non-zero exit, with the end of stderr", async () => {
    const result = await outcome(
      [node, "-e", "console.error('Not logged in'); process.exit(3)"],
      "a prompt",
    );
    assert.include(result.error, "exited 3");
    assert.include(result.error, "Not logged in");
  });

  it("fails on a program that won't start", async () => {
    const result = await outcome(["/nonexistent/summarize"], "a prompt");
    assert.include(result.error, "/nonexistent/summarize");
    assert.include(result.error, "ENOENT");
  });

  it("fails and kills a command that runs past its timeout", async () => {
    const started = Date.now();
    const result = await outcome([node, "-e", "setTimeout(() => {}, 60_000)"], "", 200);
    assert.include(result.error, "ran past");
    assert.isBelow(Date.now() - started, 10_000);
  });

  it("kills the programs a wrapper started when it runs past its timeout", async () => {
    const dir = await tempDir("things-summary-command-");
    const pidFile = join(dir, "pid");
    const result = await outcome(
      ["/bin/sh", "-c", `sleep 60 & echo $! > ${pidFile}; wait`],
      "",
      1000,
    );
    assert.include(result.error, "ran past");
    const pid = Number(await readFile(pidFile, "utf8"));
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 50 && alive(); i++) await delay(20);
    assert.isFalse(alive(), `sleep ${pid} outlived the timeout`);
  });

  it("fails on a program spawn can't pass at all, without throwing", async () => {
    const result = await outcome([""], "a prompt");
    assert.include(result.error, "run ");
  });

  it("fails and kills a command that prints more than the limit", async () => {
    const started = Date.now();
    const result = await outcome(
      [node, "-e", "setInterval(() => process.stdout.write('x'.repeat(4096)), 1)"],
      "",
      30_000,
    );
    assert.include(result.error, `more than ${summaryOutputLimit}`);
    assert.isBelow(Date.now() - started, 10_000);
  });

  it("kills what a command left running once it exits, and returns its output", async () => {
    const dir = await tempDir("things-summary-command-");
    const pidFile = join(dir, "pid");
    const started = Date.now();
    // The program left running holds the command's stdout and stderr open.
    const result = await outcome(
      ["/bin/sh", "-c", `sleep 60 & echo $! > ${pidFile}; echo done`],
      "",
      30_000,
    );
    assert.deepStrictEqual(result, { output: "done\n" });
    assert.isBelow(Date.now() - started, 10_000);
    const pid = Number(await readFile(pidFile, "utf8"));
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 50 && alive(); i++) await delay(20);
    assert.isFalse(alive(), `sleep ${pid} outlived the command`);
  });

  it("runs the command in cwd", async () => {
    const dir = await tempDir("things-summary-command-");
    await Effect.runPromise(runCommand(["/bin/sh", "-c", "touch ran-here"], "", { cwd: dir }));
    assert.isTrue(existsSync(join(dir, "ran-here")));
  });

  it("succeeds when the command exits without reading its input", async () => {
    const result = await outcome([node, "-e", "console.log('done')"], "x".repeat(1 << 20));
    assert.deepStrictEqual(result, { output: "done\n" });
  });
});

describe("things serve with summaries.command", () => {
  it("summarizes things with a body through the command", async () => {
    const dir = await tempDir("things-summaries-");
    const script = join(dir, "summarize.mjs");
    await writeFile(
      script,
      `import { writeFileSync } from "node:fs";
writeFileSync("ran-here", "");
let input = "";
process.stdin.setEncoding("utf8").on("data", (chunk) => (input += chunk));
process.stdin.on("end", () => console.log("about " + input.match(/<title>(.*)<\\/title>/)[1]));
`,
    );
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({ summaries: { command: [node, script] } }),
    );
    const port = await freePort();
    const server = spawnCli(["serve", "--dir", dir], { env: { THINGS_WEB_PORT: String(port) } });
    await waitForServer(server, dir);
    // serve writes its lock before it logs what it serves.
    const announced = `generating summaries with ${node} ${script}`;
    for (let i = 0; i < 200 && !server.stderr().includes(announced); i++) await delay(25);
    assert.include(server.stderr(), announced);

    let rpc = 0;
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          "X-Things-Project": "demo",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "tools/call",
          "Mcp-Name": name,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: ++rpc,
          method: "tools/call",
          params: {
            name,
            arguments: args,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientInfo": { name: "summary-test", version: "1" },
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      });
      const { result } = (await response.json()) as {
        result: { structuredContent: { id: number } };
      };
      return result.structuredContent;
    };
    const plan = await call("create", {
      title: "the plan",
      type: "plan",
      body: "the body",
    });
    await call("create", { title: "a step", type: "task", parent: plan.id });

    const rows = () => {
      const db = new DatabaseSync(join(dir, "projects", "demo.db"), { readOnly: true });
      try {
        return db.prepare("SELECT thing_id, text, current FROM summary_state").all();
      } finally {
        db.close();
      }
    };
    for (let i = 0; i < 400 && rows().length === 0; i++) await delay(25);
    assert.deepStrictEqual(
      rows().map((row) => ({ ...row })),
      [{ thing_id: plan.id, text: "about the plan", current: 1 }],
    );
    assert.isTrue(existsSync(join(dir, "summary-command", "ran-here")));
  });
});
