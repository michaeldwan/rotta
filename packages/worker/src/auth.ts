// Who sent a request. Cloudflare Access is the only way in: a browser, or an
// agent through Access's Managed OAuth, reaches the Worker with Access's
// signed token in `Cf-Access-Jwt-Assertion`. It is verified here against the
// team's signing keys and the application's AUD tag, rather than trusted
// because Access sits in front: a route Access doesn't cover still can't be
// reached without it. The token's email names the person, and the
// deployment's people (PEOPLE) give the name their writes are recorded as.
import { isLoopbackHost } from "@things/server";
import type { Env } from "./env.ts";

const encoder = new TextEncoder();

const fromBase64url = (text: string) =>
  Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (char) =>
    char.charCodeAt(0),
  );

interface Jwk extends JsonWebKey {
  readonly kid?: string;
}

// The team's signing keys, by team, fetched at most once a minute per isolate.
const keyCache = new Map<string, { readonly keys: ReadonlyArray<Jwk>; readonly at: number }>();

const signingKeys = async (env: Env): Promise<ReadonlyArray<Jwk>> => {
  if (env.ACCESS_JWKS) return (JSON.parse(env.ACCESS_JWKS) as { keys: Array<Jwk> }).keys;
  const team = env.ACCESS_TEAM_DOMAIN!;
  const cached = keyCache.get(team);
  if (cached !== undefined && Date.now() - cached.at < 60_000) return cached.keys;
  const response = await fetch(`https://${team}/cdn-cgi/access/certs`);
  if (!response.ok) throw new Error(`fetch Access signing keys: HTTP ${response.status}`);
  const { keys } = (await response.json()) as { keys: Array<Jwk> };
  keyCache.set(team, { keys, at: Date.now() });
  return keys;
};

/**
 * The email in a valid Cloudflare Access token for this application, or
 * `undefined` for a token that's missing, malformed, badly signed, expired,
 * for another application or from another team.
 */
export const accessEmail = async (request: Request, env: Env): Promise<string | undefined> => {
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token || !env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return undefined;
  const [head, body, signature] = token.split(".");
  if (head === undefined || body === undefined || signature === undefined) return undefined;
  try {
    const header = JSON.parse(new TextDecoder().decode(fromBase64url(head))) as {
      alg?: string;
      kid?: string;
    };
    if (header.alg !== "RS256") return undefined;
    const jwk = (await signingKeys(env)).find((key) => key.kid === header.kid);
    if (jwk === undefined) return undefined;
    const key = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      fromBase64url(signature),
      encoder.encode(`${head}.${body}`),
    );
    if (!valid) return undefined;
    const claims = JSON.parse(new TextDecoder().decode(fromBase64url(body))) as {
      aud?: string | Array<string>;
      iss?: string;
      exp?: number;
      nbf?: number;
      email?: string;
    };
    const now = Date.now() / 1000;
    const audiences = typeof claims.aud === "string" ? [claims.aud] : (claims.aud ?? []);
    if (!audiences.includes(env.ACCESS_AUD)) return undefined;
    if (claims.iss !== `https://${env.ACCESS_TEAM_DOMAIN}`) return undefined;
    if (claims.exp === undefined || claims.exp < now) return undefined;
    if (claims.nbf !== undefined && claims.nbf > now + 60) return undefined;
    return claims.email;
  } catch {
    return undefined;
  }
};

/**
 * Local development's stand-in for Access: DEV_EMAIL, for a request to a
 * loopback address, and only while Access isn't configured, so a deployment
 * with Access set never honors it.
 */
export const devEmail = (request: Request, env: Env): string | undefined => {
  if (!env.DEV_EMAIL || env.ACCESS_TEAM_DOMAIN || env.ACCESS_AUD) return undefined;
  return isLoopbackHost(new URL(request.url).host) ? env.DEV_EMAIL : undefined;
};

// PEOPLE parsed, for the text it was parsed from.
let people: { readonly text: string; readonly names: ReadonlyMap<string, string> } | undefined;

/**
 * The name the deployment's people give `email`, ignoring case, or
 * `undefined` when it isn't one of theirs.
 */
export const personName = (email: string, env: Env): string | undefined => {
  const text = env.PEOPLE ?? "{}";
  if (people?.text !== text) {
    const names = JSON.parse(text) as Record<string, string>;
    people = {
      text,
      names: new Map(Object.entries(names).map(([key, name]) => [key.toLowerCase(), name])),
    };
  }
  return people.names.get(email.toLowerCase());
};
