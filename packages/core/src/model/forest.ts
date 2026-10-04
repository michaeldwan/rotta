import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { ThingId } from "../ThingId.ts";
import type { ThingRecord } from "./records.ts";
import { attachDetails, idSet, thingColumns, toRecord, type ThingRow } from "./things.ts";

// The child_of subtree under a thing, as tree renders it. Siblings sort live
// before closed, plans before tasks before notes, then by newest activity in
// the subtree (update or comment), then id. After that sort, an open sibling
// that blocks another open sibling is moved ahead of it.

export interface ForestNode {
  readonly thing: ThingRecord;
  readonly children: Array<ForestNode>;
  /** Newest activity in the loaded subtree, epoch ms; sort-only. */
  recency: number;
}

/** The live child_of children of a thing, with their details, oldest first. */
const loadChildren = (parent: ThingId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const rows = yield* sql<ThingRow>`
      SELECT ${sql.literal(thingColumns("t"))} FROM things_live t
      JOIN edges_live e ON e.source_id = t.id
      WHERE e.target_id = ${parent} AND e.type = 'child_of'
      ORDER BY t.created_at, t.id
    `;
    const things = rows.map(toRecord);
    yield* attachDetails(things, { edges: true });
    return things;
  });

/**
 * Walks child_of down from thing. `path` holds the ids from the root down to
 * thing's parent: link refuses a child_of cycle, but imported data can carry
 * one, so a child already on the path is shown without its children.
 */
const walk = (
  thing: ThingRecord,
  depth: number,
  maxDepth: number,
  path: ReadonlySet<ThingId>,
): Effect.Effect<ForestNode, SqlError, SqlClient> =>
  Effect.gen(function* () {
    const node: ForestNode = { thing, children: [], recency: 0 };
    if ((maxDepth > 0 && depth >= maxDepth) || path.has(thing.id)) {
      return node;
    }
    const below = new Set(path).add(thing.id);
    for (const child of yield* loadChildren(thing.id)) {
      node.children.push(yield* walk(child, depth + 1, maxDepth, below));
    }
    return node;
  });

/** Every thing in a loaded subtree, root first, depth first. */
export const subtreeThings = (node: ForestNode, into: Array<ThingRecord> = []) => {
  into.push(node.thing);
  for (const child of node.children) subtreeThings(child, into);
  return into;
};

/** The subtree under root, maxDepth levels deep (0 for all), with siblings in display order. */
export const subtree = (root: ThingRecord, maxDepth: number) =>
  Effect.gen(function* () {
    const node = yield* walk(root, 0, maxDepth, new Set());
    const ids = subtreeThings(node).map((thing) => thing.id);
    const sql = yield* SqlClient;
    const latest = new Map(
      (yield* sql<{ readonly thing_id: number; readonly latest: number }>`
        SELECT thing_id, MAX(created_at) AS latest FROM comments
        WHERE deleted_at IS NULL AND thing_id IN (SELECT value FROM json_each(${idSet(ids)}))
        GROUP BY thing_id
      `).map((row) => [row.thing_id, row.latest]),
    );
    const fold = (n: ForestNode): number => {
      let recency = Math.max(n.thing.updatedAtMs, latest.get(n.thing.id) ?? 0);
      for (const child of n.children) recency = Math.max(recency, fold(child));
      n.recency = recency;
      sortNodes(n.children);
      return recency;
    };
    fold(node);
    return node;
  });

const terminalOrder = (node: ForestNode) =>
  node.thing.status === "done" || node.thing.status === "canceled" ? 1 : 0;

const typeOrder = (node: ForestNode) =>
  node.thing.type === "plan"
    ? 0
    : node.thing.type === "task"
      ? 1
      : node.thing.type === "note"
        ? 2
        : 3;

/** Sorts siblings in place into display order. */
export const sortNodes = (nodes: Array<ForestNode>) => {
  nodes.sort(
    (a, b) =>
      terminalOrder(a) - terminalOrder(b) ||
      typeOrder(a) - typeOrder(b) ||
      b.recency - a.recency ||
      a.thing.id - b.thing.id,
  );
  placePrerequisites(nodes);
};

/** The ids in each strongly connected component of more than one node, or with a self-edge. */
const cyclicNodes = (
  nodes: ReadonlyArray<ForestNode>,
  prerequisites: ReadonlyMap<ThingId, ReadonlyArray<ThingId>>,
) => {
  const index = new Map<ThingId, number>();
  const low = new Map<ThingId, number>();
  const onStack = new Set<ThingId>();
  const stack: Array<ThingId> = [];
  const cyclic = new Set<ThingId>();
  let next = 1;
  const connect = (id: ThingId) => {
    index.set(id, next);
    low.set(id, next);
    next++;
    stack.push(id);
    onStack.add(id);
    for (const p of prerequisites.get(id) ?? []) {
      if (!index.has(p)) {
        connect(p);
        low.set(id, Math.min(low.get(id)!, low.get(p)!));
      } else if (onStack.has(p)) {
        low.set(id, Math.min(low.get(id)!, index.get(p)!));
      }
    }
    if (low.get(id) !== index.get(id)) return;
    const component: Array<ThingId> = [];
    for (;;) {
      const member = stack.pop()!;
      onStack.delete(member);
      component.push(member);
      if (member === id) break;
    }
    const selfCycle = (prerequisites.get(id) ?? []).includes(id);
    if (component.length > 1 || selfCycle) {
      for (const member of component) cyclic.add(member);
    }
  };
  for (const node of nodes) {
    if (!index.has(node.thing.id)) connect(node.thing.id);
  }
  return cyclic;
};

