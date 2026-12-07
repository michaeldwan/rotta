// Prime rendered from the install's config and the session's hooks: the
// models and hooks a topic fills in, the harness fragments, and the config
// and hooks the execution topics refuse.
import { assert, describe, it } from "@effect/vitest";
import type { ConfigFile, Hooks } from "@rotta/core";
import { Result } from "effect";
import Mustache from "mustache";
import { harnessFor, parseHooks, renderTopic, topics, type Harness } from "../src/index.ts";
import { everyHarness, primeText } from "./primeText.ts";

const render = (
  topic: string,
  harness: Harness | undefined,
  config: ConfigFile = {},
  hooks: Hooks = {},
): string => {
  const rendered = renderTopic(primeText, topic, harness, config, hooks);
  if (Result.isFailure(rendered)) {
    throw new Error(`${topic} refused: ${JSON.stringify(rendered.failure)}`);
  }
  return rendered.success;
};

const count = (text: string, part: string) => text.split(part).length - 1;

describe("topic rendering", () => {
  // Compare assembly against the source templates, not a snapshot of procedure
  // prose. Existing value tests below check config resolution and substitutions.
  const cases = [
    {
      name: "unset",
      config: {},
      hooks: {},
      implementing: { afterTask: "" },
      executing: {
        anyModel: false,
        smallModel: "",
        standardModel: "",
        largeModel: "",
        afterTask: false,
        afterRun: "",
      },
    },
    {
      name: "configured",
      config: {
        models: { small: "small-model", standard: "standard-model", large: "large-model" },
      },
      hooks: {
        after_task: "review task & fix <findings>",
        after_run: "review run & fix <findings>",
      },
      implementing: {
        afterTask:
          "     <after_task_prompt>\n     review task & fix <findings>\n     </after_task_prompt>",
      },
      executing: {
        anyModel: true,
        smallModel: "`small-model`",
        standardModel: "`standard-model`",
        largeModel: "`large-model`",
        afterTask: true,
        afterRun: "<after_run_prompt>\nreview run & fix <findings>\n</after_run_prompt>",
      },
    },
  ] satisfies Array<{
    name: string;
    config: ConfigFile;
    hooks: Hooks;
    implementing: object;
    executing: object;
  }>;

  for (const fixture of cases) {
    it(`renders only the base, substitutions, partials, requesting harness's fragment, and footer (${fixture.name})`, () => {
      const partials = Object.fromEntries(
        Object.entries(primeText)
          .filter(([path]) => path.startsWith("partials/"))
          .map(([path, content]) => [path.slice("partials/".length, -3), content]),
      );
      for (const topic of topics) {
        for (const harness of everyHarness) {
          const name = `${topic}/${harness ?? "neutral"}/${fixture.name}`;
          const view =
            topic === "planning"
              ? {
                  questionTool:
                    harness === "claude-code"
                      ? "the `AskUserQuestion` tool"
                      : harness === "antigravity"
                        ? "the `ask_question` tool"
                        : "your harness's structured-question tool",
                  questionToolNote:
                    harness === "pi"
                      ? " On pi that tool comes from an extension, so what this session has\n" +
                        "depends on which ones it loaded — look before you assume you have none."
                      : "",
                }
              : topic === "implementing"
                ? fixture.implementing
                : topic === "executing"
                  ? {
                      ...fixture.executing,
                      implementingCommand: "the `implementing` topic from the `prime` tool",
                    }
                  : {};
          const base = primeText[`${topic}.md`]!;
          const fragment = harness === undefined ? "" : (primeText[`${topic}.${harness}.md`] ?? "");
          const expected =
            Mustache.render(base + fragment, view, partials, {
              escape: (value: unknown) => String(value),
            }) + primeText["partials/footer.md"]!;
          const actual = render(topic, harness, fixture.config, fixture.hooks);
          assert.strictEqual(actual, expected, name);
          assert.notInclude(actual, "{{", name);
        }
      }
    });
  }
});

