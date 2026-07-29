package view

import (
	"slices"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/db"
)

func mkThing(t *testing.T, conn *sqlite.Conn, p db.CreateParams) db.Thing {
	t.Helper()
	thing, err := db.CreateThing(conn, p)
	require.NoError(t, err)
	return thing
}

func childOf(t *testing.T, conn *sqlite.Conn, childID, parentID string) {
	t.Helper()
	_, err := db.CreateEdge(conn, childID, parentID, db.CreateEdgeParams{Type: db.EdgeTypeChildOf})
	require.NoError(t, err)
}

func blocks(t *testing.T, conn *sqlite.Conn, prerequisiteID, dependentID string) {
	t.Helper()
	_, err := db.CreateEdge(conn, prerequisiteID, dependentID, db.CreateEdgeParams{Type: db.EdgeTypeBlocks})
	require.NoError(t, err)
}

func setUpdatedAt(t *testing.T, conn *sqlite.Conn, thingID string, timestamp int64) {
	t.Helper()
	require.NoError(t, db.Exec(conn, "UPDATE things SET updated_at = ? WHERE id = ?", timestamp, thingID))
}

func addCommentAt(t *testing.T, conn *sqlite.Conn, thingID string, timestamp int64) db.Comment {
	t.Helper()
	comment, err := db.CreateComment(conn, db.CreateCommentParams{Body: "activity"}, []string{thingID})
	require.NoError(t, err)
	require.NoError(t, db.Exec(conn, "UPDATE comments SET created_at = ? WHERE id = ?", timestamp, comment.ID))
	return comment
}

func TestForestNests(t *testing.T) {
	conn := testConn(t)

	// plan
	// ├── a
	// └── b
	//     └── c
	// The forest composes the child_of subtree under the single root; each node
	// carries its own ordered children.
	plan := mkThing(t, conn, db.CreateParams{Title: "plan"})
	a := mkThing(t, conn, db.CreateParams{Title: "a"})
	b := mkThing(t, conn, db.CreateParams{Title: "b"})
	c := mkThing(t, conn, db.CreateParams{Title: "c"})
	childOf(t, conn, a.ID, plan.ID)
	childOf(t, conn, b.ID, plan.ID)
	childOf(t, conn, c.ID, b.ID)

	forest, err := Forest(conn, nil)
	require.NoError(t, err)
	require.Len(t, forest, 1, "the plan is the only root")
	root := forest[0]
	assert.Equal(t, plan.ID, root.Thing.ID)
	require.Len(t, root.Children, 2, "plan has two direct children")

	byID := map[string]*ForestNode{}
	for _, child := range root.Children {
		byID[child.Thing.ID] = child
	}
	require.Contains(t, byID, a.ID)
	assert.Empty(t, byID[a.ID].Children, "leaf a has no children")
	require.Contains(t, byID, b.ID)
	require.Len(t, byID[b.ID].Children, 1, "b has one child (c)")
	assert.Equal(t, c.ID, byID[b.ID].Children[0].Thing.ID)
}

func TestForestReturnsMultipleRootsWithSubtrees(t *testing.T) {
	conn := testConn(t)

	// Two roots, each with its own subtree. Both come back, each carrying its
	// composed children. The two roots share a created_at ms, so the random id
	// tiebreak — not insertion order — decides their position; assert each root's
	// subtree by id rather than by slice position.
	//   first        second
	//   └── fa       └── sa
	first := mkThing(t, conn, db.CreateParams{Title: "first"})
	fa := mkThing(t, conn, db.CreateParams{Title: "fa"})
	childOf(t, conn, fa.ID, first.ID)
	second := mkThing(t, conn, db.CreateParams{Title: "second"})
	sa := mkThing(t, conn, db.CreateParams{Title: "sa"})
	childOf(t, conn, sa.ID, second.ID)

	forest, err := Forest(conn, nil)
	require.NoError(t, err)
	require.Len(t, forest, 2, "both roots come back")

	byID := map[string]*ForestNode{}
	for _, root := range forest {
		byID[root.Thing.ID] = root
	}
	require.Contains(t, byID, first.ID)
	require.Len(t, byID[first.ID].Children, 1, "first's subtree comes with it")
	assert.Equal(t, fa.ID, byID[first.ID].Children[0].Thing.ID)
	require.Contains(t, byID, second.ID)
	require.Len(t, byID[second.ID].Children, 1, "second's subtree comes with it")
	assert.Equal(t, sa.ID, byID[second.ID].Children[0].Thing.ID)
}

