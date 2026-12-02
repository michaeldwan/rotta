import { Router } from "@effect/ui";
import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing";
import { Locator, TestHost } from "@effect/ui/testing";
import { it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { App } from "../App.ts";
import { AppRoute } from "../routes.ts";

// The overlays in the app as it ships, over a fake of the server's API that
// answers the search as the server does: recent things for a blank query,
// title matches otherwise, `has_more` past `limit`; and creates what capture
// saves.

const at = "2026-12-01T12:00:00Z";
const limit = 3;

const things = [
  { id: 1, title: "Ship the shell", type: "plan", status: "open", frontier: "reviewable" },
  {
    id: 2,
    title: "Ship the palette",
    type: "task",
    status: "open",
    frontier: "ready",
    parent_ids: [1],
  },
  { id: 3, title: "A stray thought", type: "note", status: "open", frontier: "open" },
  { id: 4, title: "Ship the old dashboard", type: "plan", status: "done", frontier: "done" },
  { id: 5, title: "Ship a fix", type: "task", status: "open", frontier: "ready", parent_ids: [4] },
].map((thing) => ({ ...thing, updated_at: at }));

const asFound = (thing: (typeof things)[number]) => ({ ...thing, body: "", created_at: at });

const search = (q: string) => {
  const words = q
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word !== "");
  const hits = things
    .filter((thing) => words.every((word) => thing.title.toLowerCase().includes(word)))
    .toReversed();
  return { items: hits.slice(0, limit).map(asFound), has_more: hits.length > limit };
};

const responses: Record<string, (url: URL) => unknown> = {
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
  "/things/-/api/things": () => ({ things }),
  "/things/-/api/search": (url) => search(url.searchParams.get("q") ?? ""),
};

/** What capture created, by id, as the server answers it. */
const created = new Map<number, ReturnType<typeof asFound>>();

/** Creates a thing from a capture's request body, as POST api/things does. */
const create = (request: HttpClientRequest.HttpClientRequest) => {
  const body =
    request.body._tag === "Uint8Array"
      ? JSON.parse(new TextDecoder().decode(request.body.body))
      : {};
  const id = 100 + created.size;
  const thing = {
    id,
    title: body.title,
    type: body.type ?? "note",
    status: "open",
    frontier: "open",
    updated_at: at,
    ...(body.parent === undefined ? {} : { parent_ids: [body.parent] }),
    body: body.body ?? "",
    created_at: at,
  };
  created.set(id, thing);
  return HttpClientResponse.fromWeb(request, Response.json(thing));
};

const ServerFake = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request, url) => {
    if (request.method === "POST" && url.pathname === "/things/-/api/things")
      return Effect.succeed(create(request));
    const one = /^\/things\/-\/api\/things\/(\d+)$/.exec(url.pathname);
    const thing = one === null ? undefined : things.find((t) => t.id === Number(one[1]));
    const body =
      one === null
        ? responses[url.pathname]?.(url)
        : thing === undefined
          ? created.get(Number(one[1]))
          : asFound(thing);
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        body === undefined
          ? Response.json({ error: "not found" }, { status: 404 })
          : Response.json(body),
      ),
    );
  }).pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl("http://dashboard.test"))),
);

const props = Effect.map(Router.props(AppRoute), ({ route }) => ({
  route,
  host: "dashboard.test",
  initialTheme: "system" as const,
  initialNow: Date.parse(at),
}));

const at_ = (url: string) =>
  Layer.mergeAll(Router.memory({ routes: AppRoute, url }), ServerFake).pipe(
    Layer.provideMerge(TestHost.layer()),
  );

const palette = HtmlLocator.role("dialog", { name: "Search or jump" });
const input = HtmlLocator.role("combobox", { name: "Search titles and ids" });
const option = (name: RegExp) => HtmlLocator.role("option", { name });
const group = (name: string) => HtmlLocator.role("group", { name });

/** Lets the palette's debounced search fetch. */
const settleSearch = TestClock.adjust("200 millis");

