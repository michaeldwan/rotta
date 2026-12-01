declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import("../src/worker.ts");
    durableNamespaces: "Project" | "Directory";
  }

  interface Env {
    readonly Project: DurableObjectNamespace<import("../src/Project.ts").Project>;
    readonly Directory: DurableObjectNamespace<import("../src/Directory.ts").Directory>;
    /** Workers AI's stand-in (test/aiStub.js): `run`, and every run so far. */
    readonly AI: import("../src/summaries.ts").TextModels & {
      calls(): Promise<
        Array<{
          model: string;
          inputs: { messages: Array<{ role: string; content: string }> };
          title: string;
        }>
      >;
    };
    readonly SUMMARY_MODEL: string;
    readonly GITHUB_CLIENT_ID: string;
    readonly OAUTH_ORIGIN: string;
    readonly OAUTH_KV: KVNamespace;
    readonly BACKUPS: R2Bucket;
    readonly GITHUB_CLIENT_SECRET: string;
    readonly COOKIE_SECRET: string;
    readonly PEOPLE: string;
  }
}