func TestSubtreeDepthCapPrunesChildren(t *testing.T) {
	conn := testConn(t)

	// root → child → grandchild. With maxDepth 1 the walk stops after the root's
	// direct children, so the boundary node (child, at the cap) has no Children —
	// it gates the round-trips, not just the output (Subtree's doc comment).
	root := mkThing(t, conn, db.CreateParams{Title: "root"})
	child := mkThing(t, conn, db.CreateParams{Title: "child"})
	grandchild := mkThing(t, conn, db.CreateParams{Title: "grandchild"})
	childOf(t, conn, child.ID, root.ID)
	childOf(t, conn, grandchild.ID, child.ID)

	node, err := Subtree(conn, root, 1)
	require.NoError(t, err)
	require.Len(t, node.Children, 1, "root's direct child is included")
	boundary := node.Children[0]
	assert.Equal(t, child.ID, boundary.Thing.ID)
	assert.Empty(t, boundary.Children, "the depth cap prunes the boundary node's children")
}

func TestForestDerivesFrontier(t *testing.T) {
	conn := testConn(t)

	// An open thing has no goal and no addressers, so its frontier mirrors
	// its status. The forest folds this derivation onto every node's Thing.
	mkThing(t, conn, db.CreateParams{Title: "lonely", Status: db.StatusOpen})

	forest, err := Forest(conn, nil)
	require.NoError(t, err)
	require.Len(t, forest, 1)
	assert.Equal(t, db.Frontier("open"), forest[0].Thing.Frontier,
		"an open root mirrors to frontier open")
}

func childTitles(node *ForestNode) []string {
	out := make([]string, len(node.Children))
	for i, c := range node.Children {
		out[i] = c.Thing.Title
	}
	return out
}

func TestSortForestNodesKeys(t *testing.T) {
	mk := func(id string, status db.Status, thingType db.Type, priority int, updatedAt string) *ForestNode {
		return &ForestNode{Thing: db.Thing{
			ID: id, Status: status, Type: thingType, Priority: priority, UpdatedAt: updatedAt,
		}}
	}
	ids := func(nodes []*ForestNode) []string {
		out := make([]string, len(nodes))
		for i, node := range nodes {
			out[i] = node.Thing.ID
		}
		return out
	}

	tests := []struct {
		name  string
		nodes []*ForestNode
		want  []string
	}{
		{
			name: "live above terminal",
			nodes: []*ForestNode{
				mk("done-plan", db.StatusDone, db.TypePlan, 1, "2026-06-16T00:00:00Z"),
				mk("live-note", db.StatusOpen, db.TypeNote, -1, "2026-06-15T00:00:00Z"),
				mk("canceled-plan", db.StatusCanceled, db.TypePlan, 1, "2026-06-16T00:00:00Z"),
			},
			want: []string{"live-note", "canceled-plan", "done-plan"},
		},
		{
			name: "plan above task above note",
			nodes: []*ForestNode{
				mk("note", db.StatusOpen, db.TypeNote, 0, "2026-06-15T00:00:00Z"),
				mk("task", db.StatusOpen, db.TypeTask, 0, "2026-06-15T00:00:00Z"),
				mk("plan", db.StatusOpen, db.TypePlan, 0, "2026-06-15T00:00:00Z"),
			},
			want: []string{"plan", "task", "note"},
		},
		{
			name: "priority descending",
			nodes: []*ForestNode{
				mk("low", db.StatusOpen, db.TypeNote, -1, "2026-06-16T00:00:00Z"),
				mk("high", db.StatusOpen, db.TypeNote, 1, "2026-06-15T00:00:00Z"),
				mk("normal", db.StatusOpen, db.TypeNote, 0, "2026-06-15T00:00:00Z"),
			},
			want: []string{"high", "normal", "low"},
		},
		{
			name: "recency descending",
			nodes: []*ForestNode{
				mk("older", db.StatusOpen, db.TypeNote, 0, "2026-06-15T00:00:00Z"),
				mk("newer", db.StatusOpen, db.TypeNote, 0, "2026-06-16T00:00:00Z"),
			},
			want: []string{"newer", "older"},
		},
		{
			name: "id ascending",
			nodes: []*ForestNode{
				mk("02bbb", db.StatusOpen, db.TypeNote, 0, "2026-06-15T00:00:00Z"),
				mk("01aaa", db.StatusOpen, db.TypeNote, 0, "2026-06-15T00:00:00Z"),
			},
			want: []string{"01aaa", "02bbb"},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			sortForestNodes(tt.nodes)
			assert.Equal(t, tt.want, ids(tt.nodes))
		})
	}
}

