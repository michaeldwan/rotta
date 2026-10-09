// Prime over MCP: the instructions a project's server carries, and the topics
// the `prime` tool and the procedure prompts return. The text is the Mustache
// source in the repo's `prime/` directory, which a host loads and provides as
// `PrimeText` (the Node host reads the files from source and builds them into
// its bundle; a Workers host bundles them).
import { agentOfClient, Inputs, type ConfigFile, type Hooks, type Models } from "@things/core";
import { Context, Result } from "effect";
import Mustache from "mustache";

/** The topics the `prime` tool and the prompts serve, in the order errors name them. */
export const topics = Inputs.primeTopics;
export type Topic = (typeof topics)[number];

/**
 * The harnesses a topic can be tailored for, named as `agentOfClient` names
 * their MCP clients. Any other client renders the harness-neutral text.
 */
export const harnesses = ["claude-code", "codex", "pi"] as const;
export type Harness = (typeof harnesses)[number];

/**
 * The prime source files, keyed by their path under `prime/`: `header.md`,
 * `<topic>.md`, the optional `<topic>.<harness>.md` fragments, and
 * `partials/<name>.md`.
 */
export class PrimeText extends Context.Service<PrimeText, Readonly<Record<string, string>>>()(
  "@things/server/PrimeText",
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

/**
 * The instructions a project's MCP server carries: the header, then a context
 * block naming the project the request's `X-Things-Project` header chose, and
 * marking it new while it has no database. They don't name the caller, since
 * one server answers every client of the project.
 */
export const renderInstructions = (
  text: PrimeText["Service"],
  context: { readonly project: string; readonly isNew: boolean },
): string =>
  `${fill(text, file(text, "header.md"), {})}\n## Current context\n\n` +
  `  project: ${context.project}${context.isNew ? " (new)" : ""}\n`;

/**
 * What the server says to a session that names no project, as its
 * instructions and as every `prime` result: how to choose one.
 */
export const renderNoProject = (text: PrimeText["Service"]): string =>
  fill(text, file(text, "partials/no-project.md"), {});

/**
 * Renders a topic for a harness with the models and hooks the config resolves
 * for it: the base `<topic>.md`, the harness's fragment when one exists, and
 * the footer saying how to call an operation (except for `operating`, which
 * names none).
 */
export const renderTopic = (
  text: PrimeText["Service"],
  topic: string,
  harness: Harness | undefined,
  config: ConfigFile,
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
    const resolved = resolveConfig(config, harness);
    view = topic === "implementing" ? implementingView(resolved.hooks) : executingView(resolved);
  }
  const fragment = harness === undefined ? undefined : text[`${topic}.${harness}.md`];
  const body = fill(text, file(text, `${topic}.md`) + (fragment ?? ""), view);
  return Result.succeed(topic === "operating" ? body : body + file(text, "partials/footer.md"));
};

// Planning names the tool a proposal is put through. Only Claude Code has one
// that can be named outright; pi's comes from an extension, if any.
const planningView = (harness: Harness | undefined) => ({
  questionTool:
    harness === "claude-code"
      ? "the `AskUserQuestion` tool"
      : "your harness's structured-question tool",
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

/** The config's models and hooks with the harness's overrides applied. */
export const resolveConfig = (config: ConfigFile, harness: Harness | undefined) => {
  const override = harness === undefined ? undefined : config.harness?.[harness];
  return {
    models: { ...config.models, ...override?.models },
    hooks: { ...config.hooks, ...override?.hooks },
  };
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
