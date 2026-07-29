package view

import (
	"cmp"
	"fmt"
	"slices"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/db"
)

// ForestNode is a thing plus its ordered child_of subtree. Thing + Children give
// the nesting; consumers that surface "N/M done" (the TUI's subtreeProgress, the
// web client's forest fold) re-fold the subtree themselves, since they also need
// the freshest-descendant timestamp the same walk produces.
type ForestNode struct {
	Thing    db.Thing      `json:"thing"`
	Children []*ForestNode `json:"children,omitempty"`
	recency  string        // folded loaded-subtree activity; sort-only, not serialized
}

// Forest composes the whole project forest — every root and its child_of subtree
// — with each node's frontier derived. It is the shared assembly the web
// /api/forest handler renders directly; the CLI tree walks the same nodes but
// projects each from its db.Thing.
//
// scopes is the project filter, the same []string ListThings.Scope takes: a
// non-empty list restricts roots to those whose scopes contain one value
// (the root's whole subtree comes with it); nil/empty loads every project.
func Forest(conn *sqlite.Conn, scopes []string) ([]*ForestNode, error) {
	roots, err := db.ListRootThings(conn, scopes)
	if err != nil {
		return nil, fmt.Errorf("compose forest: list roots: %w", err)
	}
	out := make([]*ForestNode, len(roots))
	for i := range roots {
		node, err := subtree(conn, roots[i], 0, 0)
		if err != nil {
			return nil, err
		}
		out[i] = node
	}
	if err := foldForestRecency(conn, out); err != nil {
		return nil, err
	}
	return out, nil
}

// Subtree composes one root's child_of subtree, returning the node with its
// descendant tree. Each node's frontier is read straight off its db.Thing —
// db.ListRootThings, db.GetChildren, and db.GetThingByPrefix attach it while
// loading the thing. The recursive walk issues one child query per visited node
// below the depth cap, followed by a latest-comment lookup across the loaded
// nodes (chunked at SQLite's variable limit). Forest calls it per root; the CLI
// tree calls it on its single requested root, so the assembly lives in one place.
//
// Siblings at every level — and the roots themselves — are sorted with live
// things first, then by type (plan, task, note), priority descending,
// loaded-subtree recency descending, and id. Unfinished blocks prerequisites
// are then grouped immediately ahead of the highest-ranked unfinished sibling
// they enable. This is the single sibling order for every forest surface: the
// CLI tree, the TUI, and the web SPA all consume it, so they cannot drift.
//
// maxDepth caps how far the walk descends (and how far it queries children): the
// root is depth 0, so maxDepth 1 stops after the root's direct children; 0 means
// unlimited. The cap gates the db round-trips, not just the output, so a shallow
// `tree --depth N` doesn't load the whole subtree.
//
// root must arrive with its frontier attached, as db.ListRootThings,
// db.GetChildren, and db.GetThingByPrefix all return it — each bulk-populates
// Frontier/FrontierReasons from the things_frontier view, so the walk reads the
// value without a per-node round-trip.
func Subtree(conn *sqlite.Conn, root db.Thing, maxDepth int) (*ForestNode, error) {
	node, err := subtree(conn, root, 0, maxDepth)
	if err != nil {
		return nil, err
	}
	if err := foldForestRecency(conn, []*ForestNode{node}); err != nil {
		return nil, err
	}
	return node, nil
}

func subtree(conn *sqlite.Conn, t db.Thing, depth, maxDepth int) (*ForestNode, error) {
	// t arrives with Frontier/FrontierReasons and goals already attached —
	// ListRootThings, GetChildren, and GetThingByPrefix bulk-load them alongside
	// properties and edges, so the current node needs no separate hydration query.
	node := &ForestNode{Thing: t}
	if maxDepth > 0 && depth >= maxDepth {
		return node, nil
	}
	children, err := db.GetChildren(conn, t.ID)
	if err != nil {
		return nil, fmt.Errorf("compose forest: children of %s: %w", t.ID, err)
	}
	for i := range children {
		child, err := subtree(conn, children[i], depth+1, maxDepth)
		if err != nil {
			return nil, err
		}
		node.Children = append(node.Children, child)
	}
	return node, nil
}

func foldForestRecency(conn *sqlite.Conn, roots []*ForestNode) error {
	ids := []string{}
	var collect func(*ForestNode)
	collect = func(node *ForestNode) {
		ids = append(ids, node.Thing.ID)
		for _, child := range node.Children {
			collect(child)
		}
	}
	for _, root := range roots {
		collect(root)
	}

	latestComments, err := db.LatestCommentCreatedAt(conn, ids)
	if err != nil {
		return fmt.Errorf("compose forest: latest comments: %w", err)
	}
	var fold func(*ForestNode) string
	fold = func(node *ForestNode) string {
		recency := max(node.Thing.UpdatedAt, latestComments[node.Thing.ID])
		for _, child := range node.Children {
			recency = max(recency, fold(child))
		}
		node.recency = recency
		sortForestNodes(node.Children)
		return recency
	}
	for _, root := range roots {
		fold(root)
	}
	sortForestNodes(roots)
	return nil
}