func TestSortForestNodesPlacesPrerequisites(t *testing.T) {
	mk := func(id string, status db.Status, priority int) *ForestNode {
		return &ForestNode{Thing: db.Thing{
			ID: id, Status: status, Type: db.TypeNote, Priority: priority, UpdatedAt: "2026-06-15T00:00:00Z",
		}}
	}
	attachBlocks := func(source *ForestNode, targetIDs ...string) {
		source.Thing.Edges = &db.EdgesByDirection{Outgoing: map[string][]db.EdgeRef{
			string(db.EdgeTypeBlocks): {},
		}}
		for _, targetID := range targetIDs {
			source.Thing.Edges.Outgoing[string(db.EdgeTypeBlocks)] = append(
				source.Thing.Edges.Outgoing[string(db.EdgeTypeBlocks)],
				db.EdgeRef{ID: targetID},
			)
		}
	}
	ids := func(nodes []*ForestNode) []string {
		out := make([]string, len(nodes))
		for i, node := range nodes {
			out[i] = node.Thing.ID
		}
		return out
	}

	tests := []struct {
		name  string
		nodes func() []*ForestNode
		want  []string
	}{
		{
			name: "transitive chain reads prerequisite first",
			nodes: func() []*ForestNode {
				target := mk("a-target", db.StatusOpen, 0)
				middle := mk("b-middle", db.StatusOpen, 0)
				first := mk("c-first", db.StatusOpen, 0)
				attachBlocks(first, middle.Thing.ID)
				attachBlocks(middle, target.Thing.ID)
				return []*ForestNode{target, middle, first}
			},
			want: []string{"c-first", "b-middle", "a-target"},
		},
		{
			name: "multiple prerequisites retain base order",
			nodes: func() []*ForestNode {
				target := mk("a-target", db.StatusOpen, 0)
				first := mk("b-first", db.StatusOpen, 0)
				second := mk("c-second", db.StatusOpen, 0)
				attachBlocks(first, target.Thing.ID)
				attachBlocks(second, target.Thing.ID)
				return []*ForestNode{target, first, second}
			},
			want: []string{"b-first", "c-second", "a-target"},
		},
		{
			name: "shared prerequisite appears before highest-ranked dependent",
			nodes: func() []*ForestNode {
				high := mk("a-high", db.StatusOpen, 0)
				independent := mk("b-independent", db.StatusOpen, 0)
				low := mk("c-low", db.StatusOpen, 0)
				shared := mk("d-shared", db.StatusOpen, 0)
				attachBlocks(shared, high.Thing.ID, low.Thing.ID)
				return []*ForestNode{high, independent, low, shared}
			},
			want: []string{"d-shared", "a-high", "b-independent", "c-low"},
		},
		{
			name: "higher dependent chain stays ahead of lower shared dependent",
			nodes: func() []*ForestNode {
				high := mk("a-high", db.StatusOpen, 0)
				low := mk("b-low", db.StatusOpen, 0)
				last := mk("c-last", db.StatusOpen, 0)
				shared := mk("d-shared", db.StatusOpen, 0)
				attachBlocks(shared, high.Thing.ID, low.Thing.ID)
				attachBlocks(high, last.Thing.ID)
				return []*ForestNode{high, low, last, shared}
			},
			want: []string{"d-shared", "a-high", "c-last", "b-low"},
		},
		{
			name: "lower shared dependent still follows its prerequisite",
			nodes: func() []*ForestNode {
				last := mk("a-last", db.StatusOpen, 0)
				high := mk("b-high", db.StatusOpen, 0)
				low := mk("c-low", db.StatusOpen, 0)
				shared := mk("d-shared", db.StatusOpen, 0)
				attachBlocks(shared, high.Thing.ID, low.Thing.ID)
				attachBlocks(low, last.Thing.ID)
				return []*ForestNode{last, high, low, shared}
			},
			want: []string{"d-shared", "b-high", "c-low", "a-last"},
		},
		{
			name: "fan-in prerequisites retain base order across a shared chain",
			nodes: func() []*ForestNode {
				first := mk("a-first", db.StatusOpen, 0)
				independent := mk("b-independent", db.StatusOpen, 0)
				shared := mk("c-shared", db.StatusOpen, 0)
				middle := mk("d-middle", db.StatusOpen, 0)
				target := mk("e-target", db.StatusOpen, 0)
				low := mk("f-low", db.StatusOpen, 0)
				attachBlocks(first, target.Thing.ID)
				attachBlocks(shared, middle.Thing.ID, low.Thing.ID)
				attachBlocks(middle, target.Thing.ID)
				return []*ForestNode{target, low, middle, shared, independent, first}
			},
			want: []string{"b-independent", "a-first", "c-shared", "d-middle", "e-target", "f-low"},
		},
		{
			name: "completed prerequisite stays in terminal base order",
			nodes: func() []*ForestNode {
				target := mk("a-target", db.StatusOpen, 0)
				completed := mk("z-completed", db.StatusDone, 0)
				attachBlocks(completed, target.Thing.ID)
				return []*ForestNode{completed, target}
			},
			want: []string{"a-target", "z-completed"},
		},
		{
			name: "prerequisite crosses priority bands without pulling independent work into the thread",
			nodes: func() []*ForestNode {
				prerequisite := mk("prerequisite", db.StatusOpen, 1)
				independent := mk("independent", db.StatusOpen, 0)
				target := mk("target", db.StatusOpen, -1)
				attachBlocks(prerequisite, target.Thing.ID)
				return []*ForestNode{independent, prerequisite, target}
			},
			want: []string{"independent", "prerequisite", "target"},
		},
		{
			name: "malformed cycle keeps every member in base order",
			nodes: func() []*ForestNode {
				first := mk("a-first", db.StatusOpen, 0)
				second := mk("b-second", db.StatusOpen, 0)
				independent := mk("c-independent", db.StatusOpen, 0)
				outsidePrerequisite := mk("d-outside-prerequisite", db.StatusOpen, 0)
				attachBlocks(first, second.Thing.ID)
				attachBlocks(second, first.Thing.ID)
				attachBlocks(outsidePrerequisite, first.Thing.ID)
				return []*ForestNode{second, independent, outsidePrerequisite, first}
			},
			want: []string{"a-first", "b-second", "c-independent", "d-outside-prerequisite"},
		},
		{
			name: "malformed self-cycle keeps base order",
			nodes: func() []*ForestNode {
				first := mk("a-first", db.StatusOpen, 0)
				independent := mk("b-independent", db.StatusOpen, 0)
				attachBlocks(first, first.Thing.ID)
				return []*ForestNode{independent, first}
			},
			want: []string{"a-first", "b-independent"},
		},
		{
			name: "cross-subtree edge does not reorder siblings",
			nodes: func() []*ForestNode {
				first := mk("a-first", db.StatusOpen, 0)
				second := mk("b-second", db.StatusOpen, 0)
				attachBlocks(second, "outside-this-sibling-list")
				return []*ForestNode{second, first}
			},
			want: []string{"a-first", "b-second"},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			nodes := tt.nodes()
			sortForestNodes(nodes)
			assert.Equal(t, tt.want, ids(nodes))
		})
	}
}

