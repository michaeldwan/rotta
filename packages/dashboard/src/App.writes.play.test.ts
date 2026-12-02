import { Router } from "@effect/ui";
import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing";
import { Locator, TestHost } from "@effect/ui/testing";
import { assert, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { App } from "./App.ts";
import { AppRoute } from "./routes.ts";

// The writes in the app as it ships, over a fake of the write API that keeps
// its own things: it refuses a write naming a status a thing no longer has
// with the server's 409 `conflict`, as the real one does, writing nothing.

const at = "2026-12-01T12:00:00Z";

type Status = "open" | "done" | "canceled";

interface FakeThing {
  id: number;
  title: string;
  type: "note" | "task" | "plan";
  status: Status;
  frontier: string;
  updated_at: string;
  parent_ids?: Array<number>;
}

const initial = (): Array<FakeThing> => [
  {
    id: 1,
    title: "Ship the writes",
    type: "plan",
    status: "open",
    frontier: "reviewable",
    updated_at: "2026-12-01T09:00:00Z",
  },
  {
    id: 2,
    title: "Filed during the work",
    type: "note",
    status: "open",
    frontier: "open",
    updated_at: "2026-12-01T09:00:00Z",
    parent_ids: [1],
  },
  {
    id: 11,
    title: "Oldest note",
    type: "note",
    status: "open",
    frontier: "open",
    updated_at: "2026-12-01T10:00:00Z",
  },
  {
    id: 12,
    title: "Middle note",
    type: "note",
    status: "open",
    frontier: "open",
    updated_at: "2026-12-01T11:00:00Z",
  },
  {
    id: 13,
    title: "Newest note",
    type: "note",
    status: "open",
    frontier: "open",
    updated_at: "2026-12-01T12:00:00Z",
  },
];

/** The fake's store, which a test changes behind the page's back. */
interface Store {
  things: Array<FakeThing>;
  /** Every write the fake took, as `METHOD path`. */
  writes: Array<string>;
}

const json = (request: HttpClientRequest.HttpClientRequest, body: unknown, status = 200) =>
  HttpClientResponse.fromWeb(request, Response.json(body, { status }));

const bodyOf = (request: HttpClientRequest.HttpClientRequest): any =>
  request.body._tag === "Uint8Array"
    ? JSON.parse(new TextDecoder().decode(request.body.body))
    : undefined;

const asDetail = (thing: FakeThing) => ({ ...thing, body: "", created_at: at });

/** The 409 the server answers when a thing no longer has the status sent. */
const conflict = (thing: FakeThing, expected: Status) => ({
  error: `status conflict: expected "${expected}", current is "${thing.status}"`,
  code: "conflict",
  detail: { expected, current: thing.status, thing_id: thing.id },
});

/** Answers a write: refuses it whole when any `from` is stale, else applies it. */
const write = (store: Store, path: string, body: any): { status: number; body: unknown } => {
  const byId = (id: number) => store.things.find((thing) => thing.id === id)!;
  const seen: Array<{ id: number; from: Status }> =
    body.things ??
    (body.from === undefined ? [] : [{ id: Number(path.split("/")[1]), from: body.from }]);
  for (const { id, from } of seen) {
    const thing = byId(id);
    if (thing.status !== from) return { status: 409, body: conflict(thing, from) };
  }
  store.writes.push(path);
  const now = "2026-12-01T12:30:00Z";
  const effects: Array<unknown> = [];
  for (const { id } of seen) {
    const thing = byId(id);
    thing.updated_at = now;
    if (path === "close") {
      thing.status = body.status;
      thing.frontier = body.status;
      // Closing a plan takes its open notes out of it, to the inbox.
      for (const note of store.things.filter(
        (other) =>
          other.type === "note" && other.status === "open" && other.parent_ids?.includes(id),
      )) {
        delete note.parent_ids;
        effects.push({
          record: {
            id: note.id,
            title: note.title,
            status: "open",
            type: "note",
            removed_parents: [id],
          },
          relation: "reparented_note",
        });
      }
    }
    if (path === "make-task") {
      thing.type = "task";
      thing.frontier = "ready";
      if (body.parent !== undefined) thing.parent_ids = [body.parent];
    }
    if (path === "move") {
      if (body.parent === null) delete thing.parent_ids;
      else thing.parent_ids = [body.parent];
    }
    if (path.endsWith("/reopen")) {
      thing.status = "open";
      thing.frontier = thing.type === "note" ? "open" : "blocked";
    }
  }
  const items = seen.map(({ id }, i) => ({
    ...asDetail(byId(id)),
    ...(i === 0 && effects.length > 0 ? { effects } : {}),
  }));
  return { status: 200, body: path.endsWith("/reopen") ? items[0] : { items } };
};

const ServerFake = (store: Store) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) => {
      const path = url.pathname;
      if (request.method === "POST") {
        const answer = write(store, path.replace("/things/-/api/", ""), bodyOf(request));
        return Effect.succeed(json(request, answer.body, answer.status));
      }
      const one = /^\/things\/-\/api\/things\/(\d+)$/.exec(path);
      if (one !== null) {
        const thing = store.things.find((t) => t.id === Number(one[1]));
        return Effect.succeed(
          thing === undefined
            ? json(request, { error: "not found", code: "not_found" }, 404)
            : json(request, asDetail(thing)),
        );
      }
      const responses: Record<string, () => unknown> = {
        "/_/projects": () => ({ projects: [{ project: "things", aliases: [] }] }),
        "/_/status": () => ({ version: "dev", backups: [] }),
        "/things/-/api/meta": () => ({
          project: "things",
          statuses: [],
          frontiers: [],
          terminal: [],
          store: { path: "/dev", live: false },
          changes: "poll",
        }),
        "/things/-/api/version": () => ({ data_version: 1 }),
        "/things/-/api/things": () => ({ things: store.things.map((thing) => ({ ...thing })) }),
        "/things/-/api/search": () => ({ items: [], has_more: false }),
      };
      const body = responses[path]?.();
      return Effect.succeed(
        body === undefined
          ? json(request, { error: "not found", code: "not_found" }, 404)
          : json(request, body),
      );
    }).pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl("http://dashboard.test"))),
  );

