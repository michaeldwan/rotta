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

export interface Env extends WorkerEnv {
  readonly GITHUB_CLIENT_ID?: string;
  readonly OAUTH_ORIGIN?: string;
  readonly OAUTH_KV: KVNamespace;
  readonly GITHUB_CLIENT_SECRET: string;
  readonly COOKIE_SECRET: string;
  /** Local development only: whose a loopback request without credentials is. */
  readonly DEV_EMAIL?: string;
  /**
   * The deployment's people, as JSON: each one's name by their email. A
   * signed-in email is recorded as its name, and refused without one.
   */
  readonly PEOPLE?: string;
}
