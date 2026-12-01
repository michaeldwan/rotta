import type { TextModels } from "./summaries.ts";

export type WorkerEnv = {
  readonly BACKUPS: R2Bucket;
  /** Supplied by local development only. */
  readonly THINGS_DEV_EMAIL?: string;
  readonly AI?: TextModels;
  readonly SUMMARY_MODEL?: string;
  /** The store's `config.json` as JSON. */
  readonly THINGS_CONFIG?: string;
};
