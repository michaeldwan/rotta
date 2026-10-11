// Accountless local development uses this directory's .dev.vars and state.
// Deployment configuration lives at the repository root, not in this wrapper.
import { defineConfig } from "cf/config";
import config from "../../cloudflare.config.ts";

export default defineConfig({
  worker: () =>
    config.worker({
      mode: process.env["THINGS_DEV_AI"] === "1" ? "dev-ai" : "dev",
      isPreview: false,
    }),
});