func TestPlacePrerequisitesPreservesEverySmallGraphConstraint(t *testing.T) {
	const nodeCount = 4
	type edge struct {
		source int
		target int
	}
	possibleEdges := []edge{}
	for source := range nodeCount {
		for target := range nodeCount {
			if source != target {
				possibleEdges = append(possibleEdges, edge{source: source, target: target})
			}
		}
	}

	isDAG := func(edges []edge) bool {
		indegree := make([]int, nodeCount)
		dependents := make([][]int, nodeCount)
		for _, edge := range edges {
			indegree[edge.target]++
			dependents[edge.source] = append(dependents[edge.source], edge.target)
		}
		ready := []int{}
		for id, count := range indegree {
			if count == 0 {
				ready = append(ready, id)
			}
		}
		emitted := 0
		for len(ready) > 0 {
			id := ready[len(ready)-1]
			ready = ready[:len(ready)-1]
			emitted++
			for _, dependent := range dependents[id] {
				indegree[dependent]--
				if indegree[dependent] == 0 {
					ready = append(ready, dependent)
				}
			}
		}
		return emitted == nodeCount
	}

	dagCount := 0
	for mask := 0; mask < 1<<len(possibleEdges); mask++ {
		edges := []edge{}
		for bit, edge := range possibleEdges {
			if mask&(1<<bit) != 0 {
				edges = append(edges, edge)
			}
		}
		dag := isDAG(edges)
		if dag {
			dagCount++
		}

		nodes := make([]*ForestNode, nodeCount)
		for id := range nodeCount {
			nodes[id] = &ForestNode{Thing: db.Thing{
				ID: string(rune('a' + id)), Status: db.StatusOpen, Type: db.TypeNote,
			}}
		}
		for _, edge := range edges {
			source := &nodes[edge.source].Thing
			if source.Edges == nil {
				source.Edges = &db.EdgesByDirection{Outgoing: map[string][]db.EdgeRef{}}
			}
			source.Edges.Outgoing[string(db.EdgeTypeBlocks)] = append(
				source.Edges.Outgoing[string(db.EdgeTypeBlocks)],
				db.EdgeRef{ID: nodes[edge.target].Thing.ID},
			)
		}

		placePrerequisites(nodes)
		positions := make(map[string]int, nodeCount)
		for position, node := range nodes {
			positions[node.Thing.ID] = position
		}
		if !assert.Lenf(t, positions, nodeCount, "mask %012b did not preserve every node", mask) {
			return
		}
		if !dag {
			continue
		}
		for _, edge := range edges {
			sourceID := string(rune('a' + edge.source))
			targetID := string(rune('a' + edge.target))
			if !assert.Lessf(t, positions[sourceID], positions[targetID],
				"mask %012b placed prerequisite %s after dependent %s", mask, sourceID, targetID) {
				return
			}
		}

		// When the base-order constraints between direct prerequisites are
		// compatible with the dependency graph, they must hold in the output too.
		orderedEdges := append([]edge{}, edges...)
		for target := range nodeCount {
			prerequisiteIDs := []int{}
			for _, edge := range edges {
				if edge.target == target {
					prerequisiteIDs = append(prerequisiteIDs, edge.source)
				}
			}
			slices.Sort(prerequisiteIDs)
			for later := 1; later < len(prerequisiteIDs); later++ {
				for earlier := range later {
					orderedEdges = append(orderedEdges, edge{
						source: prerequisiteIDs[earlier],
						target: prerequisiteIDs[later],
					})
				}
			}
		}
		if isDAG(orderedEdges) {
			for _, edge := range orderedEdges[len(edges):] {
				sourceID := string(rune('a' + edge.source))
				targetID := string(rune('a' + edge.target))
				if !assert.Lessf(t, positions[sourceID], positions[targetID],
					"mask %012b reversed base-ordered prerequisites %s and %s", mask, sourceID, targetID) {
					return
				}
			}
		}
	}
	assert.Equal(t, 543, dagCount, "exhaustive four-node DAG count")
}

