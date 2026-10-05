// Workers AI as the Worker's tests bind it (vitest.config.ts): an RPC
// entrypoint with the binding's `run`, which answers from the prompt's title
// instead of a model, as a chat completion. A title containing "[fail]" gets
// an output with no reply in it (a throw here would be logged as uncaught by
// workerd). `calls` returns every run so far.
import { WorkerEntrypoint } from "cloudflare:workers";

const calls = [];

export default class AiStub extends WorkerEntrypoint {
  run(model, inputs) {
    const prompt = inputs.messages.at(-1).content;
    const title = /<title>(.*)<\/title>/.exec(prompt)?.[1] ?? "";
    calls.push({ model, inputs, title });
    if (title.includes("[fail]")) return { errors: ["the stub model fails on [fail]"] };
    const content = `Summary of ${title}`;
    return {
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    };
  }

  calls() {
    return calls;
  }
}
