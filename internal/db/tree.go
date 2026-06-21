package db

import (
	"fmt"

	"zombiezen.com/go/sqlite"
)

// TreeNode is a thing plus its ordered child_of subtree. Returned by
// LoadForest for consumers that need to render the full hierarchy in one go.
type TreeNode struct {
	Thing    Thing       `json:"thing"`
	Children []*TreeNode `json:"children,omitempty"`
}

// LoadForest returns the full forest of things rooted at ListRootThings,
// with each node's child_of subtree resolved via GetChildren. Suitable for
// TUI-style rendering where the whole hierarchy is needed up front.
//
// scopes is the project filter, the same []string shape ListThings.Scope and
// ListReadyParams.Projects take: when non-empty, only roots whose scope facet
// contains one of the values are returned (each root's whole subtree comes with
// it — scope gates at the root, not per descendant, so a project's tree stays
// intact). nil/empty loads every project.
func LoadForest(conn *sqlite.Conn, scopes []string) ([]*TreeNode, error) {
	roots, err := ListRootThings(conn, scopes)
	if err != nil {
		return nil, err
	}
	out := make([]*TreeNode, len(roots))
	for i := range roots {
		node, err := loadSubtree(conn, roots[i])
		if err != nil {
			return nil, err
		}
		out[i] = node
	}
	return out, nil
}

func loadSubtree(conn *sqlite.Conn, t Thing) (*TreeNode, error) {
	// ListRootThings (for roots) and GetChildren (for descendants) both attach
	// incoming edges with neighbor status, which is everything
	// derivationFromEdges needs. Deriving here keeps the forest self-describing
	// without a per-node round-trip.
	t.EffectiveStatus = deriveEffectiveStatus(t, derivationFromEdges(t))
	node := &TreeNode{Thing: t}
	children, err := GetChildren(conn, t.ID)
	if err != nil {
		return nil, err
	}
	for i := range children {
		child, err := loadSubtree(conn, children[i])
		if err != nil {
			return nil, err
		}
		node.Children = append(node.Children, child)
	}
	return node, nil
}

// ListRootThings returns things with no `child_of` parent — the roots of the
// forest. Ordered by priority descending (critical > high > medium > low >
// unset), then by `seq` ascending (missing seq sorts last), then by created_at
// ascending. Properties and edges are attached.
//
// scopes is the project filter: a non-empty list restricts roots to those whose
// scope facet contains one of the values (scopeMatchSQL); nil/empty returns all.
func ListRootThings(conn *sqlite.Conn, scopes []string) ([]Thing, error) {
	scopePred := ""
	var args []any
	if len(scopes) > 0 {
		scopePred = " AND " + scopeMatchSQL("t.id", len(scopes))
		for _, s := range scopes {
			args = append(args, s)
		}
	}
	q := `
		SELECT ` + thingColumnsT + `
		FROM things_live t
		LEFT JOIN properties pp ON pp.thing_id = t.id AND pp.key = 'priority'
		LEFT JOIN properties p  ON p.thing_id = t.id AND p.key = 'seq'
		WHERE NOT EXISTS (
		  SELECT 1 FROM edges_live e WHERE e.source_id = t.id AND e.type = ` + sqlEnum(EdgeTypeChildOf) + `
		)` + scopePred + `
		ORDER BY
		  CASE pp.value
		    WHEN '"critical"' THEN 0
		    WHEN '"high"'     THEN 1
		    WHEN '"medium"'   THEN 2
		    WHEN '"low"'      THEN 3
		    ELSE 4
		  END,
		  CASE WHEN p.value IS NULL THEN 1 ELSE 0 END,
		  CAST(p.value AS INTEGER),
		  t.created_at`

	var things []Thing
	err := Query(conn, q, func(stmt *sqlite.Stmt) error {
		things = append(things, scanThing(stmt))
		return nil
	}, args...)
	if err != nil {
		return nil, fmt.Errorf("list root things: %w", err)
	}
	if err := attachPropertiesBulk(conn, things); err != nil {
		return nil, err
	}
	if err := attachEdgesBulk(conn, things); err != nil {
		return nil, err
	}
	return things, nil
}