func TestSubtreePlacesHydratedSiblingPrerequisites(t *testing.T) {
	conn := testConn(t)

	root := mkThing(t, conn, db.CreateParams{Title: "root"})
	high := mkThing(t, conn, db.CreateParams{Title: "H"})
	low := mkThing(t, conn, db.CreateParams{Title: "L"})
	last := mkThing(t, conn, db.CreateParams{Title: "Z"})
	shared := mkThing(t, conn, db.CreateParams{Title: "P"})
	for _, child := range []db.Thing{high, low, last, shared} {
		childOf(t, conn, child.ID, root.ID)
	}
	blocks(t, conn, shared.ID, high.ID)
	blocks(t, conn, shared.ID, low.ID)
	blocks(t, conn, high.ID, last.ID)
	setUpdatedAt(t, conn, high.ID, 400)
	setUpdatedAt(t, conn, low.ID, 300)
	setUpdatedAt(t, conn, last.ID, 200)
	setUpdatedAt(t, conn, shared.ID, 100)

	node, err := Subtree(conn, root, 0)
	require.NoError(t, err)
	assert.Equal(t, []string{"P", "H", "Z", "L"}, childTitles(node))

	byTitle := make(map[string]*ForestNode, len(node.Children))
	for _, child := range node.Children {
		byTitle[child.Thing.Title] = child
	}
	require.Contains(t, byTitle, "P")
	require.Contains(t, byTitle, "H")
	require.NotNil(t, byTitle["P"].Thing.Edges)
	assert.ElementsMatch(t, []db.EdgeRef{
		{ID: high.ID, Title: high.Title, Status: high.Status},
		{ID: low.ID, Title: low.Title, Status: low.Status},
	}, withoutEdgeProvenance(byTitle["P"].Thing.Edges.Outgoing[string(db.EdgeTypeBlocks)]))
	require.NotNil(t, byTitle["H"].Thing.Edges)
	assert.Equal(t, []db.EdgeRef{
		{ID: last.ID, Title: last.Title, Status: last.Status},
	}, withoutEdgeProvenance(byTitle["H"].Thing.Edges.Outgoing[string(db.EdgeTypeBlocks)]))
}

