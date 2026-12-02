import { ApiError, ApiErrorBody } from "#domain/Api";
import { Effect, Option, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

// The one way the queries read the server: GET a path, decode the body
// through the core's Schema, and turn any failure into an `ApiError` that
// carries the server's own message (`{error, code}`) and the HTTP status.

const errorBody = Schema.decodeUnknownOption(ApiErrorBody);

/** A failed response as an `ApiError`: the server's message when its body is the error shape, else the status. */
const failed = (response: HttpClientResponse.HttpClientResponse): Effect.Effect<never, ApiError> =>
  response.json.pipe(
    Effect.option,
    Effect.flatMap((body) =>
      Effect.fail(
        new ApiError({
          message: Option.match(Option.flatMap(body, errorBody), {
            onNone: () => `the server answered ${response.status}`,
            onSome: ({ error }) => error,
          }),
          status: response.status,
        }),
      ),
    ),
  );

/** A reader of the server's JSON: GET `path` with `client` and decode the body with `schema`. */
export const getJson =
  (client: HttpClient.HttpClient) =>
  <A, I>(path: string, schema: Schema.Codec<A, I>): Effect.Effect<A, ApiError> =>
    Effect.gen(function* () {
      const response = yield* client.get(path, { acceptJson: true });
      if (response.status < 200 || response.status >= 300) return yield* failed(response);
      return yield* HttpClientResponse.schemaBodyJson(schema)(response);
    }).pipe(
      Effect.mapError((error) =>
        error instanceof ApiError ? error : new ApiError({ message: error.message }),
      ),
    );

/** The fetcher's reader, built once per Layer from the app's HTTP client. */
export const reader = Effect.gen(function* () {
  return getJson(yield* HttpClient.HttpClient);
});
