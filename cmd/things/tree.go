package main

import (
	"context"
	"encoding/json"
	"os"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/fieldselect"
)

type TreeCmd struct {
	ID     string `arg:"" help:"Root thing ID or prefix."`
	Depth  int    `help:"Max depth to walk (0 = unlimited)." default:"0"`
	Fields string `help:"Comma-separated dotted paths to project per node, or 'all' for full shape. Default is a compact set. The children subtree is always rendered regardless of this flag."`
	projectFlags
}

func (c *TreeCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)

	sel, err := resolveSelector(c.Fields, treeAllowed, treeDefaults)
	if err != nil {
		return err
	}

	root, err := db.GetThingByPrefix(conn, c.ID)
	if err != nil {
		return err
	}

	scope, err := c.scope()
	if err != nil {
		return err
	}
	if err := guardProjectBoundary(root, scope); err != nil {
		return err
	}

	node, err := buildTree(conn, root, 0, c.Depth, sel)
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(orderize(node))
}

// buildTree walks `child_of` downward from t, projecting each node through
// sel. children are emitted as an empty array when no children exist (or when
// the depth cap is hit), to keep the field's presence stable for consumers.
//
// children is structural, not a projectable field: sel narrows what each node
// shows, never whether the tree recurses. The subtree is always walked and
// attached, regardless of sel.
func buildTree(conn *sqlite.Conn, t db.Thing, depth, maxDepth int, sel fieldselect.Selector) (map[string]any, error) {
	m, err := toJSONMap(t)
	if err != nil {
		return nil, err
	}
	node := sel.Project(m)

	if maxDepth > 0 && depth >= maxDepth {
		node["children"] = []map[string]any{}
		return node, nil
	}
	children, err := db.GetChildren(conn, t.ID)
	if err != nil {
		return nil, err
	}
	out := make([]map[string]any, 0, len(children))
	for _, child := range children {
		sub, err := buildTree(conn, child, depth+1, maxDepth, sel)
		if err != nil {
			return nil, err
		}
		out = append(out, sub)
	}
	node["children"] = out
	return node, nil
}
