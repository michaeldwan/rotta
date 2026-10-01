declare namespace Cloudflare {
  interface Env {
    readonly PROJECT: DurableObjectNamespace<import("./worker.ts").ProjectStore>;
  }
}
