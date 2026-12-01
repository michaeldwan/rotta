import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { noAuth, serve, sqlite } from "@michaeldwan/things";

NodeRuntime.runMain(
  serve({
    store: sqlite(process.env.THINGS_DIR ?? "./data"),
    auth: noAuth({ user: process.env.THINGS_USER ?? "operator" }),
    port: Number(process.env.THINGS_WEB_PORT ?? 7720),
  }),
);
