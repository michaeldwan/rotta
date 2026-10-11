import { SELF } from "cloudflare:test";
import { expect } from "vitest";

export const origin = "https://things.example";
export const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
export const verifier = "test-pkce-verifier-that-is-at-least-forty-three-characters";
export const challenge = async () =>
  base64url(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
  );

export class Browser {
  readonly cookies = new Map<string, string>();
  async fetch(path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    headers.set("cookie", [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; "));
    const response = await SELF.fetch(`${origin}${path}`, { ...init, headers, redirect: "manual" });
    for (const value of response.headers.getAll("set-cookie")) {
      const pair = value.split(";")[0]!;
      const at = pair.indexOf("=");
      const name = pair.slice(0, at);
      if (value.includes("Max-Age=0")) this.cookies.delete(name);
      else this.cookies.set(name, pair.slice(at + 1));
    }
    return response;
  }
  async callback(redirect: Response, email: string) {
    expect(redirect.status, await redirect.clone().text()).toBe(302);
    const github = new URL(redirect.headers.get("location")!);
    expect(github.origin).toBe("https://github.com");
    expect(github.searchParams.get("scope")).toBe("user:email");
    const callback = new URL(github.searchParams.get("redirect_uri")!);
    callback.search = new URLSearchParams({
      state: github.searchParams.get("state")!,
      code: email,
    }).toString();
    return this.fetch(callback.pathname + callback.search);
  }
}

export interface Client {
  client_id: string;
}
export const registration = (callbacks: ReadonlyArray<string>) =>
  SELF.fetch(`${origin}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Test MCP client",
      redirect_uris: callbacks,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
export const register = async (): Promise<Client> => {
  const response = await registration(["http://127.0.0.1:4242/callback"]);
  expect(response.status, await response.clone().text()).toBe(201);
  return response.json();
};
export const authPath = async (
  client: Client,
  resource = origin,
  scope = "things offline_access",
) =>
  "/authorize?" +
  new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: "http://127.0.0.1:4242/callback",
    response_type: "code",
    state: "client-state",
    resource,
    scope,
    code_challenge: await challenge(),
    code_challenge_method: "S256",
  });
export const tokens = async (client: Client, callback: Response) => {
  expect(callback.status, await callback.clone().text()).toBe(302);
  const url = new URL(callback.headers.get("location")!);
  expect(url.searchParams.get("state")).toBe("client-state");
  expect(url.searchParams.get("iss")).toBe(origin);
  const response = await SELF.fetch(`${origin}/oauth/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: client.client_id,
      redirect_uri: "http://127.0.0.1:4242/callback",
      code: url.searchParams.get("code")!,
      code_verifier: verifier,
      resource: origin,
    }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json() as Promise<{ access_token: string; refresh_token: string }>;
};
export const signIn = async (email: string) => {
  const browser = new Browser();
  const client = await register();
  const callback = await browser.callback(await browser.fetch(await authPath(client)), email);
  return { browser, client, ...(await tokens(client, callback)) };
};
