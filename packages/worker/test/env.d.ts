declare namespace Cloudflare {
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
    /** The private half of the test Access signing key, as a JWK with its `kid`. */
    readonly TEST_ACCESS_KEY: string;
  }
}
