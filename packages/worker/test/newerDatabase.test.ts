import { migrationKeys } from "@rotta/core";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { createProject, mcp, request, tool, toolResult } from "./helpers.ts";

it("refuses a newer project on MCP and the dashboard API, leaving its schema intact", async () => {
  const user = "migration-reader@example.com";
  const project = "from-the-future";
  const stub = () => env.Project.getByName(project);
  const latest = migrationKeys.at(-1)![0];
  const future = latest + 1;

  await createProject(user, project);
  await toolResult(await tool(user, project, "create", { title: "from a newer build" }));
  await runInDurableObject(stub(), async (_instance, state) => {
    await state.storage.deleteAlarm();
    state.storage.sql.exec(
      "INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?, 'future')",
      future,
    );
    state.storage.sql.exec(
      "DROP VIEW frontier_reasons; CREATE VIEW frontier_reasons AS SELECT 1 AS thing_id",
    );
  });
  // Reopen the existing storage as an older build would, without a cached database.
  await abortAllDurableObjects();
  const schema = () =>
    runInDurableObject(stub(), (_instance, state) =>
      state.storage.sql.exec("SELECT type, name, sql FROM sqlite_schema ORDER BY name").toArray(),
    );
  const before = await schema();

  const response = await mcp(user, project, "server/discover");
  const body = (await response.json()) as { code: string; error: string };
  expect(response.status).toBe(500);
  expect(body.code).toBe("internal");
  expect(body.error).toContain(`migration ${future}`);
  expect(body.error).toContain(`latest migration ${latest}`);

  const api = await request("GET", `/${project}/-/api/things`, user);
  expect(api.status).toBe(500);
  expect(await api.json()).toEqual({ error: body.error, code: "internal" });

  expect(await schema()).toEqual(before);
});