func withoutEdgeProvenance(refs []db.EdgeRef) []db.EdgeRef {
	out := make([]db.EdgeRef, len(refs))
	for i, ref := range refs {
		out[i] = db.EdgeRef{ID: ref.ID, Title: ref.Title, Status: ref.Status}
	}
	return out
}

func TestForestSortsBaseOrderAtEveryLevel(t *testing.T) {
	conn := testConn(t)
	hi, lo := 1, -1

	root := mkThing(t, conn, db.CreateParams{Title: "root", Type: db.TypePlan})
	terminal := mkThing(t, conn, db.CreateParams{Title: "terminal-plan", Type: db.TypePlan})
	newer := mkThing(t, conn, db.CreateParams{Title: "newer-note", Type: db.TypeNote})
	nested := mkThing(t, conn, db.CreateParams{Title: "nested-plan", Type: db.TypePlan, Priority: &lo})
	older := mkThing(t, conn, db.CreateParams{Title: "older-note", Type: db.TypeNote})
	for _, child := range []db.Thing{terminal, newer, nested, older} {
		childOf(t, conn, child.ID, root.ID)
	}

	nestedTerminal := mkThing(t, conn, db.CreateParams{Title: "nested-terminal", Type: db.TypePlan})
	nestedOlder := mkThing(t, conn, db.CreateParams{Title: "nested-older", Type: db.TypeNote})
	nestedHigh := mkThing(t, conn, db.CreateParams{Title: "nested-high", Type: db.TypeNote, Priority: &hi})
	nestedNewer := mkThing(t, conn, db.CreateParams{Title: "nested-newer", Type: db.TypeNote})
	for _, child := range []db.Thing{nestedTerminal, nestedOlder, nestedHigh, nestedNewer} {
		childOf(t, conn, child.ID, nested.ID)
	}

	require.NoError(t, db.Exec(conn,
		"UPDATE things SET status = ? WHERE id IN (?, ?)",
		db.StatusDone, terminal.ID, nestedTerminal.ID,
	))
	updatedAt := map[string]int64{
		terminal.ID:       500,
		newer.ID:          400,
		nested.ID:         100,
		older.ID:          300,
		nestedTerminal.ID: 500,
		nestedOlder.ID:    300,
		nestedHigh.ID:     100,
		nestedNewer.ID:    400,
	}
	for id, timestamp := range updatedAt {
		setUpdatedAt(t, conn, id, timestamp)
	}

	node, err := Subtree(conn, root, 0)
	require.NoError(t, err)
	assert.Equal(t,
		[]string{"nested-plan", "newer-note", "older-note", "terminal-plan"},
		childTitles(node),
	)
	require.Len(t, node.Children, 4)
	assert.Equal(t,
		[]string{"nested-high", "nested-newer", "nested-older", "nested-terminal"},
		childTitles(node.Children[0]),
	)
}