const props = Effect.map(Router.props(AppRoute), ({ route }) => ({
  route,
  host: "dashboard.test",
  initialTheme: "system" as const,
  initialNow: Date.parse(at),
}));

const at_ = (url: string, store: Store) =>
  Layer.mergeAll(Router.memory({ routes: AppRoute, url }), ServerFake(store)).pipe(
    Layer.provideMerge(TestHost.layer()),
  );

const heading = (name: string) => HtmlLocator.role("heading", { name, level: 1 });
/** The toast saying exactly `text`. */
const toast = (text: string) =>
  Locator.inside(Locator.className("toast"), Locator.text(text, { exact: true }));

const thingOf = (store: Store, id: number) => store.things.find((thing) => thing.id === id)!;

const triage: Store = { things: initial(), writes: [] };

it.layer(at_("/things/-/12?view=inbox", triage), { buildPerTest: true })(
  "triage in the inbox",
  (it) => {
    it.effect("cancels with X and moves to the next note, then T makes that one a task", () =>
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, props);
        yield* play.expect(heading("Middle note")).toExist();
        yield* play.press("x");
        yield* play.expect(toast("Canceled T12")).toExist();
        assert.strictEqual(thingOf(triage, 12).status, "canceled");
        // The next note in the list, below the one canceled.
        yield* play.expect(heading("Oldest note")).toExist();

        // Undo reopens it.
        yield* play.click(HtmlLocator.role("button", { name: "Undo" }));
        yield* play.expect(toast("Undone. Reopened T12.")).toExist();
        assert.strictEqual(thingOf(triage, 12).status, "open");

        // A note in the inbox becomes a task under a plan chosen in the picker.
        yield* play.press("t");
        const picker = HtmlLocator.role("dialog", { name: "Make T11 a task under a plan" });
        yield* play.expect(picker).toExist();
        yield* play.click(HtmlLocator.role("option", { name: /^T1 Ship the writes/ }));
        yield* play.expect(toast("T11 is a task now under T1")).toExist();
        yield* play.expect(picker).toBeAbsent();
        assert.deepStrictEqual(
          [thingOf(triage, 11).type, thingOf(triage, 11).parent_ids],
          ["task", [1]],
        );
        // The last note left, so the selection goes back up the list, to the
        // note above it: the reopen made T12 the newest change, at the top.
        yield* play.expect(heading("Newest note")).toExist();
      }),
    );
  },
);

