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
  /** Cloudflare Access's team domain, `<team>.cloudflareaccess.com`. */
  readonly ACCESS_TEAM_DOMAIN?: string;
  /** The Access application's AUD tag, which its tokens must carry. */
  readonly ACCESS_AUD?: string;
  /**
   * The Access signing keys as a JWKS, in place of fetching the team's: for
   * tests, which sign their own tokens.
   */
  readonly ACCESS_JWKS?: string;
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