func TestSubtreeSortsByOwnCommentRecency(t *testing.T) {
	conn := testConn(t)

	root := mkThing(t, conn, db.CreateParams{Title: "root"})
	commented := mkThing(t, conn, db.CreateParams{Title: "commented"})
	edited := mkThing(t, conn, db.CreateParams{Title: "edited"})
	childOf(t, conn, commented.ID, root.ID)
	childOf(t, conn, edited.ID, root.ID)
	setUpdatedAt(t, conn, commented.ID, 100)
	setUpdatedAt(t, conn, edited.ID, 200)
	addCommentAt(t, conn, commented.ID, 300)

	node, err := Subtree(conn, root, 0)
	require.NoError(t, err)
	assert.Equal(t, []string{"commented", "edited"}, childTitles(node))
}

func TestSubtreeSortsByGrandchildCommentWithinLoadedDepth(t *testing.T) {
	conn := testConn(t)

	root := mkThing(t, conn, db.CreateParams{Title: "root"})
	discussedBranch := mkThing(t, conn, db.CreateParams{Title: "discussed branch"})
	editedBranch := mkThing(t, conn, db.CreateParams{Title: "edited branch"})
	grandchild := mkThing(t, conn, db.CreateParams{Title: "grandchild"})
	childOf(t, conn, discussedBranch.ID, root.ID)
	childOf(t, conn, editedBranch.ID, root.ID)
	childOf(t, conn, grandchild.ID, discussedBranch.ID)
	setUpdatedAt(t, conn, discussedBranch.ID, 100)
	setUpdatedAt(t, conn, editedBranch.ID, 200)
	setUpdatedAt(t, conn, grandchild.ID, 100)
	addCommentAt(t, conn, grandchild.ID, 300)

	full, err := Subtree(conn, root, 0)
	require.NoError(t, err)
	assert.Equal(t, []string{"discussed branch", "edited branch"}, childTitles(full))

	capped, err := Subtree(conn, root, 1)
	require.NoError(t, err)
	assert.Equal(t, []string{"edited branch", "discussed branch"}, childTitles(capped),
		"activity below the loaded depth doesn't affect sibling order")
}

func TestSubtreeSortsByGrandchildUpdatedAt(t *testing.T) {
	conn := testConn(t)

	root := mkThing(t, conn, db.CreateParams{Title: "root"})
	liftedBranch := mkThing(t, conn, db.CreateParams{Title: "lifted branch"})
	recentBranch := mkThing(t, conn, db.CreateParams{Title: "recent branch"})
	grandchild := mkThing(t, conn, db.CreateParams{Title: "grandchild"})
	childOf(t, conn, liftedBranch.ID, root.ID)
	childOf(t, conn, recentBranch.ID, root.ID)
	childOf(t, conn, grandchild.ID, liftedBranch.ID)
	setUpdatedAt(t, conn, liftedBranch.ID, 100)
	setUpdatedAt(t, conn, recentBranch.ID, 200)
	setUpdatedAt(t, conn, grandchild.ID, 300)

	node, err := Subtree(conn, root, 0)
	require.NoError(t, err)
	assert.Equal(t, []string{"lifted branch", "recent branch"}, childTitles(node))
}

