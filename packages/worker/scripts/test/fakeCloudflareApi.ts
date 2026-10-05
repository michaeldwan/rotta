// A stand-in for the Cloudflare API's Access endpoints, loaded into the real
// cf CLI with `NODE_OPTIONS=--import <this file>`: it replaces globalThis.fetch,
// which cf's API client calls, so cf runs its own argument handling and output
// against a fake account and never reaches the network.
//
// FAKE_CLOUDFLARE_STATE names a JSON file holding the account (`FakeAccount`),
// shared by every cf process a test runs; each request to api.cloudflare.com
// is appended as a line to the file beside it with `.requests` added. Only the
// account FAKE_CLOUDFLARE_ACCOUNT is served, with a Zero Trust organization
// whose team domain is `teamDomain`. Like the API, a list is paged
// (`page`, `per_page`) and an application read back lists its policies in
// full. An identity provider's client secret reads back masked: what the real
// API returns for it is unverified, and the script never relies on it.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

type Item = Record<string, unknown> & { id: string };

export interface FakeAccount {
  identity_providers: Array<Item>;
  policies: Array<Item>;
  apps: Array<Item>;
  next: number;
}

export interface FakeRequest {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

const statePath = process.env["FAKE_CLOUDFLARE_STATE"]!;
const account = process.env["FAKE_CLOUDFLARE_ACCOUNT"]!;
const prefix = `/client/v4/accounts/${account}/access/`;

/** The account's Access team domain, which its Zero Trust organization reads back with. */
const teamDomain = "fake-team.cloudflareaccess.com";

const envelope = (result: unknown, status = 200, extra: Record<string, unknown> = {}) =>
  Response.json({ success: true, errors: [], messages: [], result, ...extra }, { status });

const failure = (status: number, message: string) =>
  Response.json(
    { success: false, errors: [{ code: status, message }], messages: [], result: null },
    { status },
  );

/** How an item reads back from the API. */
const view = (state: FakeAccount, kind: keyof FakeAccount, item: Item): Item => {
  if (kind === "identity_providers") {
    const config = { ...(item["config"] as Record<string, unknown>) };
    if ("client_secret" in config) config["client_secret"] = "**********";
    return { ...item, config };
  }
  if (kind === "apps") {
    const policies = (item["policies"] as Array<{ id: string; precedence: number }>) ?? [];
    return {
      ...item,
      policies: policies.map((link) => ({
        ...state.policies.find((policy) => policy.id === link.id),
        id: link.id,
        precedence: link.precedence,
      })),
    };
  }
  return item;
};

const serve = (method: string, url: URL, body: unknown): Response => {
  if (!url.pathname.startsWith(prefix)) {
    return failure(404, `the fake API doesn't serve ${method} ${url.href}`);
  }
  const [kind, id, ...extra] = url.pathname.slice(prefix.length).split("/");
  if (kind === "organizations" && id === undefined && method === "GET") {
    return envelope({ name: "fake", auth_domain: teamDomain });
  }
  if (kind !== "identity_providers" && kind !== "policies" && kind !== "apps") {
    return failure(404, `the fake API doesn't serve ${kind}`);
  }
  if (extra.length > 0) return failure(404, `the fake API doesn't serve ${url.pathname}`);
  const state = JSON.parse(readFileSync(statePath, "utf8")) as FakeAccount;
  const items = state[kind];
  const save = () => writeFileSync(statePath, JSON.stringify(state, null, 2));

  if (method === "GET" && id === undefined) {
    const page = Number(url.searchParams.get("page") ?? 1);
    const perPage = Number(url.searchParams.get("per_page") ?? 25);
    const result = items.slice((page - 1) * perPage, page * perPage);
    return envelope(
      result.map((item) => view(state, kind, item)),
      200,
      {
        result_info: { page, per_page: perPage, count: result.length, total_count: items.length },
      },
    );
  }
  if (method === "POST" && id === undefined) {
    const item: Item = { ...(body as Record<string, unknown>), id: `${kind}-${state.next++}` };
    if (kind === "apps") item["aud"] = `aud-${item.id}`;
    items.push(item);
    save();
    return envelope(view(state, kind, item));
  }
  const index = items.findIndex((item) => item.id === id);
  if (index === -1) return failure(404, `no ${kind} ${id}`);
  if (method === "GET") return envelope(view(state, kind, items[index]!));
  if (method === "PUT") {
    const old = items[index]!;
    const item: Item = { ...(body as Record<string, unknown>), id: old.id };
    if (kind === "apps") item["aud"] = old["aud"];
    items[index] = item;
    save();
    return envelope(view(state, kind, item));
  }
  return failure(405, `the fake API doesn't serve ${method} on ${kind}`);
};

globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  const text = request.method === "GET" ? "" : await request.text();
  const body = text === "" ? null : JSON.parse(text);
  // cf's usage events (sent unless DO_NOT_TRACK is set) go nowhere.
  if (url.origin !== "https://api.cloudflare.com") return new Response(null, { status: 204 });
  appendFileSync(
    `${statePath}.requests`,
    `${JSON.stringify({ method: request.method, path: url.pathname + url.search, body })}\n`,
  );
  return serve(request.method, url, body);
};
