// SELF and the Worker share the test isolate, so no outbound request reaches GitHub.
import { afterAll, beforeAll, vi } from "vitest";

export const githubCalls: Array<{ method: string; url: string; body: string }> = [];
export const githubAccounts = new Map<string, Array<{ email: string; verified: boolean }>>();
export const cimdDocuments = new Map<string, unknown>();
let stub: ReturnType<typeof vi.spyOn>;
beforeAll(() => {
  stub = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (cimdDocuments.has(url.href)) return Response.json(cimdDocuments.get(url.href));
    const body =
      request.method === "POST" ? new TextDecoder().decode(await request.arrayBuffer()) : "";
    githubCalls.push({ method: request.method, url: request.url, body });
    if (url.href === "https://github.com/login/oauth/access_token" && request.method === "POST") {
      const code = new URLSearchParams(body).get("code");
      return Response.json({ access_token: code });
    }
    if (url.origin === "https://api.github.com" && url.pathname === "/user/emails") {
      const account = request.headers.get("authorization")!.slice("Bearer ".length);
      const rows = githubAccounts.get(account) ?? [{ email: account, verified: true }];
      const offset = (Number(url.searchParams.get("page")) - 1) * 100;
      return Response.json(rows.slice(offset, offset + 100));
    }
    throw new Error(`Unexpected outbound fetch: ${request.method} ${request.url}`);
  });
});
afterAll(() => stub.mockRestore());