func TestSubtreeRecencyIgnoresDeletedComments(t *testing.T) {
	conn := testConn(t)

	root := mkThing(t, conn, db.CreateParams{Title: "root"})
	deletedComment := mkThing(t, conn, db.CreateParams{Title: "deleted comment"})
	edited := mkThing(t, conn, db.CreateParams{Title: "edited"})
	childOf(t, conn, deletedComment.ID, root.ID)
	childOf(t, conn, edited.ID, root.ID)
	setUpdatedAt(t, conn, deletedComment.ID, 100)
	setUpdatedAt(t, conn, edited.ID, 200)
	comment := addCommentAt(t, conn, deletedComment.ID, 300)
	require.NoError(t, db.Exec(conn, "UPDATE comments SET deleted_at = 400 WHERE id = ?", comment.ID))

	node, err := Subtree(conn, root, 0)
	require.NoError(t, err)
	assert.Equal(t, []string{"edited", "deleted comment"}, childTitles(node))
}

func TestForestOrdersRootsAndPlacesHydratedPrerequisite(t *testing.T) {
	conn := testConn(t)
	low := -1

	recent := mkThing(t, conn, db.CreateParams{Title: "recent plan", Type: db.TypePlan})
	target := mkThing(t, conn, db.CreateParams{Title: "target plan", Type: db.TypePlan})
	lowPriority := mkThing(t, conn, db.CreateParams{
		Title: "low-priority plan", Type: db.TypePlan, Priority: &low,
	})
	prerequisite := mkThing(t, conn, db.CreateParams{Title: "prerequisite note", Type: db.TypeNote})
	terminal := mkThing(t, conn, db.CreateParams{Title: "terminal plan", Type: db.TypePlan})
	blocks(t, conn, prerequisite.ID, target.ID)
	require.NoError(t, db.Exec(conn, "UPDATE things SET status = ? WHERE id = ?", db.StatusDone, terminal.ID))
	setUpdatedAt(t, conn, recent.ID, 500)
	setUpdatedAt(t, conn, target.ID, 400)
	setUpdatedAt(t, conn, lowPriority.ID, 600)
	setUpdatedAt(t, conn, prerequisite.ID, 700)
	setUpdatedAt(t, conn, terminal.ID, 800)

	forest, err := Forest(conn, nil)
	require.NoError(t, err)
	require.Len(t, forest, 5)
	rootTitles := make([]string, len(forest))
	for i, root := range forest {
		rootTitles[i] = root.Thing.Title
	}
	assert.Equal(t, []string{
		"recent plan",
		"prerequisite note",
		"target plan",
		"low-priority plan",
		"terminal plan",
	}, rootTitles)
	require.NotNil(t, forest[1].Thing.Edges)
	outgoingBlocks := forest[1].Thing.Edges.Outgoing[string(db.EdgeTypeBlocks)]
	require.Len(t, outgoingBlocks, 1)
	assert.Equal(t, target.ID, outgoingBlocks[0].ID)
}

func TestForestScopeGatesAtRoot(t *testing.T) {
	conn := testConn(t)

	alpha := mkThing(t, conn, db.CreateParams{Title: "alpha root", Scopes: []string{"project:alpha"}})
	// Child carries a different scope; it still comes back under its alpha root,
	// since scope gates at the root, not per descendant.
	child := mkThing(t, conn, db.CreateParams{Title: "alpha child", Scopes: []string{"project:beta"}})
	childOf(t, conn, child.ID, alpha.ID)
	mkThing(t, conn, db.CreateParams{Title: "beta root", Scopes: []string{"project:beta"}})

	forest, err := Forest(conn, []string{"project:alpha"})
	require.NoError(t, err)
	require.Len(t, forest, 1, "only the alpha root matches the scope")
	assert.Equal(t, alpha.ID, forest[0].Thing.ID)
	require.Len(t, forest[0].Children, 1, "the root's subtree comes intact")
	assert.Equal(t, child.ID, forest[0].Children[0].Thing.ID)
}
