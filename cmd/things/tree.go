package main

import (
	"context"
	"os"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/fieldselect"
	"github.com/michaeldwan/things/internal/view"
)

type TreeCmd struct {
	IDs    []string `arg:"" name:"id" help:"Root thing IDs or prefixes; one NDJSON tree object per id, in input order."`
	Depth  int      `help:"Max depth to walk (0 = unlimited)." default:"0"`
	Fields string   `help:"Comma-separated dotted paths to project per node, or 'all' for full shape. Default is a compact set. The children subtree is always rendered regardless of this flag."`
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

	// The project boundary is a query-time facet, resolved once for the whole
	// batch; only the per-root guard check varies by id.
	scope, err := c.scope()
	if err != nil {
		return err
	}

	return emitEach(os.Stdout, c.IDs, func(id string) (any, error) {
		root, err := db.GetThingByPrefix(conn, id)
		if err != nil {
			return nil, err
		}
		if err := guardProjectBoundary(root, scope); err != nil {
			return nil, err
		}
		forest, err := view.Subtree(conn, root, c.Depth)
		if err != nil {
			return nil, err
		}
		node, err := renderTree(forest, 0, sel)
		if err != nil {
			return nil, err
		}
		return orderize(node), nil
	})
}

// renderTree projects a composed forest node and its subtree into the tree's
// output map, narrowing each node through sel. children is always emitted (an
// empty array at the leaves and at the depth-cap boundary view.Subtree pruned),
// to keep the field's presence stable — it is structural, not a projectable
// field, so sel narrows what each node shows, never whether the tree recurses.
//
// view.Subtree derives effective_status onto every node's Thing for the web
// forest, but the tree has only ever shown it on the root (children load via
// db.GetChildren, which leaves it unset). Descendants drop it here to hold that
// contract byte-for-byte, including under --fields all, which skips projection.
func renderTree(n *view.ForestNode, depth int, sel fieldselect.Selector) (map[string]any, error) {
	m, err := fieldselect.ToMap(n.Thing)
	if err != nil {
		return nil, err
	}
	node := sel.Project(m)
	if depth > 0 {
		delete(node, "effective_status")
	}

	out := make([]map[string]any, 0, len(n.Children))
	for _, child := range n.Children {
		sub, err := renderTree(child, depth+1, sel)
		if err != nil {
			return nil, err
		}
		out = append(out, sub)
	}
	node["children"] = out
	return node, nil
}
