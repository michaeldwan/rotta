package main

import (
	"context"

	"github.com/michaeldwan/things/internal/db"
	"github.com/michaeldwan/things/internal/fieldselect"
	"github.com/michaeldwan/things/internal/view"
)

type TreeCmd struct {
	IDs    []string `arg:"" name:"id" help:"Root thing IDs or prefixes; one JSON Lines (JSONL) tree object per id, in input order."`
	Depth  int      `help:"Max depth to walk (0 = unlimited)." default:"0"`
	Fields string   `help:"Comma-separated dotted paths to project per node, or a named set: all (full shape) or slim (id,title,status). Default is the working view. The children subtree is always rendered regardless of fields."`
	projectFlags
}

func (c *TreeCmd) Run(ctx context.Context, database *db.DB) error {
	conn, err := database.Conn(ctx)
	if err != nil {
		return err
	}
	defer database.Put(conn)
	return c.exec(cliCaller(conn))
}

func (c *TreeCmd) exec(cl *caller) error {
	sel, err := resolveSelector(c.Fields, treeSets)
	if err != nil {
		return err
	}

	// The project boundary is resolved once at query time for the whole batch;
	// only the per-root guard check varies by id.
	scope, err := c.scope(cl)
	if err != nil {
		return err
	}

	return emitEach(cl.out, c.IDs, func(id string) (any, error) {
		root, err := db.GetThingByPrefix(cl.conn, id)
		if err != nil {
			return nil, err
		}
		if err := guardProjectBoundary(cl, root, scope); err != nil {
			return nil, err
		}
		forest, err := view.Subtree(cl.conn, root, c.Depth)
		if err != nil {
			return nil, err
		}
		node, err := renderTree(forest, sel)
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
// view.Subtree carries frontier on every node's Thing (the db loader bulk-attaches
// it from the things_frontier view before the walk), and the default working view
// carries it, so every node — root and descendant alike — shows its own
// frontier. renderTree can't route through projectRecord: it needs the
// intermediate map[string]any to attach children before the whole tree is
// ordered once at the top, whereas projectRecord orders per record.
func renderTree(n *view.ForestNode, sel fieldselect.Selector) (map[string]any, error) {
	m, err := fieldselect.ToMap(n.Thing)
	if err != nil {
		return nil, err
	}
	node := sel.Project(m)

	out := make([]map[string]any, 0, len(n.Children))
	for _, child := range n.Children {
		sub, err := renderTree(child, sel)
		if err != nil {
			return nil, err
		}
		out = append(out, sub)
	}
	node["children"] = out
	return node, nil
}
