// Prime over MCP: the instructions a project's server carries, and the topics
// the `prime` tool and the procedure prompts return. The text is the Mustache
// source in the repo's `prime/` directory, which a host loads and provides as
// `PrimeText` (the Worker bundles them).
import { agentOfClient, Hooks, Inputs, type ConfigFile, type Models } from "@rotta/core";
import { Context, Result, Schema } from "effect";
import Mustache from "mustache";

/** The topics the `prime` tool and the prompts serve, in the order errors name them. */
export const topics = Inputs.primeTopics;
export type Topic = (typeof topics)[number];

/**
 * The harnesses a topic can be tailored for, named as `agentOfClient` names
 * their MCP clients. Any other client renders the harness-neutral text.
 */
export const harnesses = ["claude-code", "codex", "pi", "antigravity"] as const;
export type Harness = (typeof harnesses)[number];

/**
 * The prime source files, keyed by their path under `prime/`: `header.md`,
 * `<topic>.md`, the optional `<topic>.<harness>.md` fragments, and
 * `partials/<name>.md`.
 */
export class PrimeText extends Context.Service<PrimeText, Readonly<Record<string, string>>>()(
  "@rotta/server/PrimeText",
) {}

/** A refused prime request: an unknown topic or a config prime can't render. */
export interface PrimeError {
  readonly field: string;
  readonly message: string;
}

export const isTopic = (topic: string): topic is Topic =>
  (topics as ReadonlyArray<string>).includes(topic);

const isHarness = (name: string): name is Harness =>
  (harnesses as ReadonlyArray<string>).includes(name);

/** The harness a request renders for, from its `clientInfo` name. */
export const harnessFor = (clientName: string | undefined): Harness | undefined => {
  const agent = agentOfClient(clientName);
  return agent !== undefined && isHarness(agent) ? agent : undefined;
};

const writer = new Mustache.Writer();
// The output is plain text an agent reads; HTML escaping would mangle it.
const renderOptions = { escape: (value: unknown) => String(value) };

const file = (text: PrimeText["Service"], path: string): string => {
  const content = text[path];
  if (content === undefined) throw new Error(`prime: missing ${path}`);
  return content;
};

const partials = (text: PrimeText["Service"]) => (name: string) =>
  file(text, `partials/${name}.md`);

const fill = (text: PrimeText["Service"], template: string, view: object): string =>
  writer.render(template, view, partials(text), renderOptions);

/** The heading of the instructions' context block, which a relay replaces with its own. */
export const contextHeading = "## Current context";

/**
 * The instructions an MCP server carries: the header, then a context block
 * naming the project the request's `X-Rotta-Project` header chose, marked
 * `(unknown)` when the server has no such project. They don't name the caller, since one
 * server answers every client of the project.
 */
export const renderInstructions = (
  text: PrimeText["Service"],
  context: { readonly project: string; readonly unknown?: boolean },
): string =>
  `${fill(text, file(text, "header.md"), {})}\n${contextHeading}\n\n` +
  `  project: ${context.project}${context.unknown === true ? " (unknown)" : ""}\n`;

/**
 * The instructions for a session that names no project: the header, then a
 * context block that says how to choose one.
 */
export const renderNoProject = (text: PrimeText["Service"]): string =>
  `${fill(text, file(text, "header.md"), {})}\n${contextHeading}\n\n` +
  fill(text, file(text, "partials/no-project.md"), {});

/** The request header a relay sends the hooks it resolved for the session in. */
export const hooksHeader = "x-rotta-hooks";

const decodeHooks = Schema.decodeUnknownResult(Schema.fromJsonString(Hooks));

/**
 * The hooks an `X-Rotta-Hooks` header carries: a JSON object with
 * `after_task` and `after_run` strings, each optional, and other keys
 * ignored. No header, or a blank one, is no hooks. A header value is ASCII,
 * so a sender escapes other characters (`\u2014`), as JSON allows.
 */
export const parseHooks = (header: string | undefined): Result.Result<Hooks, PrimeError> => {
  if (header === undefined || header.trim() === "") return Result.succeed({});
  const decoded = decodeHooks(header);
  return Result.isSuccess(decoded)
    ? Result.succeed(decoded.success)
    : Result.fail({
        field: "X-Rotta-Hooks",
        message: `must be a JSON object of after_task and after_run strings: ${decoded.failure.message}`,
      });
};

/**
 * Renders a topic for a harness with the models the config resolves for it
 * and the hooks the session resolved: the base `<topic>.md`, the harness's
 * fragment when one exists, and the footer saying how to call an operation.
 */