describe("harnessFor", () => {
  it("names the harness of the client's agent, mapping Codex's and Antigravity's client names", () => {
    assert.strictEqual(harnessFor("claude-code"), "claude-code");
    assert.strictEqual(harnessFor("codex-mcp-client"), "codex");
    assert.strictEqual(harnessFor("pi"), "pi");
    assert.strictEqual(harnessFor("antigravity-client"), "antigravity");
    assert.strictEqual(harnessFor("antigravity"), "antigravity");
    assert.strictEqual(harnessFor("unrecognized-client"), undefined);
    assert.strictEqual(harnessFor(undefined), undefined);
  });
});

describe("the executing topic", () => {
  it("adds only the requesting harness's fragment", () => {
    const piMarker = "Pi: extension subagents are transport only";
    const claudeCodeMarker = "Workflow tool";
    const antigravityMarker = "Antigravity: subagents and workflows";

    const pi = render("executing", "pi");
    assert.include(pi, piMarker);
    assert.notInclude(pi, claudeCodeMarker);
    assert.notInclude(pi, antigravityMarker);

    const claudeCode = render("executing", "claude-code");
    assert.include(claudeCode, claudeCodeMarker);
    assert.notInclude(claudeCode, piMarker);
    assert.notInclude(claudeCode, antigravityMarker);

    const antigravity = render("executing", "antigravity");
    assert.include(antigravity, antigravityMarker);
    assert.notInclude(antigravity, piMarker);
    assert.notInclude(antigravity, claudeCodeMarker);

    const neutral = render("executing", undefined);
    assert.notInclude(neutral, piMarker);
    assert.notInclude(neutral, claudeCodeMarker);
    assert.notInclude(neutral, antigravityMarker);
  });

  it("renders the models the harness resolves, an emptied tier as the session model", () => {
    const config: ConfigFile = {
      models: { small: "global-small", standard: "global-standard", large: "global-large" },
      harness: { pi: { models: { standard: "pi-standard", large: "" } } },
    };
    const out = render("executing", "pi", config);
    assert.include(
      out,
      "- small: `global-small`\n- standard: `pi-standard`\n- large: session model\n",
    );
    assert.notInclude(out, "global-standard");
    assert.notInclude(out, "global-large");
  });

  it("without models says to spawn on the session model, with no tier list", () => {
    for (const harness of everyHarness) {
      const out = render("executing", harness);
      assert.include(out, "Nothing is configured: spawn on your session model", harness);
      assert.notInclude(out, "- small:", harness);
    }
    // One configured tier renders the whole list, the others as the session model.
    const out = render("executing", "claude-code", { models: { large: "only-large" } });
    assert.include(
      out,
      "- small: session model\n- standard: session model\n- large: `only-large`\n",
    );
  });

  it("names the prime tool at every implementer handoff", () => {
    const handoff = "the `implementing` topic from the `prime` tool";
    const placeholders = count(primeText["executing.md"]!, "{{implementingCommand}}");
    assert.isAbove(placeholders, 0);
    for (const harness of everyHarness) {
      const out = render("executing", harness);
      assert.strictEqual(count(out, handoff), placeholders, harness);
      assert.notInclude(out, "rotta prime", harness);
    }
  });
});