func terminalOrder(status db.Status) int {
	switch status {
	case db.StatusDone, db.StatusCanceled:
		return 1
	default:
		return 0
	}
}

func typeOrder(thingType db.Type) int {
	switch thingType {
	case db.TypePlan:
		return 0
	case db.TypeTask:
		return 1
	case db.TypeNote:
		return 2
	default:
		return 3
	}
}

// nodeRecency falls back to the row timestamp when the node has not gone through
// foldForestRecency.
func nodeRecency(node *ForestNode) string {
	if node.recency != "" {
		return node.recency
	}
	return node.Thing.UpdatedAt
}

// sortForestNodes orders siblings by live status, type (plan, task, note),
// priority descending, loaded-subtree recency descending, then id ascending for
// a stable base order. It then groups unfinished blocks prerequisites ahead of
// the highest-ranked unfinished sibling they enable. This is the one sibling
// order every forest surface consumes.
func sortForestNodes(nodes []*ForestNode) {
	slices.SortFunc(nodes, func(a, b *ForestNode) int {
		return cmp.Or(
			cmp.Compare(terminalOrder(a.Thing.Status), terminalOrder(b.Thing.Status)),
			cmp.Compare(typeOrder(a.Thing.Type), typeOrder(b.Thing.Type)),
			cmp.Compare(b.Thing.Priority, a.Thing.Priority),
			cmp.Compare(nodeRecency(b), nodeRecency(a)),
			cmp.Compare(a.Thing.ID, b.Thing.ID),
		)
	})
	placePrerequisites(nodes)
}

