// Root deploy builds the same generated prime module as local development.
import { fileURLToPath, URL } from "node:url";
import config from "./packages/worker/wrangler.config.ts";

export default {
  ...config,
  build: { ...config.build, cwd: fileURLToPath(new URL("./packages/worker", import.meta.url)) },
};
