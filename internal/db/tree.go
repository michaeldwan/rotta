package db

import (
	"fmt"

	"zombiezen.com/go/sqlite"
)

// MaxUpdatedAt returns the latest updated_at across all things, or "" if the
// table is empty. Used by the TUI as a cheap change-detection watermark.
//
// Intentionally the base table, not things_live: a delete bumps updated_at on
// the row it tombstones, so including tombstoned rows in this MAX is what lets
// the watermark advance on a delete and the TUI notice the thing vanish.
func MaxUpdatedAt(conn *sqlite.Conn) (string, error) {
	var max string
	err := QueryRow(conn,
		"SELECT COALESCE(CAST(MAX(updated_at) AS TEXT), '') FROM things",
		func(stmt *sqlite.Stmt) error {
			max = stmt.ColumnText(0)
			return nil
		},
	)
	if err != nil {
		return "", fmt.Errorf("max updated_at: %w", err)
	}
	return max, nil
}

// TreeNode is a thing plus its ordered child_of subtree. Returned by
// LoadForest for consumers that need to render the full hierarchy in one go.
type TreeNode struct {
	Thing    Thing       `json:"thing"`
	Children []*TreeNode `json:"children,omitempty"`
}

// LoadForest returns the full forest of things rooted at ListRootThings,
// with each node's child_of subtree resolved via GetChildren. Suitable for
// TUI-style rendering where the whole hierarchy is needed up front.
func LoadForest(conn *sqlite.Conn) ([]*TreeNode, error) {
	roots, err := ListRootThings(conn)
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
func ListRootThings(conn *sqlite.Conn) ([]Thing, error) {
	q := `
		SELECT ` + thingColumnsT + `
		FROM things_live t
		LEFT JOIN properties pp ON pp.thing_id = t.id AND pp.key = 'priority'
		LEFT JOIN properties p  ON p.thing_id = t.id AND p.key = 'seq'
		WHERE NOT EXISTS (
		  SELECT 1 FROM edges_live e WHERE e.source_id = t.id AND e.type = 'child_of'
		)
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
	})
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