func placePrerequisites(nodes []*ForestNode) {
	if len(nodes) < 2 {
		return
	}
	byID := make(map[string]*ForestNode, len(nodes))
	baseIndex := make(map[string]int, len(nodes))
	for i, node := range nodes {
		byID[node.Thing.ID] = node
		baseIndex[node.Thing.ID] = i
	}

	prerequisites := make(map[string][]string, len(nodes))
	for _, source := range nodes {
		if terminalOrder(source.Thing.Status) != 0 || source.Thing.Edges == nil {
			continue
		}
		for _, target := range source.Thing.Edges.Outgoing[string(db.EdgeTypeBlocks)] {
			targetNode, sibling := byID[target.ID]
			if !sibling || terminalOrder(targetNode.Thing.Status) != 0 {
				continue
			}
			prerequisites[target.ID] = append(prerequisites[target.ID], source.Thing.ID)
		}
	}
	if len(prerequisites) == 0 {
		return
	}

	// Ignore every edge touching a cyclic component. Its members then keep their
	// base order, an incident edge cannot strand a non-cyclic sibling, and the
	// recursive emission below cannot loop through malformed historical data.
	cyclic := cyclicNodes(nodes, prerequisites)

	actualPrerequisites := make(map[string][]string, len(prerequisites))
	for dependentID, prerequisiteIDs := range prerequisites {
		if cyclic[dependentID] {
			continue
		}
		for _, prerequisiteID := range prerequisiteIDs {
			if !cyclic[prerequisiteID] {
				actualPrerequisites[dependentID] = append(actualPrerequisites[dependentID], prerequisiteID)
			}
		}
	}
	byBaseOrder := func(a, b string) int {
		return cmp.Compare(baseIndex[a], baseIndex[b])
	}
	for id := range byID {
		slices.SortFunc(actualPrerequisites[id], byBaseOrder)
	}

	// Direct prerequisites keep their base order. Add that order to a copy of
	// the dependency graph so one prerequisite path cannot jump ahead of an
	// earlier path feeding the same dependent.
	type orderingEdge struct {
		prerequisite string
		dependent    string
	}
	orderingPrerequisites := make(map[string][]string, len(actualPrerequisites))
	for id, prerequisiteIDs := range actualPrerequisites {
		orderingPrerequisites[id] = slices.Clone(prerequisiteIDs)
	}
	syntheticEdges := []orderingEdge{}
	for _, node := range nodes {
		prerequisiteIDs := actualPrerequisites[node.Thing.ID]
		for later := 1; later < len(prerequisiteIDs); later++ {
			edge := orderingEdge{
				prerequisite: prerequisiteIDs[later-1],
				dependent:    prerequisiteIDs[later],
			}
			if slices.Contains(orderingPrerequisites[edge.dependent], edge.prerequisite) {
				continue
			}
			orderingPrerequisites[edge.dependent] = append(
				orderingPrerequisites[edge.dependent], edge.prerequisite,
			)
			syntheticEdges = append(syntheticEdges, edge)
		}
	}

	// A dependency chain can require the reverse order. If the added ordering
	// edges make a cycle, discard the conflicting edges in that component and let
	// the real prerequisite direction win.
	orderingCyclic := cyclicNodes(nodes, orderingPrerequisites)
	if len(orderingCyclic) > 0 {
		orderingPrerequisites = make(map[string][]string, len(actualPrerequisites))
		for id, prerequisiteIDs := range actualPrerequisites {
			orderingPrerequisites[id] = slices.Clone(prerequisiteIDs)
		}
		for _, edge := range syntheticEdges {
			if orderingCyclic[edge.prerequisite] && orderingCyclic[edge.dependent] {
				continue
			}
			orderingPrerequisites[edge.dependent] = append(
				orderingPrerequisites[edge.dependent], edge.prerequisite,
			)
		}
	}

	orderingDependents := make(map[string][]string, len(nodes))
	for dependentID, prerequisiteIDs := range orderingPrerequisites {
		for _, prerequisiteID := range prerequisiteIDs {
			orderingDependents[prerequisiteID] = append(orderingDependents[prerequisiteID], dependentID)
		}
	}
	for id := range byID {
		slices.SortFunc(orderingPrerequisites[id], byBaseOrder)
		slices.SortFunc(orderingDependents[id], byBaseOrder)
	}

	adjacent := make(map[string][]string, len(nodes))
	for dependentID, prerequisiteIDs := range orderingPrerequisites {
		for _, prerequisiteID := range prerequisiteIDs {
			adjacent[prerequisiteID] = append(adjacent[prerequisiteID], dependentID)
			adjacent[dependentID] = append(adjacent[dependentID], prerequisiteID)
		}
	}

	// A prerequisite that ranks above its dependent waits for the dependency
	// thread's highest-ranked dependent. Independent components still keep their
	// own base positions instead of moving beside an earlier prerequisite.
	componentAnchor := make(map[string]int, len(nodes))
	visited := make(map[string]bool, len(nodes))
	for _, node := range nodes {
		if visited[node.Thing.ID] {
			continue
		}
		anchor := len(nodes)
		members := []string{}
		stack := []string{node.Thing.ID}
		for len(stack) > 0 {
			last := len(stack) - 1
			id := stack[last]
			stack = stack[:last]
			if visited[id] {
				continue
			}
			visited[id] = true
			members = append(members, id)
			if len(actualPrerequisites[id]) > 0 {
				anchor = min(anchor, baseIndex[id])
			}
			stack = append(stack, adjacent[id]...)
		}
		if anchor == len(nodes) {
			anchor = baseIndex[node.Thing.ID]
		}
		for _, id := range members {
			componentAnchor[id] = anchor
		}
	}

	ordered := make([]*ForestNode, 0, len(nodes))
	emitted := make(map[string]bool, len(nodes))
	remainingPrerequisites := make(map[string]int, len(orderingPrerequisites))
	for id, prerequisiteIDs := range orderingPrerequisites {
		remainingPrerequisites[id] = len(prerequisiteIDs)
	}

	// Resolve prerequisites in base order. Once a node is emitted, follow any
	// newly-ready dependent that ranked ahead of the dependent currently being
	// resolved. The ordering edges above keep a fan-in path from jumping ahead of
	// an earlier prerequisite, while this threshold leaves independent work
	// between separately ranked branches of a shared prerequisite.
	var emit func(string, int)
	emit = func(id string, before int) {
		if emitted[id] {
			return
		}
		for _, prerequisiteID := range orderingPrerequisites[id] {
			emit(prerequisiteID, baseIndex[id])
		}
		emitted[id] = true
		ordered = append(ordered, byID[id])
		for _, dependentID := range orderingDependents[id] {
			remainingPrerequisites[dependentID]--
			if baseIndex[dependentID] >= before || remainingPrerequisites[dependentID] != 0 {
				continue
			}
			emit(dependentID, len(nodes))
		}
	}
	for _, node := range nodes {
		id := node.Thing.ID
		if emitted[id] || baseIndex[id] < componentAnchor[id] {
			continue
		}
		emit(id, len(nodes))
	}
	copy(nodes, ordered)
}

func cyclicNodes(nodes []*ForestNode, prerequisites map[string][]string) map[string]bool {
	indices := make(map[string]int, len(nodes))
	lowLinks := make(map[string]int, len(nodes))
	onStack := make(map[string]bool, len(nodes))
	stack := make([]string, 0, len(nodes))
	cyclic := make(map[string]bool)
	nextIndex := 1

	var connect func(string)
	connect = func(id string) {
		indices[id] = nextIndex
		lowLinks[id] = nextIndex
		nextIndex++
		stack = append(stack, id)
		onStack[id] = true

		for _, prerequisiteID := range prerequisites[id] {
			if indices[prerequisiteID] == 0 {
				connect(prerequisiteID)
				lowLinks[id] = min(lowLinks[id], lowLinks[prerequisiteID])
				continue
			}
			if onStack[prerequisiteID] {
				lowLinks[id] = min(lowLinks[id], indices[prerequisiteID])
			}
		}
		if lowLinks[id] != indices[id] {
			return
		}

		component := []string{}
		for {
			last := len(stack) - 1
			member := stack[last]
			stack = stack[:last]
			onStack[member] = false
			component = append(component, member)
			if member == id {
				break
			}
		}
		selfCycle := slices.Contains(prerequisites[id], id)
		if len(component) > 1 || selfCycle {
			for _, member := range component {
				cyclic[member] = true
			}
		}
	}

	for _, node := range nodes {
		if indices[node.Thing.ID] == 0 {
			connect(node.Thing.ID)
		}
	}
	return cyclic
}
