// The `./config` entry of a checkout linked into a deployment repo. It builds
// the checkout's dashboard and prime text before cf bundles the Worker, so an
// outside app works even when the checkout hasn't been built yet. The
// published package's `./config` is config.ts, which builds nothing.
import type { ConfigContext, WorkerConfig } from "cf/config";
import { buildHost } from "../scripts/buildHost.ts";
import { rottaWorker as publishedRottaWorker } from "./config.ts";
import type { WorkerOptions } from "./options.ts";

export * from "./config.ts";

export const rottaWorker = (
  options: WorkerOptions,
  entrypoint: string,
): ((context: ConfigContext) => Promise<WorkerConfig>) => {
  const config = publishedRottaWorker(options, entrypoint);
  return async (context) => {
    // Check the options before spending a build on them.
    const checked = await config(context);
    await buildHost();
    return checked;
  };
};
