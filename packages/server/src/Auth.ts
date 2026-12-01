import { Effect } from "effect";
import type { HttpServerRequest, HttpServerResponse } from "effect/http";

export type AuthResult =
  | { readonly user: string }
  | { readonly response: HttpServerResponse.HttpServerResponse };

/** Request metadata available before routing. The request body belongs to the handler. */
export interface AuthRequest {
  readonly method: HttpServerRequest.HttpServerRequest["method"];
  readonly url: string;
  readonly headers: HttpServerRequest.HttpServerRequest["headers"];
}

/** Authenticates a request before the host hands it to the app. */
export interface AuthMiddleware<HostContext = void, Bindings = never> {
  /** Bindings the host needs to declare when it configures the deployment. */
  readonly bindings?: Bindings;
  /** The host can warn when it accepts requests without credentials. */
  readonly allowsAnonymous?: true;
  /** Host context can supply trusted runtime identity and binding values. */
  readonly authenticate: (request: AuthRequest, context: HostContext) => Effect.Effect<AuthResult>;
}

/** Records every request as the configured user. */
export const noAuth = ({ user }: { readonly user: string }): AuthMiddleware<unknown> => ({
  allowsAnonymous: true,
  authenticate: () => Effect.succeed({ user }),
});
