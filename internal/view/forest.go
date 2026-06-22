package view

import (
	"fmt"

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
}

// Forest composes the whole project forest — every root and its child_of subtree
// — with each node's effective status derived. It is the shared assembly the web
// /api/forest handler renders directly; the CLI tree walks the same nodes but
// projects each from its db.Thing.
//
// scopes is the project filter, the same []string ListThings.Scope takes: a
// non-empty list restricts roots to those whose scope facet matches one value
// (the root's whole subtree comes with it); nil/empty loads every project.
func Forest(conn *sqlite.Conn, scopes []string) ([]*ForestNode, error) {
	roots, err := db.ListRootThings(conn, scopes)
	if err != nil {
		return nil, fmt.Errorf("compose forest: list roots: %w", err)
	}
	out := make([]*ForestNode, len(roots))
	for i := range roots {
		node, err := Subtree(conn, roots[i], 0)
		if err != nil {
			return nil, err
		}
		out[i] = node
	}
	return out, nil
}

// Subtree composes one root's child_of subtree: it derives each node's effective
// status from its loaded edges, returning the node with its descendant tree.
// Forest calls it per root; the CLI tree calls it on its single requested root so
// the assembly lives in one place.
//
// maxDepth caps how far the walk descends (and how far it queries children): the
// root is depth 0, so maxDepth 1 stops after the root's direct children; 0 means
// unlimited. The cap gates the db round-trips, not just the output, so a shallow
// `tree --depth N` doesn't load the whole subtree.
//
// root must arrive hydrated (edges attached), as db.ListRootThings,
// db.GetChildren, and db.GetThingByPrefix all return it — the effective-status
// derivation reads those edges without a per-node round-trip.
func Subtree(conn *sqlite.Conn, root db.Thing, maxDepth int) (*ForestNode, error) {
	return subtree(conn, root, 0, maxDepth)
}

func subtree(conn *sqlite.Conn, t db.Thing, depth, maxDepth int) (*ForestNode, error) {
	t.EffectiveStatus = db.DeriveEffectiveStatusFromEdges(t)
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
