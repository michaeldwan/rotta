# @michaeldwan/rotta-worker

The [rotta](https://github.com/michaeldwan/rotta) server as a Cloudflare Worker: the MCP server your agents connect to, the dashboard, one SQLite Durable Object per project, and nightly backups to R2.

You don't deploy this package directly. A small deployment repo of your own depends on it, sets your Worker name and hostname, and deploys with Cloudflare's `cf` CLI. Cloudflare Access protects the hostname.

```ts
// worker.ts
import { createWorker } from "@michaeldwan/rotta-worker";
import { options } from "./rotta.ts";

const rotta = createWorker(options);
export const { Project, Directory, BackupAdmin } = rotta;
export default rotta.worker;
```

The [deployment guide](https://github.com/michaeldwan/rotta/blob/main/docs/cloudflare.md) walks through the whole repo -- six files -- and the Access setup. [`examples/cloudflare`](https://github.com/michaeldwan/rotta/tree/main/examples/cloudflare) has the same files ready to copy.

## Exports

- `@michaeldwan/rotta-worker` -- `createWorker(options)`, which returns the Worker and its Durable Object classes.
- `@michaeldwan/rotta-worker/access` -- `access()`, the Cloudflare Access middleware.
- `@michaeldwan/rotta-worker/config` -- `rottaWorker(options, entry)`, for `cloudflare.config.ts`.

Then [connect your agents](https://github.com/michaeldwan/rotta/blob/main/docs/connect-agents.md).
