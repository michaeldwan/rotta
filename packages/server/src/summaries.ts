// How a host drains a project's summary queue (generateQueuedSummaries in the
// core): at most `summaryBatchSize` summaries per pass, `summaryConcurrency`
// at a time, so one project's backlog doesn't hold up another's fresh writes.

/** The most summaries one pass over a project generates before other projects get a turn. */
export const summaryBatchSize = 6;

/** How many summaries a pass generates at once. */
export const summaryConcurrency = 3;