const refused: Store = { things: initial(), writes: [] };

it.layer(at_("/things/-/13?view=inbox", refused), { buildPerTest: true })(
  "a batch the server refuses",
  (it) => {
    it.effect("writes nothing, says which note changed, and keeps the selection", () =>
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, props);
        yield* play.expect(heading("Newest note")).toExist();
        yield* play.change(HtmlLocator.role("checkbox", { name: "Select T12" }), { checked: true });
        yield* play.change(HtmlLocator.role("checkbox", { name: "Select T13" }), { checked: true });
        // Someone closes T12 behind the page.
        thingOf(refused, 12).status = "done";
        yield* play.click(
          Locator.inside(
            HtmlLocator.role("toolbar", { name: "Selected notes" }),
            HtmlLocator.role("button", { name: "Cancel" }),
          ),
        );
        yield* play
          .expect(
            toast(
              "T12 changed underneath this page: it is done now, not open. Nothing was written.",
            ),
          )
          .toExist();
        assert.deepStrictEqual(refused.writes, []);
        assert.strictEqual(thingOf(refused, 13).status, "open");
        yield* play.expect(HtmlLocator.role("button", { name: "Undo" })).toBeAbsent();
        yield* play.expect(heading("Newest note")).toExist();
      }),
    );
  },
);

const closing: Store = { things: initial(), writes: [] };

it.layer(at_("/things/-/1?view=needs-you", closing), { buildPerTest: true })(
  "a close that conflicts",
  (it) => {
    it.effect("writes nothing, names what the plan is now, and shows it", () =>
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, props);
        yield* play.expect(heading("Ship the writes")).toExist();
        yield* play.click(HtmlLocator.role("button", { name: "Close plan…" }));
        yield* play.expect(Locator.text("Its 1 open note moves to the inbox.")).toExist();
        // Someone cancels it behind the page.
        thingOf(closing, 1).status = "canceled";
        thingOf(closing, 1).frontier = "canceled";
        yield* play.click(HtmlLocator.role("button", { name: /^Close plan$/ }));
        yield* play
          .expect(
            toast(
              "T1 changed underneath this page: it is canceled now, not open. Nothing was written.",
            ),
          )
          .toExist();
        assert.deepStrictEqual(closing.writes, []);
        assert.deepStrictEqual(thingOf(closing, 2).parent_ids, [1]);
        // The refusal refetched the page, which shows it canceled.
        yield* play.expect(HtmlLocator.role("button", { name: "Reopen" })).toExist();
      }),
    );
  },
);

const closed: Store = { things: initial(), writes: [] };

it.layer(at_("/things/-/1?view=needs-you", closed), { buildPerTest: true })(
  "closing a reviewable plan",
  (it) => {
    it.effect("moves its open notes to the inbox, and Undo reopens it but leaves them", () =>
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, props);
        yield* play.expect(heading("Ship the writes")).toExist();
        yield* play.click(HtmlLocator.role("button", { name: "Close plan…" }));
        yield* play.click(HtmlLocator.role("button", { name: /^Close plan$/ }));
        yield* play.expect(toast("Closed T1. 1 open note moved to the inbox")).toExist();
        assert.strictEqual(thingOf(closed, 1).status, "done");
        assert.strictEqual(thingOf(closed, 2).parent_ids, undefined);
        yield* play.click(HtmlLocator.role("button", { name: "Undo" }));
        yield* play
          .expect(toast("Undone. Reopened T1. Its open note stays in the inbox."))
          .toExist();
        assert.strictEqual(thingOf(closed, 1).status, "open");
        assert.strictEqual(thingOf(closed, 2).parent_ids, undefined);
      }),
    );
  },
);
