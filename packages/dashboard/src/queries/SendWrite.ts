import {
  ApiErrorBody,
  ApproveResponse,
  BatchWriteResponse,
  Comment,
  ReleaseResponse,
  WriteResult,
} from "#domain/Api";
import { apiBase } from "#domain/Location";
import { WriteDone, WriteRefused, WriteRequest, type WrittenThing } from "#domain/Write";
import { Command } from "@effect/ui";
import { Effect, Option, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ListProjects } from "./ListProjects.ts";
import { ThingDetail } from "./ThingDetail.ts";
import { ThingList } from "./ThingList.ts";

// Sends one write to the write API (packages/server/src/dashboard.ts) and
// says what it did, or why the server refused it. Every run, landed or
// refused, refetches the project's list, every open thing and the projects'
// counts; the shell's `RefreshProject` would also do so once it sees the new
// data version, but this way the page doesn't wait for the next poll.
//
// Several areas issue it, so it returns its own result and each caller maps
// it to its messages with `Command.match`.

const errorBody = Schema.decodeUnknownOption(ApiErrorBody);

type Written = typeof WriteResult.Type;

const writtenThing = (thing: Written): WrittenThing => ({
  id: thing.id,
  title: thing.title,
  type: thing.type,
  status: thing.status,
});

/** What a set of written things did, from their effects. */
const doneOf = (things: ReadonlyArray<Written>, skipped = 0): WriteDone => {
  const effects = things.flatMap((thing) => thing.effects ?? []);
  return {
    things: things.map(writtenThing),
    movedNotes: effects
      .filter((effect) => effect.relation === "reparented_note")
      .map((effect) => effect.record.id),
    cascaded: effects
      .filter((effect) => effect.relation === "cascaded_descendant")
      .map((effect) => effect.record.id),
    skipped,
  };
};

/** A refused response as a `WriteRefused`: the server's reason and code, and a conflict's detail. */
const refused = (response: HttpClientResponse.HttpClientResponse) =>
  response.json.pipe(
    Effect.option,
    Effect.flatMap((body) =>
      Effect.fail(
        Option.match(Option.flatMap(body, errorBody), {
          onNone: () =>
            new WriteRefused({
              message: `the server answered ${response.status}`,
              code: "http",
              status: response.status,
            }),
          onSome: (error) =>
            new WriteRefused({
              message: error.error,
              code: error.code,
              status: response.status,
              ...(error.code === "conflict" ? { conflict: error.detail } : {}),
            }),
        }),
      ),
    ),
  );

/** POSTs `body` as JSON to a path of the project's API and decodes the answer with `schema`. */
const post =
  (client: HttpClient.HttpClient, project: string) =>
  <A, I>(path: string, body: unknown, schema: Schema.Codec<A, I>) =>
    Effect.gen(function* () {
      const response = yield* client.execute(
        HttpClientRequest.post(`${apiBase(project)}/${path}`).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.bodyJsonUnsafe(body),
        ),
      );
      if (response.status < 200 || response.status >= 300) return yield* refused(response);
      return yield* HttpClientResponse.schemaBodyJson(schema)(response);
    }).pipe(
      Effect.mapError((error) =>
        error instanceof WriteRefused
          ? error
          : new WriteRefused({ message: error.message, code: "network" }),
      ),
    );

/** The body of a write, without the fields the request leaves unset. */
const sendRequest = (
  client: HttpClient.HttpClient,
  project: string,
  request: WriteRequest,
): Effect.Effect<WriteDone, WriteRefused> => {
  const send = post(client, project);
  const thing = (id: number, action: string) => `things/${id}/${action}`;
  switch (request._tag) {
    case "Move":
      return send(
        "move",
        { things: request.things, parent: request.parent },
        BatchWriteResponse,
      ).pipe(Effect.map(({ items }) => doneOf(items)));
    case "MakeTask":
      return send(
        "make-task",
        { things: request.things, ...(request.parent === null ? {} : { parent: request.parent }) },
        BatchWriteResponse,
      ).pipe(Effect.map(({ items }) => doneOf(items)));
    case "Close":
      return send(
        "close",
        { things: request.things, status: request.status, message: request.message },
        BatchWriteResponse,
      ).pipe(Effect.map(({ items }) => doneOf(items)));
    case "Reopen":
      // The API reopens one thing per request; an Undo of a batch sends one each, in order.
      return Effect.forEach(request.things, ({ id, from }) =>
        send(thing(id, "reopen"), { from }, WriteResult),
      ).pipe(Effect.map((items) => doneOf(items)));
    case "Approve":
      return send(
        thing(request.id, "approve"),
        { from: request.from, ...(request.goals === null ? {} : { goals: request.goals }) },
        ApproveResponse,
      ).pipe(Effect.map((result) => doneOf([result], result.skipped?.length ?? 0)));
    case "Comment":
      return send(thing(request.id, "comments"), { body: request.body }, Comment).pipe(
        Effect.as(doneOf([])),
      );
    case "Release":
      return send(thing(request.id, "release"), {}, ReleaseResponse).pipe(
        Effect.map((result) => doneOf([result])),
      );
    case "Create": {
      const subtype = request.subtype.trim();
      return send(
        "things",
        {
          title: request.title.trim(),
          type: request.type,
          ...(request.body.trim() === "" ? {} : { body: request.body }),
          ...(request.parent === null ? {} : { parent: request.parent }),
          ...(subtype === "" ? {} : { subtype }),
        },
        WriteResult,
      ).pipe(Effect.map((result) => doneOf([result])));
    }
  }
};

/**
 * Sends a write for a project. Its success is what the write did; its
 * failure the server's refusal. Issue it with
 * `SendWrite.make({ project, request }).pipe(Command.match({...}))`.
 */
export class SendWrite extends Command.Service<SendWrite>()("things/SendWrite", {
  args: { project: Schema.String, request: WriteRequest },
  success: WriteDone,
  error: WriteRefused,
  mode: "queue",
  invalidates: ({ project }) => [ThingList.entry({ project }), ThingDetail, ListProjects],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      return ({ project, request }: { readonly project: string; readonly request: WriteRequest }) =>
        sendRequest(client, project, request);
    }),
  );
}
