import type { HttpServerRequest } from "effect/http";
import { HttpServerResponse } from "effect/http";

/** An error response in the shape every route answers with: `{error, code, detail?}`. */
export const errorResponse = (
  status: number,
  body: { readonly error: string; readonly code: string; readonly detail?: unknown },
) => HttpServerResponse.jsonUnsafe(body, { status });

const safeMethods = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Refuses a write (any method but GET, HEAD and OPTIONS) that a browser sent
 * from another origin, and a write whose body isn't JSON. Returns the refusal,
 * or `undefined` to let the request through.
 *
 * A browser names the requesting page's site in `Sec-Fetch-Site`, or, when too
 * old to send that, in `Origin`: a write is refused when `Sec-Fetch-Site` is
 * neither `same-origin` nor `none`, or, without it, when `Origin`'s host isn't
 * the request's `Host`. A request with neither header (curl, an MCP client)
 * isn't from a browser page and passes. Requiring `application/json` also keeps
 * a form from writing: a browser sends that type cross-origin only after a
 * preflight this server never answers. A DELETE with no body needs no content
 * type (a form can't send one), so a 2025-11-25 MCP client can end its session.
 */
export const refuseWrite = (
  request: HttpServerRequest.HttpServerRequest,
): HttpServerResponse.HttpServerResponse | undefined => {
  if (safeMethods.has(request.method)) return undefined;
  if (isCrossOrigin(request)) {
    return errorResponse(403, {
      error: "cross-origin write refused: the request came from a page on another site",
      code: "cross_origin",
    });
  }
  const length = request.headers["content-length"];
  const bodyless =
    (length === undefined || length === "0") && request.headers["transfer-encoding"] === undefined;
  if (request.method === "DELETE" && bodyless) return undefined;
  if (mediaType(request.headers["content-type"]) !== "application/json") {
    return errorResponse(415, {
      error: "a write needs Content-Type: application/json",
      code: "unsupported_media_type",
    });
  }
  return undefined;
};

const isCrossOrigin = (request: HttpServerRequest.HttpServerRequest): boolean =>
  isCrossSite(
    request.headers["sec-fetch-site"],
    request.headers["origin"],
    request.headers["host"],
  );

/**
 * Whether a browser sent a request from a page on another site, from its
 * `Sec-Fetch-Site` and `Origin` headers and the host it was sent to: the site
 * is neither `same-origin` nor `none`, or, without one, `Origin`'s host isn't
 * `host`. A request with neither header isn't from a browser page.
 */
export const isCrossSite = (
  site: string | undefined,
  origin: string | undefined,
  host: string | undefined,
): boolean => {
  if (site !== undefined) return site !== "same-origin" && site !== "none";
  if (origin === undefined) return false;
  try {
    return new URL(origin).host !== host;
  } catch {
    return true;
  }
};

const mediaType = (header: string | undefined): string | undefined =>
  header?.split(";")[0]?.trim().toLowerCase();

/**
 * Refuses a request whose `Host` the host doesn't serve: the defense against
 * DNS rebinding for a server on a fixed loopback port, where a page on another
 * site points its own name at 127.0.0.1 and so sends that name as `Host`.
 */
export const refuseHost = (
  request: HttpServerRequest.HttpServerRequest,
  allowHost: (host: string) => boolean,
): HttpServerResponse.HttpServerResponse | undefined =>
  allowHost(request.headers["host"] ?? "")
    ? undefined
    : errorResponse(403, { error: "forbidden: host not allowed", code: "forbidden_host" });

/** Whether `host` (a `Host` header value) names the loopback interface. */
export const isLoopbackHost = (host: string): boolean => {
  let name = host;
  if (name.startsWith("[")) {
    name = name.slice(1, name.indexOf("]"));
  } else if (name.split(":").length === 2) {
    name = name.split(":")[0]!;
  }
  return name === "localhost" || name === "127.0.0.1" || name === "::1";
};
