// Summaries on Cloudflare: the core's SummaryGenerator over Workers AI. The
// local host runs `summaries.command` per summary; a Worker can't run a
// process, so the hosted store asks a Workers AI text model through the
// Worker's AI binding, when it has one, with the system prompt of the README's
// example command. SUMMARY_MODEL (cloudflare.config.ts) names the model.
//
// The model takes `messages` and `max_tokens` and answers as an OpenAI chat
// completion (`choices[0].message.content`). It reasons before answering,
// which spends output tokens, so it's asked to reason less (`modelInputs`).
import { SummaryGenerationError, SummaryGenerator, summaryPrompt } from "@things/core";
import type { SummarySource } from "@things/core";
import { Effect, Layer } from "effect";

/** What summaries need of the Worker's AI binding: running a model on some inputs. */
export interface TextModels {
  readonly run: (model: string, inputs: Record<string, unknown>) => Promise<unknown>;
}

/**
 * The most tokens a summary's reply may take: a few sentences need a tenth of
 * it, and the rest leaves room for a model whose reasoning can't be turned off.
 */
export const summaryMaxTokens = 2048;

/**
 * The inputs, beyond the messages, that turn a model's reasoning down, as
 * @cloudflare/workers-types declares the model's inputs. A model not listed
 * gets none.
 */
export const modelInputs: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  "@cf/zai-org/glm-5.3-flash": { reasoning_effort: "low" }, // Reasoning can't be turned off.
};

/** The inputs `model` is run on to summarize `source`. */
export const summaryInputs = (model: string, source: SummarySource): Record<string, unknown> => ({
  messages: [
    { role: "system", content: "You write summaries." },
    { role: "user", content: summaryPrompt(source) },
  ],
  max_tokens: summaryMaxTokens,
  ...modelInputs[model],
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/**
 * A model's reply text from its chat completion, or why there is none. A reply
 * cut off at `max_tokens` is no summary.
 */
export const replyText = (output: unknown): { text: string } | { error: string } => {
  if (!isRecord(output)) return { error: "the model returned no output" };
  const [choice] = Array.isArray(output["choices"]) ? output["choices"] : [];
  if (!isRecord(choice)) {
    const keys = Object.keys(output).join(", ");
    return { error: `the model returned no reply, only: ${keys === "" ? "nothing" : keys}` };
  }
  if (choice["finish_reason"] === "length") {
    return { error: `the model's reply was cut off at ${summaryMaxTokens} tokens` };
  }
  const message = choice["message"];
  return isRecord(message) && typeof message["content"] === "string"
    ? { text: message["content"] }
    : { error: "the model's reply had no text" };
};

/** The core's SummaryGenerator over `ai`, asking `model`: named `workers-ai:<model>`. */
export const layerWorkersAiSummaries = (ai: TextModels, model: string) =>
  Layer.succeed(
    SummaryGenerator,
    SummaryGenerator.of({
      name: `workers-ai:${model}`,
      generate: (source) =>
        Effect.tryPromise({
          try: () => ai.run(model, summaryInputs(model, source)),
          catch: (cause) =>
            new SummaryGenerationError({
              message: cause instanceof Error ? cause.message : String(cause),
              cause,
            }),
        }).pipe(
          Effect.flatMap((output) => {
            const reply = replyText(output);
            return "text" in reply
              ? Effect.succeed(reply.text)
              : Effect.fail(new SummaryGenerationError({ message: reply.error }));
          }),
        ),
    }),
  );
