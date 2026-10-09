// Prime rendered from the install's config: the models and hooks a topic
// fills in, the harness fragments, and the config the execution topics refuse.
import { assert, describe, it } from "@effect/vitest";
import type { ConfigFile } from "@things/core";
import { Result } from "effect";
import Mustache from "mustache";
import { harnessFor, renderTopic, topics, type Harness } from "../src/index.ts";
import { everyHarness, primeText } from "./primeText.ts";

const render = (topic: string, harness: Harness | undefined, config: ConfigFile = {}): string => {
  const rendered = renderTopic(primeText, topic, harness, config);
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
        hooks: {
          after_task: "review task & fix <findings>",
          after_run: "review run & fix <findings>",
        },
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
            }) + (topic === "operating" ? "" : primeText["partials/footer.md"]!);
          const actual = render(topic, harness, fixture.config);
          assert.strictEqual(actual, expected, name);
          assert.notInclude(actual, "{{", name);
        }
      }
    });
  }
});

describe("harnessFor", () => {
  it("names the harness of the client's agent, Codex's codex-mcp-client as codex", () => {
    assert.strictEqual(harnessFor("claude-code"), "claude-code");
    assert.strictEqual(harnessFor("codex-mcp-client"), "codex");
    assert.strictEqual(harnessFor("pi"), "pi");
    assert.strictEqual(harnessFor("unrecognized-client"), undefined);
    assert.strictEqual(harnessFor(undefined), undefined);
  });
});

describe("the executing topic", () => {
  it("adds only the requesting harness's fragment", () => {
    const piMarker = "Pi: extension subagents are transport only";
    const claudeCodeMarker = "Workflow tool";

    const pi = render("executing", "pi");
    assert.include(pi, piMarker);
    assert.notInclude(pi, claudeCodeMarker);

    const claudeCode = render("executing", "claude-code");
    assert.include(claudeCode, claudeCodeMarker);
    assert.notInclude(claudeCode, piMarker);

    const neutral = render("executing", undefined);
    assert.notInclude(neutral, piMarker);
    assert.notInclude(neutral, claudeCodeMarker);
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
      assert.notInclude(out, "things prime", harness);
    }
  });
});

describe("the after_task and after_run hooks", () => {
  it("render the harness's prompts over the global ones", () => {
    const config: ConfigFile = {
      hooks: { after_task: "run the global task review", after_run: "run the global run review" },
      harness: {
        pi: { hooks: { after_task: "run the pi task review", after_run: "run the pi run review" } },
      },
    };
    const implementing = render("implementing", "pi", config);
    assert.include(
      implementing,
      "<after_task_prompt>\n     run the pi task review\n     </after_task_prompt>",
    );
    assert.notInclude(implementing, "run the global task review");

    const executing = render("executing", "pi", config);
    assert.include(executing, "### after_run");
    assert.include(executing, "<after_run_prompt>\nrun the pi run review\n</after_run_prompt>");
    assert.notInclude(executing, "run the global run review");
  });

  it("render nothing when unset or emptied by the harness, keeping the checks and goal verification", () => {
    const config: ConfigFile = {
      hooks: { after_task: "run the global task review", after_run: "run the global run review" },
      harness: { pi: { hooks: { after_task: "", after_run: "" } } },
    };
    for (const [harness, from] of [
      ["pi", config],
      ["claude-code", {}],
    ] as const) {
      const implementing = render("implementing", harness, from);
      assert.notInclude(implementing, "run the global task review", harness);
      assert.notInclude(implementing, "after_task", harness);

      const executing = render("executing", harness, from);
      assert.include(executing, "### Checks", harness);
      assert.include(executing, "### Goal verification", harness);
      assert.notInclude(executing, "run the global run review", harness);
      assert.notInclude(executing, "after_run", harness);
      assert.notInclude(executing, "after_task", harness);
    }
  });

  it("render a prompt verbatim: multi-line, unescaped, indented in implementing", () => {
    const prompt =
      'Run `/code-review deep`.\n\nAddress "every" finding & <all>:\n  - blocking first';
    const config: ConfigFile = { hooks: { after_task: prompt, after_run: prompt } };

    const implementing = render("implementing", "pi", config);
    assert.include(
      implementing,
      "     <after_task_prompt>\n" +
        "     Run `/code-review deep`.\n" +
        "     \n" +
        '     Address "every" finding & <all>:\n' +
        "       - blocking first\n" +
        "     </after_task_prompt>\n",
    );

    const executing = render("executing", "pi", config);
    assert.include(executing, `\n<after_run_prompt>\n${prompt}\n</after_run_prompt>\n`);
    assert.strictEqual(count(executing, "<after_run_prompt>"), 1);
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
    assert.include(refused?.message, "claude-code, codex, pi");
  });

  it("includes an override named for Codex's client rather than its harness", () => {
    const refused = refusal("executing", { harness: { "codex-mcp-client": {} } });
    assert.include(refused?.message, 'unsupported harness override "codex-mcp-client"');
  });
});
