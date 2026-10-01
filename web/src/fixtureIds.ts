// Test and specimen fixtures name their things with readable strings ("plan",
// "c1"), but a thing's id is an integer. tid turns a name into an id — the same
// id for the same name every time, within a run — and tname turns one back, so a
// fixture reads by name and an assertion can compare names.
const byName = new Map<string, number>();
const byId = new Map<number, string>();

export function tid(name: string): number {
  let id = byName.get(name);
  if (id === undefined) {
    id = byName.size + 1;
    byName.set(name, id);
    byId.set(id, name);
  }
  return id;
}

export function tname(id: number): string {
  return byId.get(id) ?? `#${id}`;
}

// Draft is a fixture under construction: the API's shapes are deeply readonly,
// and a fixture builder writes into them before handing them over.
export type Draft<T> = T extends readonly (infer E)[]
  ? Draft<E>[]
  : T extends object
    ? { -readonly [K in keyof T]: Draft<T[K]> }
    : T;
