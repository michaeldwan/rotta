// Hosted summaries: the Workers AI generator, and the Project object's alarm
// that runs it after a write. AI is a stand-in here (test/aiStub.js) that
// answers "Summary of <title>" and returns no reply for a title with "[fail]".
import { SummaryGenerator, summaryPrompt } from "@rotta/core";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Effect } from "effect";
import { beforeAll, describe, expect, it } from "vitest";
import { summaryBatchSize } from "../src/Project.ts";
import {
  layerWorkersAiSummaries,
  replyText,
  summaryMaxTokens,
  type TextModels,
} from "../src/summaries.ts";
import { createProject, digest, request, snapshot, tool, toolResult } from "./helpers.ts";

const author = "author@example.com";

const source = { title: "Hosted summaries", body: "Generate them on Workers AI.", goals: ["one"] };

/** Runs the generator `layerWorkersAiSummaries` makes over `run`, on `source`. */
const summarize = (run: TextModels["run"]) =>
  Effect.runPromise(
    Effect.result(
      Effect.gen(function* () {
        const generator = yield* SummaryGenerator;
        return { name: generator.name, text: yield* generator.generate(source) };
      }).pipe(Effect.provide(layerWorkersAiSummaries({ run }, env.SUMMARY_MODEL))),
    ),
  );

describe("the Workers AI generator", () => {
  it("asks the model with the core's prompt, and reads its chat completion", async () => {
    const asked: Array<[string, Record<string, unknown>]> = [];
    const result = await summarize(async (model, inputs) => {
      asked.push([model, inputs]);
      return { choices: [{ message: { content: "In brief." }, finish_reason: "stop" }] };
    });
    expect(result._tag === "Success" && result.success).toEqual({
      name: `workers-ai:${env.SUMMARY_MODEL}`,
      text: "In brief.",
    });
    expect(asked).toEqual([
      [
        "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
        {
          messages: [
            { role: "system", content: "You write summaries." },
            { role: "user", content: summaryPrompt(source) },
          ],
          max_tokens: summaryMaxTokens,
          reasoning_effort: "none",
          temperature: 0,
        },
      ],
    ]);
  });

  it("fails when the model throws, is cut off, or returns no text", async () => {
    const failed = await summarize(() => Promise.reject(new Error("rate limited")));
    expect(failed._tag === "Failure" && failed.failure).toMatchObject({
      _tag: "SummaryGenerationError",
      message: "rate limited",
    });
    expect(
      replyText({ choices: [{ message: { content: "Half a" }, finish_reason: "length" }] }),
    ).toEqual({ error: expect.stringContaining("cut off") });
    expect(replyText({ choices: [{ message: { content: null } }] })).toEqual({
      error: "the model's reply had no text",
    });
    expect(replyText({ usage: {} })).toEqual({
      error: "the model returned no reply, only: usage",
    });
    expect(replyText(null)).toEqual({ error: "the model returned no output" });
  });
});

/** The stand-in's runs for things whose title contains `marker`. */
const runsFor = async (marker: string) =>
  (await env.AI.calls()).filter((call) => call.title.includes(marker));

/**
 * Runs `project`'s summaries pass now, once the write that scheduled it has
 * set its alarm, in place of that alarm, and returns the alarm the pass left.
 */
