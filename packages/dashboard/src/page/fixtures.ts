import type { ListThing, Thing } from "#domain/Api";

// Things for the page's tests: a list row and a detail read with only the
// fields a test cares about set.

export const at = "2026-12-01T12:00:00Z";

export const row = (id: number, fields: Partial<ListThing> = {}): ListThing => ({
  id,
  title: `Thing ${id}`,
  type: "task",
  status: "open",
  frontier: "ready",
  updated_at: at,
  ...fields,
});

export const detail = (id: number, fields: Partial<Thing> = {}): Thing => ({
  id,
  title: `Thing ${id}`,
  body: "",
  type: "plan",
  status: "open",
  frontier: "ready",
  created_at: at,
  updated_at: at,
  ...fields,
});
