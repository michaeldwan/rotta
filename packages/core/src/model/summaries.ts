import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { digestFields } from "../contentDigest.ts";
import type { ThingId } from "../ThingId.ts";
import type { EdgeRef, ThingRecord } from "./records.ts";
import { idSet } from "./things.ts";

// A thing's summary and the digest that says whether it is current.
//
// things.content_digest is digestFields over the title, the body and the live
// goal outcomes in display order. The write transaction keeps it current
// (registerContentChange, refreshDigests). A summary row records the digest of
// the contents it was generated from, so it is current while that digest
// equals the thing's, and goes stale on the next write that changes the
// contents. summary_state and summary_queue in ../schema/views.ts read them.
// A summary_attempts row records the failures since a thing's summary was last
// generated; generateQueuedSummaries reads it to back off.

/** How long after a summary's first failure it is tried again; each later failure doubles it. */
export const summaryRetryDelay = 5 * 60_000;

/**
 * The longest a failed summary waits to be tried again. A generator that fails
 * everything for a while, such as one whose login expired, recovers on its own
 * within it.
 */
export const summaryMaxRetryDelay = 6 * 60 * 60_000;

/** What a summary is generated from: the thing's title, body and live goal outcomes. */
export interface SummarySource {
  readonly title: string;
  readonly body: string;
  readonly goals: ReadonlyArray<string>;
}

/**
 * A live thing's summary source and its stored content digest, or undefined
 * when the thing isn't live.
 */
const readSource = (id: ThingId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const [row] = yield* sql<{
      readonly title: string;
      readonly body: string;
      readonly content_digest: Uint8Array;
    }>`
      SELECT title, body, content_digest FROM things_live WHERE id = ${id}
    `;
    if (row === undefined) return undefined;
    const outcomes = yield* sql<{ readonly outcome: string }>`
      SELECT outcome FROM goals WHERE thing_id = ${id} AND deleted_at IS NULL ORDER BY position, id
    `;
    const source: SummarySource = {
      title: row.title,
      body: row.body,
      goals: outcomes.map((goal) => goal.outcome),
    };
    return { source, digest: row.content_digest };
  });

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, index) => byte === b[index]);

/** Each thing's current summary, read in one query. A thing without one is absent. */
export const currentSummaries = (ids: ReadonlyArray<ThingId>) =>
  Effect.gen(function* () {
    const byThing = new Map<number, string>();
    if (ids.length === 0) return byThing;
    const sql = yield* SqlClient;
    const rows = yield* sql<{ readonly thing_id: number; readonly text: string }>`
      SELECT thing_id, text FROM summary_state
      WHERE current AND thing_id IN (SELECT value FROM json_each(${idSet(ids)}))
    `;
    for (const row of rows) byThing.set(row.thing_id, row.text);
    return byThing;
  });

/** Sets each thing's summary: its current summary, else null. */
export const attachSummaries = (things: ReadonlyArray<ThingRecord>) =>
  Effect.gen(function* () {
    const summaries = yield* currentSummaries(things.map((thing) => thing.id));
    for (const thing of things) thing.summary = summaries.get(thing.id) ?? null;
  });

/**
 * Sets the summary on every edge entry the things carry: the other end's
 * current summary, else null. One query covers every end.
 */
export const attachEdgeSummaries = (things: ReadonlyArray<ThingRecord>) =>
  Effect.gen(function* () {
    const refs: Array<EdgeRef> = [];
    for (const thing of things) {
      for (const byType of [thing.edges?.outgoing, thing.edges?.incoming]) {
        for (const list of Object.values(byType ?? {})) refs.push(...list);
      }
    }
    if (refs.length === 0) return;
    const summaries = yield* currentSummaries([...new Set(refs.map((ref) => ref.id))]);
    for (const ref of refs) ref.summary = summaries.get(ref.id) ?? null;
  });

/**
 * Recomputes each live thing's content digest from its rows and writes the
 * ones that changed. The write transaction runs it on the things a write
 * registered with registerContentChange, before it commits.
 */
export const refreshDigests = (ids: Iterable<ThingId>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    for (const id of ids) {
      const read = yield* readSource(id);
      if (read === undefined) continue;
      const { title, body, goals } = read.source;
      const content = yield* digestFields([title, body, ...goals]);
      if (sameBytes(read.digest, content)) continue;
      yield* sql`UPDATE things SET content_digest = ${content} WHERE id = ${id}`;
    }
  });

/**
 * A live thing's contents, with the stored digest of those contents, read
 * together in one transaction so the digest is the one the contents carry. A
 * generator saves its result with that digest. Undefined when the thing isn't
 * live.
 */
export const summarySource = (id: ThingId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    return yield* sql.withTransaction(readSource(id));
  });

/**
 * Saves a summary with the digest of the contents it was generated from (as
 * `summarySource` returned it) and the generator that wrote it, replacing the
 * thing's summary, unless the stored one is current and this one isn't: a slow
 * run that read older contents doesn't replace a newer run's result. It clears
 * the failures recorded for the thing's summary.
 */
export const saveSummary = (
  id: ThingId,
  text: string,
  digest: Uint8Array,
  generator: string,
  at: number,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql`
      INSERT INTO summaries (thing_id, text, source_digest, generated_by, generated_at)
      SELECT id, ${text}, ${digest}, ${generator}, ${at} FROM things WHERE id = ${id}
      ON CONFLICT (thing_id) DO UPDATE SET
        text = excluded.text, source_digest = excluded.source_digest,
        generated_by = excluded.generated_by, generated_at = excluded.generated_at
      WHERE summaries.source_digest IS NOT (SELECT content_digest FROM things WHERE id = ${id})
        OR excluded.source_digest IS (SELECT content_digest FROM things WHERE id = ${id})
    `;
    yield* sql`DELETE FROM summary_attempts WHERE thing_id = ${id}`;
  });

/**
 * Records that generating a thing's summary failed, for the contents with
 * `digest` and with `generator`. Failures for the same contents and generator
 * are counted, and each puts off the next try twice as long as the one before,
 * up to summaryMaxRetryDelay; a failure for other contents or another generator
 * counts from one.
 */
export const recordFailure = (
  id: ThingId,
  digest: Uint8Array,
  generator: string,
  error: string,
  at: number,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    // One statement, so no write lock is held across statements. SET reads the
    // row as it was: the failures before this one, for the same contents and
    // generator or not.
    yield* sql`
      INSERT INTO summary_attempts
        (thing_id, source_digest, generator, failures, error, attempted_at, retry_at)
      SELECT id, ${digest}, ${generator}, 1, ${error}, ${at}, ${at + summaryRetryDelay}
      FROM things WHERE id = ${id}
      ON CONFLICT (thing_id) DO UPDATE SET
        failures = CASE WHEN summary_attempts.source_digest = excluded.source_digest
            AND summary_attempts.generator = excluded.generator
          THEN summary_attempts.failures + 1 ELSE 1 END,
        retry_at = excluded.attempted_at + min(${summaryMaxRetryDelay}, ${summaryRetryDelay} * (1 << CASE
          WHEN summary_attempts.source_digest = excluded.source_digest
            AND summary_attempts.generator = excluded.generator
          THEN min(summary_attempts.failures, 16) ELSE 0 END)),
        source_digest = excluded.source_digest, generator = excluded.generator,
        error = excluded.error, attempted_at = excluded.attempted_at
    `;
  });