it.layer(at_("/things/-/2"), { buildPerTest: true })("the palette", (it) => {
  it.effect("lists recent things before typing, then matches under the viewed plan first", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(App, props);
      yield* play.expect(HtmlLocator.role("heading", { name: "Ship the palette" })).toExist();
      yield* play.press("/");
      yield* settleSearch;
      yield* play.expect(palette).toExist();
      yield* play.expect(Locator.inside(group("Recent"), option(/Ship a fix/))).toExist();
      yield* play.expect(Locator.inside(group("Actions"), option(/Open the graph/))).toExist();

      yield* play.type(input, "ship");
      yield* settleSearch;
      // T2 is open and under T1, the plan being viewed; the others come after.
      yield* play.expect(Locator.inside(group("Under T1"), option(/^T2 /))).toExist();
      yield* play.expect(Locator.inside(group("Everywhere else"), option(/^T5 /))).toExist();
      yield* play
        .expect(Locator.inside(group("Everywhere else"), option(/^T4 .*, Done$/)))
        .toExist();
      // Five things match and the server sent three.
      yield* play
        .expect(Locator.text("Showing the first 3 matches. Add words to narrow them."))
        .toExist();
      yield* play.expect(option(/^T2 /)).toHaveAttribute("aria-selected", "true");

      // Down to the next match, and Enter opens it.
      yield* play.keydown(input, "ArrowDown");
      yield* play.expect(option(/^T5 /)).toHaveAttribute("aria-selected", "true");
      yield* play.expect(input).toHaveAttribute("aria-activedescendant", "palette-option-1");
      yield* play.keydown(input, "Enter");
      yield* play.expect(palette).toBeAbsent();
      yield* play.expect(HtmlLocator.role("heading", { name: "Ship a fix" })).toExist();
    }),
  );

  it.effect("runs an action, and Cmd-K closes it from its own field", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(App, props);
      yield* play.press("k", { meta: true });
      yield* play.type(input, "go inbox");
      yield* settleSearch;
      yield* play.expect(Locator.text("No match")).toExist();
      yield* play.click(option(/Go to Inbox/));
      yield* play.expect(palette).toBeAbsent();
      yield* play
        .expect(
          Locator.inside(
            HtmlLocator.role("complementary", { name: "Project" }),
            HtmlLocator.role("link", { name: /^Inbox/ }),
          ),
        )
        .toHaveAttribute("aria-current", "page");

      yield* play.press("k", { meta: true });
      yield* play.expect(palette).toExist();
      yield* play.press("k", { meta: true, editable: true });
      yield* play.expect(palette).toBeAbsent();
    }),
  );
});

it.layer(at_("/things"), { buildPerTest: true })("the global keys", (it) => {
  it.effect("open capture and help, and leave a field's typing alone", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(App, props);
      const capture = HtmlLocator.role("dialog", { name: "Capture" });
      const title = HtmlLocator.role("textbox", { name: "Title" });
      yield* play.press("c");
      yield* play.expect(capture).toExist();
      // Typing into capture's fields is typing: no key opens help, the
      // palette or a view.
      yield* play.focus(title);
      for (const key of ["?", "/", "1", "g", "c"]) {
        yield* play.press(key, { editable: true });
        yield* play.expectIgnored();
      }
      yield* play.expect(capture).toExist();
      yield* play.expect(HtmlLocator.role("dialog", { name: "Keys" })).toBeAbsent();
      yield* play.expect(palette).toBeAbsent();

      // A task needs a plan to go under.
      yield* play.type(title, "Write the tests");
      yield* play.click(HtmlLocator.role("button", { name: "Task" }));
      yield* play.click(HtmlLocator.role("button", { name: "Save" }));
      yield* play.expect(HtmlLocator.role("alert")).toHaveText("A task goes under a plan.");
      yield* play.change(HtmlLocator.role("combobox", { name: "Under" }), "1");
      yield* play.click(HtmlLocator.role("button", { name: "Save" }));
      // Saving creates it, says so in the toast, and opens it.
      yield* play
        .expect(Locator.inside(Locator.className("toast"), Locator.text("Saved T100 under T1")))
        .toExist();
      yield* play.expect(capture).toBeAbsent();
      yield* play
        .expect(HtmlLocator.role("heading", { name: "Write the tests", level: 1 }))
        .toExist();

      // Discarding a draft creates nothing.
      yield* play.press("c");
      yield* play.type(title, "Never saved");
      yield* play.click(HtmlLocator.role("button", { name: "Discard" }));
      yield* play.expect(capture).toBeAbsent();

      yield* play.press("?");
      const help = HtmlLocator.role("dialog", { name: "Keys" });
      yield* play.expect(Locator.inside(help, Locator.text("switch view"))).toExist();
      yield* play.expect(Locator.inside(help, Locator.text("⌘K or /"))).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Close" }));
      yield* play.expect(help).toBeAbsent();
    }),
  );
});