export const renderTopic = (
  text: PrimeText["Service"],
  topic: string,
  harness: Harness | undefined,
  config: ConfigFile,
  hooks: Hooks = {},
): Result.Result<string, PrimeError> => {
  if (!isTopic(topic)) {
    return Result.fail({
      field: "topic",
      message: `no procedure topic ${JSON.stringify(topic)} (known: ${topics.join(", ")})`,
    });
  }
  let view: object = {};
  if (topic === "planning") {
    view = planningView(harness);
  } else if (topic === "implementing" || topic === "executing") {
    const refused = validateConfig(config);
    if (refused !== undefined) return Result.fail(refused);
    const { models } = resolveConfig(config, harness);
    view = topic === "implementing" ? implementingView(hooks) : executingView({ models, hooks });
  }
  const fragment = harness === undefined ? undefined : text[`${topic}.${harness}.md`];
  const body = fill(text, file(text, `${topic}.md`) + (fragment ?? ""), view);
  return Result.succeed(body + file(text, "partials/footer.md"));
};

// Planning names the tool a proposal is put through. Claude Code and
// Antigravity each have one that can be named outright; pi's comes from an
// extension, if any.
const questionTools: Partial<Record<Harness, string>> = {
  "claude-code": "the `AskUserQuestion` tool",
  antigravity: "the `ask_question` tool",
};

const planningView = (harness: Harness | undefined) => ({
  questionTool:
    (harness === undefined ? undefined : questionTools[harness]) ??
    "your harness's structured-question tool",
  questionToolNote:
    harness === "pi"
      ? " On pi that tool comes from an extension, so what this session has\n" +
        "depends on which ones it loaded — look before you assume you have none."
      : "",
});

const isSet = (value: string | undefined): value is string => value !== undefined && value !== "";

// A configured hook prompt, verbatim, in a named tag pair so the procedure
// around it reads where the prompt ends. Every line gets the indent, so the
// block can sit inside a list item. Empty when unset, which the topic reads as
// "no hook".
const renderPrompt = (name: string, prompt: string | undefined, indent: string): string =>
  isSet(prompt)
    ? `${indent}<${name}_prompt>\n${indent}${prompt.replaceAll("\n", `\n${indent}`)}\n${indent}</${name}_prompt>`
    : "";

const renderModel = (model: string | undefined): string => (isSet(model) ? `\`${model}\`` : "");

const implementingView = (hooks: Hooks) => ({
  afterTask: renderPrompt("after_task", hooks.after_task, "     "),
});

const executingView = (resolved: { readonly models: Models; readonly hooks: Hooks }) => {
  const smallModel = renderModel(resolved.models.small);
  const standardModel = renderModel(resolved.models.standard);
  const largeModel = renderModel(resolved.models.large);
  return {
    smallModel,
    standardModel,
    largeModel,
    anyModel: smallModel !== "" || standardModel !== "" || largeModel !== "",
    afterTask: isSet(resolved.hooks.after_task),
    afterRun: renderPrompt("after_run", resolved.hooks.after_run, ""),
    implementingCommand: "the `implementing` topic from the `prime` tool",
  };
};

/** The config's models with the harness's overrides applied. */
export const resolveConfig = (config: ConfigFile, harness: Harness | undefined) => {
  const override = harness === undefined ? undefined : config.harness?.[harness];
  return { models: { ...config.models, ...override?.models } };
};

// Refuses a config the execution topics can't render: an override for a
// harness prime doesn't know, or a model id spanning lines.
const validateConfig = (config: ConfigFile): PrimeError | undefined => {
  const unknown = Object.keys(config.harness ?? {})
    .filter((name) => !isHarness(name))
    .toSorted();
  if (unknown.length > 0) {
    return {
      field: "config.harness",
      message: `unsupported harness override ${JSON.stringify(unknown[0])} (known: ${harnesses.join(", ")})`,
    };
  }
  const models: Array<[string, Models | undefined]> = [["models", config.models]];
  for (const [name, override] of Object.entries(config.harness ?? {})) {
    models.push([`harness.${name}.models`, override.models]);
  }
  for (const [prefix, tiers] of models) {
    for (const tier of ["small", "standard", "large"] as const) {
      if (/[\r\n]/.test(tiers?.[tier] ?? "")) {
        return { field: `config.${prefix}.${tier}`, message: "model IDs must fit on one line" };
      }
    }
  }
  return undefined;
};
