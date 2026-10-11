// Wrangler's own settings for the Worker cloudflare.config.ts declares: the
// build that writes src/prime.generated.ts before each bundle, and no
// generated types (src/env.ts declares what the Worker uses). cf dev listens
// on loopback only, wrangler's default address (localhost), so `dev` sets no
// `ip`.
import type { WranglerConfig } from "wrangler/experimental-config";

export default {
  build: {
    command: "node scripts/primeModule.ts",
  },
  types: {
    generate: false,
  },
} satisfies WranglerConfig;
