import type { TextModels } from "./summaries.ts";

// The Worker's own Durable Object classes, as `exports` from cloudflare:workers
// (`ctx.exports`) types them: the main module's exports, of which Project and
// Directory are configured with storage (cloudflare.config.ts).
declare global {
  namespace Cloudflare {
    interface GlobalProps {
      mainModule: typeof import("./worker.ts");
      durableNamespaces: "Project" | "Directory";
    }
  }
}

export interface Env {
  readonly GITHUB_CLIENT_ID?: string;
  readonly OAUTH_ORIGIN?: string;
  readonly OAUTH_KV: KVNamespace;
  readonly BACKUPS: R2Bucket;
  readonly GITHUB_CLIENT_SECRET: string;
  readonly COOKIE_SECRET: string;
  /** Local development only: whose a loopback request without credentials is. */
  readonly DEV_EMAIL?: string;
  /**
   * The deployment's people, as JSON: each one's name by their email. A
   * signed-in email is recorded as its name, and refused without one.
   */
  readonly PEOPLE?: string;
  /** Workers AI, which turns on summaries (src/summaries.ts), bound as cloudflare.config.ts says. */
  readonly AI?: TextModels;
  /** The Workers AI text model summaries are generated with. */
  readonly SUMMARY_MODEL?: string;
  /** The store's `config.json` as JSON. */
  readonly THINGS_CONFIG?: string;
}
