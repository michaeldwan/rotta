// The summary worker: keeps each project's summaries current by draining its
// summary_queue with the host's SummaryGenerator. A write on a project's
// database asks it for a pass after the write commits (`notifyingDatabase`),
// and it sweeps every project when it starts and every `summarySweepInterval`
// after. Passes run one project at a time; requests for a project already
// waiting for one are folded into it. A pass generates at most
// `summaryBatchSize` summaries, `summaryConcurrency` at a time, and when more
// can be taken it asks for another pass behind the projects already waiting,
// so one project's backlog doesn't hold up another's fresh writes. Failures
// are recorded in the project's database, which puts each failed summary off
// or stops trying it (generateQueuedSummaries); a pass that generated nothing
// asks for no other, so a broken command runs once per write or sweep, not
// through the whole queue. A host that runs no worker generates no summaries.
import { CommitListener, generateQueuedSummaries, SummaryGenerator } from "@things/core";
import { Cause, Context, Duration, Effect, Layer, Option, Queue, Schedule } from "effect";
import { Store } from "./Store.ts";

/** Asks the summary worker for a pass over a project's summary queue. */
export class SummaryWorker extends Context.Service<
  SummaryWorker,
  {
    /** Asks for a pass over the project's queue. It returns at once; the pass runs after any already running. */
    readonly notify: (project: string) => Effect.Effect<void>;
  }
>()("@things/server/SummaryWorker") {}

/** How often the worker sweeps every project, catching what no notification asked for. */
export const summarySweepInterval = Duration.minutes(5);

/** The most summaries one pass over a project generates before other projects get a turn. */
export const summaryBatchSize = 6;

/** How many summaries a pass generates at once. */
export const summaryConcurrency = 3;

/**
 * The summary worker, running for the layer's life. It runs on each
 * project's shared connection, and only a project that exists: a sweep or a
 * notification never creates one. Failures are logged and never reach the
 * write or read that asked for the pass.
 */
export const layerSummaryWorker = (options: { readonly interval?: Duration.Input } = {}) =>
  Layer.effect(
    SummaryWorker,
    Effect.gen(function* () {
      const store = yield* Store;
      const generator = yield* SummaryGenerator;
      const wake = yield* Queue.unbounded<string>();
      // Projects waiting for a pass.
      const waiting = new Set<string>();

      const request = (project: string) =>
        Effect.suspend(() => {
          if (waiting.has(project)) return Effect.void;
          waiting.add(project);
          return Queue.offer(wake, project);
        });

      const pass = (project: string) =>
        Effect.gen(function* () {
          // A write from here on asks for another pass.
          waiting.delete(project);
          if (!(yield* store.projects).includes(project)) return;
          const { generated, failed, remaining } = yield* Effect.scoped(
            Effect.flatMap(store.connection(project), (database) =>
              generateQueuedSummaries(summaryBatchSize, summaryConcurrency).pipe(
                Effect.provideService(SummaryGenerator, generator),
                Effect.provideContext(database),
              ),
            ),
          );
          if (generated > 0) {
            yield* Effect.logInfo(`summaries: generated ${generated} in project ${project}`);
          }
          for (const failure of failed) {
            yield* Effect.logWarning(
              `summaries: summary of #${failure.thing_id} in project ${project} failed: ${failure.message}`,
            );
          }
          if (generated > 0 && remaining) yield* request(project);
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.logWarning(`summaries: pass over project ${project} failed`, cause),
          ),
        );

      const sweep = store.projects.pipe(
        Effect.flatMap((projects) => Effect.forEach(projects, request, { discard: true })),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logWarning("summaries: sweep failed to list projects", cause),
        ),
      );

      yield* Queue.take(wake).pipe(Effect.flatMap(pass), Effect.forever, Effect.forkScoped);
      yield* sweep.pipe(
        Effect.repeat(Schedule.spaced(options.interval ?? summarySweepInterval)),
        Effect.forkScoped,
      );

      return SummaryWorker.of({ notify: request });
    }),
  );

/**
 * A project's shared connection from the store, as the server serves the
 * project on it: while a summary worker runs, each write on it asks the
 * worker for a pass over the project once it commits.
 */
export const notifyingDatabase = (store: Store["Service"], project: string) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const connection = yield* store.connection(project);
      const worker = yield* Effect.serviceOption(SummaryWorker);
      return Option.isNone(worker)
        ? connection
        : Context.add(connection, CommitListener, { committed: worker.value.notify(project) });
    }),
  );