const summarizeProject = (project: string) =>
  runInDurableObject(env.Project.getByName(project), async (instance, state) => {
    const deadline = Date.now() + 2_000;
    while ((await state.storage.getAlarm()) === null) {
      if (Date.now() > deadline) throw new Error(`no summaries alarm in ${project}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await state.storage.deleteAlarm();
    await instance.alarm();
    return state.storage.getAlarm();
  });

/** A thing's stored summary row, if it has one. */
const storedSummary = (project: string, id: number) =>
  runInDurableObject(
    env.Project.getByName(project),
    (_instance, state) =>
      state.storage.sql
        .exec<{
          text: string;
          generated_by: string;
        }>("SELECT text, generated_by FROM summaries WHERE thing_id = ?", id)
        .toArray()[0],
  );

const dataVersion = async (project: string) =>
  (
    (await (await request("GET", `/${project}/-/api/version`, author)).json()) as {
      data_version: number;
    }
  ).data_version;

const shownSummary = async (project: string, id: number) =>
  (
    await toolResult<{ items: Array<{ summary: string | null }> }>(
      await tool(author, project, "show", { ids: [id], fields: ["summary"] }),
    )
  ).items[0]!.summary;

describe("the Project object's summaries alarm", () => {
  beforeAll(async () => {
    for (const project of ["sum-new", "sum-fail", "sum-during", "sum-backlog"]) {
      await createProject(author, project);
    }
  });

  it("summarizes a new thing with a body, with the configured model, after a write", async () => {
    const { id } = await toolResult<{ id: number }>(
      await tool(author, "sum-new", "create", {
        title: "new thing alpha",
        body: "Something to do.",
      }),
    );
    const { id: empty } = await toolResult<{ id: number }>(
      await tool(author, "sum-new", "create", { title: "new thing without a body" }),
    );
    const before = await dataVersion("sum-new");
    expect(await summarizeProject("sum-new")).toBeNull();
    // Saving summaries isn't a commit, but open pages hear of it.
    expect(await dataVersion("sum-new")).toBeGreaterThan(before);
    expect(await shownSummary("sum-new", id)).toBe("Summary of new thing alpha");
    expect(await shownSummary("sum-new", empty)).toBeNull();
    expect(await storedSummary("sum-new", id)).toEqual({
      text: "Summary of new thing alpha",
      generated_by: `workers-ai:${env.SUMMARY_MODEL}`,
    });
    expect((await runsFor("new thing alpha")).map((call) => call.model)).toEqual([
      env.SUMMARY_MODEL,
    ]);
    expect(await runsFor("new thing without a body")).toEqual([]);
  });

  it("keeps imported summaries that are current, generating only new and changed things", async () => {
    const imported = await request("POST", "/_/import", author, {
      project: "sum-imported",
      snapshot: snapshot({
        tables: {
          ...snapshot().tables,
          counters: { columns: ["name", "value"], rows: [["things", 8]] },
          things: {
            columns: [
              "id",
              "type",
              "title",
              "body",
              "created_at",
              "created_by",
              "updated_at",
              "updated_by",
              "content_digest",
            ],
            rows: [
              [7, "note", "imported summarized", "why", 1, 1, 1, 1, digest],
              [8, "note", "imported unsummarized", "why not", 1, 1, 1, 1, digest],
            ],
          },
          summaries: {
            columns: ["thing_id", "text", "source_digest", "generated_by", "generated_at"],
            rows: [[7, "Summarized locally", digest, "command:claude", 1]],
          },
        },
      }),
    });
    expect(imported.status, await imported.clone().text()).toBe(200);
    expect(await summarizeProject("sum-imported")).toBeNull();
    expect(await runsFor("imported summarized")).toEqual([]);
    expect(await storedSummary("sum-imported", 7)).toEqual({
      text: "Summarized locally",
      generated_by: "command:claude",
    });
    expect(await shownSummary("sum-imported", 8)).toBe("Summary of imported unsummarized");

    await toolResult(await tool(author, "sum-imported", "update", { id: 7, body: "changed" }));
    await summarizeProject("sum-imported");
    expect(await runsFor("imported summarized")).toHaveLength(1);
    expect(await shownSummary("sum-imported", 7)).toBe("Summary of imported summarized");
  });

  it("records a failed summary and puts it off, without failing writes or retrying at once", async () => {
    const { id } = await toolResult<{ id: number }>(
      await tool(author, "sum-fail", "create", {
        title: "failing [fail]",
        body: "Never summarized.",
      }),
    );
    // Nothing else queued: the pass leaves its next alarm at the failed one's retry.
    const before = Date.now();
    const retry = await summarizeProject("sum-fail");
    expect(retry).toBeGreaterThanOrEqual(before + 5 * 60_000);
    expect(retry).toBeLessThanOrEqual(Date.now() + 5 * 60_000);
    expect(await shownSummary("sum-fail", id)).toBeNull();
    const attempts = await runInDurableObject(env.Project.getByName("sum-fail"), (_i, state) =>
      state.storage.sql
        .exec<{ failures: number; error: string; generator: string }>(
          "SELECT failures, error, generator FROM summary_attempts WHERE thing_id = ?",
          id,
        )
        .toArray(),
    );
    expect(attempts).toEqual([
      {
        failures: 1,
        error: "the model returned no reply, only: errors",
        generator: `workers-ai:${env.SUMMARY_MODEL}`,
      },
    ]);
    // The next write brings the alarm forward, and its pass leaves the failed
    // one alone until its retry, the alarm it sets again.
    await toolResult(await tool(author, "sum-fail", "create", { title: "after [fail]ing" }));
    const written = await runInDurableObject(env.Project.getByName("sum-fail"), (_i, state) =>
      state.storage.getAlarm(),
    );
    expect(written).toBeLessThan(retry!);
    expect(await summarizeProject("sum-fail")).toBe(retry);
    expect(await runsFor("failing [fail]")).toHaveLength(1);
  });

  it("keeps a sooner alarm a write set while the pass ran", async () => {
    await toolResult(
      await tool(author, "sum-during", "create", {
        title: "during [fail]",
        body: "Never summarized.",
      }),
    );
    await runInDurableObject(env.Project.getByName("sum-during"), async (instance, state) => {
      await state.storage.deleteAlarm();
      // As a write landing mid-pass would, before the pass sets its own.
      const soon = Date.now() + 2_000;
      await state.storage.setAlarm(soon);
      await instance.alarm();
      // The failed summary's retry is minutes away; the write's alarm stays.
      expect(await state.storage.getAlarm()).toBe(soon);
    });
  });

  it("waits minutes, not seconds, before the next batch when a whole batch failed", async () => {
    for (let i = 0; i <= summaryBatchSize; i++) {
      await toolResult(
        await tool(author, "sum-backlog", "create", { title: `backlog ${i} [fail]`, body: "x" }),
      );
    }
    const before = Date.now();
    const next = await summarizeProject("sum-backlog");
    expect((await runsFor("backlog")).length).toBe(summaryBatchSize);
    expect(next).toBeGreaterThanOrEqual(before + 5 * 60_000);
  });
});