describe("the after_task and after_run hooks", () => {
  it("render the session's prompts for every harness", () => {
    const hooks: Hooks = { after_task: "run the task review", after_run: "run the run review" };
    for (const harness of everyHarness) {
      const implementing = render("implementing", harness, {}, hooks);
      assert.include(
        implementing,
        "<after_task_prompt>\n     run the task review\n     </after_task_prompt>",
        harness,
      );
      const executing = render("executing", harness, {}, hooks);
      assert.include(executing, "### after_run", harness);
      assert.include(
        executing,
        "<after_run_prompt>\nrun the run review\n</after_run_prompt>",
        harness,
      );
    }
  });

  it("render nothing when unset or empty, keeping the checks and goal verification", () => {
    for (const hooks of [{}, { after_task: "", after_run: "" }] satisfies Array<Hooks>) {
      const implementing = render("implementing", "pi", {}, hooks);
      assert.notInclude(implementing, "after_task");

      const executing = render("executing", "pi", {}, hooks);
      assert.include(executing, "### Checks");
      assert.include(executing, "### Goal verification");
      assert.notInclude(executing, "after_run");
      assert.notInclude(executing, "after_task");
    }
  });

  it("render a prompt verbatim: multi-line, unescaped, indented in implementing", () => {
    const prompt =
      'Run `/code-review deep`.\n\nAddress "every" finding & <all>:\n  - blocking first';
    const hooks: Hooks = { after_task: prompt, after_run: prompt };

    const implementing = render("implementing", "pi", {}, hooks);
    assert.include(
      implementing,
      "     <after_task_prompt>\n" +
        "     Run `/code-review deep`.\n" +
        "     \n" +
        '     Address "every" finding & <all>:\n' +
        "       - blocking first\n" +
        "     </after_task_prompt>\n",
    );

    const executing = render("executing", "pi", {}, hooks);
    assert.include(executing, `\n<after_run_prompt>\n${prompt}\n</after_run_prompt>\n`);
    assert.strictEqual(count(executing, "<after_run_prompt>"), 1);
  });
});

describe("parseHooks", () => {
  it("reads no header, or a blank one, as no hooks", () => {
    for (const header of [undefined, "", "  "]) {
      assert.deepStrictEqual(parseHooks(header), Result.succeed({}));
    }
  });

  it("reads a JSON object's after_task and after_run, unescaping, and ignores other keys", () => {
    assert.deepStrictEqual(
      parseHooks(
        JSON.stringify({ after_task: "review\nthen fix", after_run: "", other: 1 }).replace(
          "then",
          "\\u2014 then",
        ),
      ),
      Result.succeed({ after_task: "review\n\u2014 then fix", after_run: "" }),
    );
  });

  it("refuses a header that isn't a JSON object of strings", () => {
    for (const header of ["not json", "[]", '{"after_task": 1}', '"text"']) {
      const parsed = parseHooks(header);
      assert.isTrue(Result.isFailure(parsed), header);
      if (Result.isFailure(parsed)) assert.strictEqual(parsed.failure.field, "X-Rotta-Hooks");
    }
  });
});

describe("a config prime can't render", () => {
  const refusal = (topic: string, config: ConfigFile) => {
    const rendered = renderTopic(primeText, topic, "pi", config);
    assert.isTrue(Result.isFailure(rendered), `${topic} renders a bad config`);
    return Result.isFailure(rendered) ? rendered.failure : undefined;
  };

  it("is refused by the topics that read it, and only those", () => {
    const config: ConfigFile = { models: { standard: "vendor/model\nsecond-row" } };
    for (const topic of topics) {
      if (topic === "implementing" || topic === "executing") {
        assert.deepStrictEqual(refusal(topic, config), {
          field: "config.models.standard",
          message: "model IDs must fit on one line",
        });
      } else {
        render(topic, "pi", config);
      }
    }
  });

  it("includes a multi-line model id in a harness override", () => {
    assert.deepStrictEqual(
      refusal("executing", { harness: { "claude-code": { models: { large: "a\r\nb" } } } }),
      {
        field: "config.harness.claude-code.models.large",
        message: "model IDs must fit on one line",
      },
    );
  });

  it("includes an override for a harness prime doesn't know", () => {
    const refused = refusal("executing", { harness: { p1: {} } });
    assert.strictEqual(refused?.field, "config.harness");
    assert.include(refused?.message, 'unsupported harness override "p1"');
    assert.include(refused?.message, "claude-code, codex, pi, antigravity");
  });

  it("includes an override named for a harness's MCP client rather than its harness", () => {
    const codex = refusal("executing", { harness: { "codex-mcp-client": {} } });
    assert.include(codex?.message, 'unsupported harness override "codex-mcp-client"');
    const antigravity = refusal("executing", { harness: { "antigravity-client": {} } });
    assert.include(antigravity?.message, 'unsupported harness override "antigravity-client"');
  });
});
