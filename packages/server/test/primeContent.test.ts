// What the prime text says, checked against the code it describes: the
// instructions fit what Claude Code keeps, the header names every tool, the
// reference names every frontier reason, and nothing teaches a retired status
// or command-line input syntax.
import { assert, describe, it } from "@effect/vitest";
import { frontierReasonTypes, type ConfigFile, type Hooks } from "@rotta/core";
import { Result } from "effect";
import {
  renderInstructions,
  renderNoProject,
  renderTopic,
  RottaToolkit,
  harnesses,
  topics,
} from "../src/index.ts";
import { everyHarness, primeText } from "./primeText.ts";

// Claude Code keeps the first 2,048 characters of a server's instructions,
// counted as JavaScript counts a string's length.
const claudeCodeInstructionsLimit = 2048;

describe("the MCP instructions", () => {
  it("fit Claude Code's limit for an unknown project named like GitHub's longest owner/repo", () => {
    const instructions = renderInstructions(primeText, {
      project: `${"o".repeat(39)}/${"p".repeat(100)}`,
      unknown: true,
    });
    assert.isAtMost(instructions.length, claudeCodeInstructionsLimit);
    assert.isAtMost(renderNoProject(primeText).length, claudeCodeInstructionsLimit);
  });

  it("name every tool the server serves, with or without a project", () => {
    const names = Object.keys(RottaToolkit.tools);
    for (const tool of ["prime", "projects", "create_project"]) assert.include(names, tool);
    for (const instructions of [
      renderInstructions(primeText, { project: "things" }),
      renderNoProject(primeText),
    ]) {
      for (const name of names) assert.include(instructions, `\`${name}\``, name);
    }
  });
});

describe("the reference topic", () => {
  it("names every frontier reason the derivation emits", () => {
    const reference = primeText["reference.md"]!;
    for (const reason of frontierReasonTypes) assert.include(reference, reason, reason);
  });
});

describe("the prime topics", () => {
  it("keeps advertised topics, base files, and the header's topic index consistent", () => {
    const bases: string[] = [];
    for (const path of Object.keys(primeText)) {
      if (path.includes("/") || path === "header.md") continue;
      const [topic, harness, ...extra] = path.slice(0, -3).split(".");
      if (harness === undefined) {
        bases.push(topic!);
      } else {
        assert.isEmpty(extra, path);
        assert.include(topics, topic, path);
        assert.include(harnesses, harness, path);
      }
    }
    assert.sameMembers(bases, [...topics]);

    const index = primeText["header.md"]!.match(/## Procedures\n([\s\S]*?)(?=\n## |$)/)?.[1];
    assert.isString(index, "header.md has a procedure index");
    const indexed = [...index!.matchAll(/`([^`]+)`/g)]
      .map((match) => match[1]!)
      .filter((name) => name !== "prime");
    assert.sameMembers(indexed, [...topics]);
    assert.strictEqual(new Set(indexed).size, indexed.length, "no duplicate index entries");
    assert.strictEqual(new Set(topics).size, topics.length, "no duplicate advertised topics");
  });
});

describe("the prime text", () => {
  // planned and submitted match as whole words, so the `unplanned_child`
  // reason doesn't; observed is ordinary prose, so only as a status value.
  const retired = [/\bplanned\b/, /\bsubmitted\b/, /status["':= ]+observed\b/];

  it("names no retired status", () => {
    const files = Object.entries(primeText);
    assert.isAbove(files.length, topics.length);
    for (const [path, content] of files) {
      for (const status of retired) assert.notMatch(content, status, path);
    }
  });

  // The product is rotta; "thing" stays as the name of a record.
  it("names the product rotta, not things", () => {
    assert.match(primeText["header.md"]!, /^rotta tracks notes, tasks, and plans\./);
    const oldNames = [
      /X-Things-/i,
      /THINGS_[A-Z]/,
      /things\.project/,
      /mcp__(?:plugin_)?things/,
      /\/things[:-]/,
      /`things`/,
      /\bThings MCP\b/,
    ];
    for (const [path, content] of Object.entries(primeText)) {
      for (const name of oldNames) assert.notMatch(content, name, path);
    }
  });

  // `rotta identify` is the one command prime names: what an agent runs to
  // find its session's project.
  const identify = /`rotta identify`/g;

  it("renders none of the CLI's input syntax", () => {
    const check = (name: string, full: string) => {
      const text = full.replace(identify, "");
      for (const forbidden of ["--body", "@file", "@path", "@-"]) {
        assert.notInclude(text, forbidden, name);
      }
      assert.notMatch(text, /--[a-z]/, `${name} names a CLI flag`);
      assert.notMatch(text, /`(?:rotta|things) [a-z]/, `${name} names a CLI command`);
    };
    check("instructions", renderInstructions(primeText, { project: "things" }));
    check("no project", renderNoProject(primeText));

    const configured: ConfigFile = { models: { standard: "some-model" } };
    const hooks: Hooks = { after_task: "run the review", after_run: "run the review" };
    for (const topic of topics) {
      for (const harness of everyHarness) {
        for (const [config, set] of [
          [{}, {}],
          [configured, hooks],
        ] as const) {
          const rendered = renderTopic(primeText, topic, harness, config, set);
          assert.isTrue(Result.isSuccess(rendered), `${topic}/${harness}`);
          if (Result.isSuccess(rendered)) {
            check(`${topic}/${harness}`, rendered.success);
          }
        }
      }
    }
  });
});