const cloneMap = (m: ReadonlyMap<ThingId, ReadonlyArray<ThingId>>) =>
  new Map([...m].map(([k, v]) => [k, [...v]]));

/**
 * Moves each open sibling that blocks another open sibling ahead of it, keeping
 * the base order otherwise. A dependent's several prerequisites keep their base
 * order among themselves, and blocks cycles are left where the sort put them.
 */
const placePrerequisites = (nodes: Array<ForestNode>) => {
  if (nodes.length < 2) return;
  const byId = new Map(nodes.map((n) => [n.thing.id, n]));
  const baseIndex = new Map(nodes.map((n, i) => [n.thing.id, i]));

  const prerequisites = new Map<ThingId, Array<ThingId>>();
  for (const source of nodes) {
    if (terminalOrder(source) !== 0) continue;
    for (const target of source.thing.edges?.outgoing?.["blocks"] ?? []) {
      const targetNode = byId.get(target.id);
      if (targetNode === undefined || terminalOrder(targetNode) !== 0) continue;
      const list = prerequisites.get(target.id) ?? [];
      list.push(source.thing.id);
      prerequisites.set(target.id, list);
    }
  }
  if (prerequisites.size === 0) return;

  const cyclic = cyclicNodes(nodes, prerequisites);
  const byBase = (a: ThingId, b: ThingId) => baseIndex.get(a)! - baseIndex.get(b)!;
  const actual = new Map<ThingId, Array<ThingId>>();
  for (const [dependent, prereqs] of prerequisites) {
    if (cyclic.has(dependent)) continue;
    for (const p of prereqs) {
      if (cyclic.has(p)) continue;
      const list = actual.get(dependent) ?? [];
      list.push(p);
      actual.set(dependent, list);
    }
  }
  for (const list of actual.values()) list.sort(byBase);

  // Chain a dependent's prerequisites in base order, so they keep it.
  let ordering = cloneMap(actual);
  const synthetic: Array<{ prerequisite: ThingId; dependent: ThingId }> = [];
  for (const node of nodes) {
    const prereqs = actual.get(node.thing.id) ?? [];
    for (let later = 1; later < prereqs.length; later++) {
      const edge = { prerequisite: prereqs[later - 1]!, dependent: prereqs[later]! };
      const existing = ordering.get(edge.dependent) ?? [];
      if (existing.includes(edge.prerequisite)) continue;
      existing.push(edge.prerequisite);
      ordering.set(edge.dependent, existing);
      synthetic.push(edge);
    }
  }
  const orderingCyclic = cyclicNodes(nodes, ordering);
  if (orderingCyclic.size > 0) {
    ordering = cloneMap(actual);
    for (const edge of synthetic) {
      if (orderingCyclic.has(edge.prerequisite) && orderingCyclic.has(edge.dependent)) continue;
      const list = ordering.get(edge.dependent) ?? [];
      list.push(edge.prerequisite);
      ordering.set(edge.dependent, list);
    }
  }

  const dependents = new Map<ThingId, Array<ThingId>>();
  for (const [dependent, prereqs] of ordering) {
    for (const p of prereqs) {
      const list = dependents.get(p) ?? [];
      list.push(dependent);
      dependents.set(p, list);
    }
  }
  for (const list of ordering.values()) list.sort(byBase);
  for (const list of dependents.values()) list.sort(byBase);

  // Each connected group of related siblings is anchored at the base position
  // of its first member that has a prerequisite.
  const adjacent = new Map<ThingId, Array<ThingId>>();
  for (const [dependent, prereqs] of ordering) {
    for (const p of prereqs) {
      (adjacent.get(p) ?? adjacent.set(p, []).get(p)!).push(dependent);
      (adjacent.get(dependent) ?? adjacent.set(dependent, []).get(dependent)!).push(p);
    }
  }
  const anchor = new Map<ThingId, number>();
  const visited = new Set<ThingId>();
  for (const node of nodes) {
    if (visited.has(node.thing.id)) continue;
    let at = nodes.length;
    const members: Array<ThingId> = [];
    const stack = [node.thing.id];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (visited.has(id)) continue;
      visited.add(id);
      members.push(id);
      if ((actual.get(id) ?? []).length > 0) at = Math.min(at, baseIndex.get(id)!);
      stack.push(...(adjacent.get(id) ?? []));
    }
    if (at === nodes.length) at = baseIndex.get(node.thing.id)!;
    for (const id of members) anchor.set(id, at);
  }

  const ordered: Array<ForestNode> = [];
  const emitted = new Set<ThingId>();
  const remaining = new Map([...ordering].map(([id, prereqs]) => [id, prereqs.length]));
  const emit = (id: ThingId, before: number) => {
    if (emitted.has(id)) return;
    for (const p of ordering.get(id) ?? []) emit(p, baseIndex.get(id)!);
    emitted.add(id);
    ordered.push(byId.get(id)!);
    for (const dependent of dependents.get(id) ?? []) {
      remaining.set(dependent, (remaining.get(dependent) ?? 0) - 1);
      if (baseIndex.get(dependent)! >= before || remaining.get(dependent) !== 0) continue;
      emit(dependent, nodes.length);
    }
  };
  for (const node of nodes) {
    const id = node.thing.id;
    if (emitted.has(id) || baseIndex.get(id)! < anchor.get(id)!) continue;
    emit(id, nodes.length);
  }
  for (const node of nodes) {
    if (!emitted.has(node.thing.id)) ordered.push(node);
  }
  nodes.splice(0, nodes.length, ...ordered);
};
