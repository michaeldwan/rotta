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

	// subtreeRank is the node's actionability bucket folded with its whole
	// subtree (the min over the node and all loaded descendants), computed once
	// during the bottom-up build and used by sortForestNodes. Unexported: an
	// internal sort key, not part of the wire shape.
	subtreeRank int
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
		node, err := Subtree(conn, roots[i], 0)
		if err != nil {
			return nil, err
		}
		out[i] = node
	}
	sortForestNodes(out)
	return out, nil
}

// Subtree composes one root's child_of subtree, returning the node with its
// descendant tree. Each node's frontier is read straight off its db.Thing —
// db.ListRootThings, db.GetChildren, and db.GetThingByPrefix all attach it in a
// bulk pass over the things_frontier view, so the walk stays one round-trip per
// level, never one per node. Forest calls it per root; the CLI tree calls it on
// its single requested root so the assembly lives in one place.
//
// Siblings at every level — and the roots themselves — are sorted by
// subtree-max actionability (a node ranks by its most actionable descendant, so
// a plan surfaces by the hottest work inside it), then by the same
// priority-descending, created_at, id tie-break the db sibling order uses. This
// is the single sibling order for every forest surface: the CLI tree, the TUI,
// and the web SPA all consume it, so they cannot drift.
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
	return subtree(conn, root, 0, maxDepth)
}

func subtree(conn *sqlite.Conn, t db.Thing, depth, maxDepth int) (*ForestNode, error) {
	// t arrives with Frontier/FrontierReasons and goals already attached —
	// ListRootThings, GetChildren, and GetThingByPrefix bulk-load them alongside
	// properties and edges, so every node on this walk is self-describing with no
	// per-node round-trip.
	node := &ForestNode{Thing: t}
	rank := actionabilityRank(t)
	if maxDepth > 0 && depth >= maxDepth {
		node.subtreeRank = rank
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
		rank = min(rank, child.subtreeRank)
	}
	node.subtreeRank = rank
	sortForestNodes(node.Children)
	return node, nil
}

// actionability buckets for the sibling sort; lower surfaces earlier.
// Committed work is the hottest, then everything else. rankReady covers any
// thing whose derived frontier is one of the actionable-branch values — ready,
// blocked, or reviewable — which the frontier view derives exactly for live
// things typed task or plan (migration 040). Blocked stays in rankReady so held-open work still
// sorts near the top; a claimed thing keeps its own frontier value (Claimed is
// a separate signal, not a frontier value) so it ranks the same way. rankOther
// is a deliberate single bucket: open observations, done, and
// canceled order below committed work and separate only by the
// priority/created_at/id tiebreak. The values mapped here are pinned by
// TestActionabilityRank, so a new frontier that silently fell into rankOther
// is caught.
const (
	rankReady = iota
	rankOther
)

func actionabilityRank(t db.Thing) int {
	switch t.Frontier {
	case db.FrontierReady, db.FrontierBlocked, db.FrontierReviewable:
		return rankReady
	}
	return rankOther
}

// sortForestNodes orders siblings by subtree-max actionability — a node ranks by
// its most actionable descendant (the min over the node and its subtree, folded
// in during the build), so a plan surfaces by the hottest work inside it even if
// the plan's own status is unremarkable. Ties fall back to the db sibling order:
// priority descending, then created_at ascending, then id ascending for a total
// order. This is the one sibling order every forest surface consumes.
func sortForestNodes(nodes []*ForestNode) {
	slices.SortFunc(nodes, func(a, b *ForestNode) int {
		return cmp.Or(
			cmp.Compare(a.subtreeRank, b.subtreeRank),
			// Priority is higher-first, so invert the comparison.
			cmp.Compare(b.Thing.Priority, a.Thing.Priority),
			cmp.Compare(a.Thing.CreatedAt, b.Thing.CreatedAt),
			cmp.Compare(a.Thing.ID, b.Thing.ID),
		)
	})
}
