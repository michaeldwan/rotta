// What the prime text says, checked against the code it describes: the
// instructions fit what Claude Code keeps, the header names every tool, the
// reference names every frontier reason, and nothing teaches a retired status
// or the Go CLI's input syntax.
import { assert, describe, it } from "@effect/vitest";
import { frontierReasonTypes, type ConfigFile } from "@things/core";
import { Result } from "effect";
import {
  renderInstructions,
  renderNoProject,
  renderTopic,
  ThingsToolkit,
  topics,
} from "../src/index.ts";
import { everyHarness, primeText } from "./primeText.ts";

// Claude Code keeps the first 2,048 characters of a server's instructions,
// counted as JavaScript counts a string's length.
const claudeCodeInstructionsLimit = 2048;

describe("the MCP instructions", () => {
  it("fit Claude Code's limit for a new project named like GitHub's longest owner/repo", () => {
    const instructions = renderInstructions(primeText, {
      project: `${"o".repeat(39)}/${"p".repeat(100)}`,
      isNew: true,
    });
    assert.isAtMost(instructions.length, claudeCodeInstructionsLimit);
    assert.isAtMost(renderNoProject(primeText).length, claudeCodeInstructionsLimit);
  });

  it("name every tool the server serves", () => {
    const instructions = renderInstructions(primeText, { project: "things", isNew: false });
    const names = Object.keys(ThingsToolkit.tools);
    assert.include(names, "prime");
    for (const name of names) assert.include(instructions, `\`${name}\``, name);
  });
});

describe("the reference topic", () => {
  it("names every frontier reason the derivation emits", () => {
    const reference = primeText["reference.md"]!;
    for (const reason of frontierReasonTypes) assert.include(reference, reason, reason);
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

  // operating documents the CLI's own commands, which have no tool, so only
  // the input syntax no MCP call takes is checked there.
  it("renders none of the CLI's input syntax", () => {
    const check = (name: string, text: string, strict: boolean) => {
      for (const forbidden of ["--body", "@file", "@path", "@-"]) {
        assert.notInclude(text, forbidden, name);
      }
      if (strict) {
        assert.notMatch(text, /--[a-z]/, `${name} names a CLI flag`);
        assert.notMatch(text, /`things [a-z]/, `${name} names a CLI command`);
      }
    };
    check("instructions", renderInstructions(primeText, { project: "things", isNew: false }), true);
    check("no project", renderNoProject(primeText), true);

    const configured: ConfigFile = {
      models: { standard: "some-model" },
      hooks: { after_task: "run the review", after_run: "run the review" },
    };
    for (const topic of topics) {
      for (const harness of everyHarness) {
        for (const config of [{}, configured]) {
          const rendered = renderTopic(primeText, topic, harness, config);
          assert.isTrue(Result.isSuccess(rendered), `${topic}/${harness}`);
          if (Result.isSuccess(rendered)) {
            check(`${topic}/${harness}`, rendered.success, topic !== "operating");
          }
        }
      }
    }
  });
});
