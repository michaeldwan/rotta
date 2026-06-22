// Package view composes db records into the Detail read view (the `things show`
// contract, also rendered by the web detail endpoint). db stays records + gates;
// transports (cli/tui/web) render from the view and stay thin. The layer owns the
// cross-record COMPOSITION — assembling a thing with its own comments, inherited
// context, and siblings — so consumers no longer each reach into db rows and
// drift apart.
package view

import (
	"fmt"

	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/db"
)

// Detail is the fully composed detail for one thing: the thing itself
// (carrying its resolved edges and effective status from db) plus its own
// comments, the inherited context walked from its ancestors, and its siblings.
// Its JSON shape is the `things show` contract — both the CLI and the web detail
// endpoint render from it.
type Detail struct {
	*db.Thing
	Comments         []CommentEntry   `json:"comments,omitempty"`
	InheritedContext []InheritedEntry `json:"inherited_context,omitempty"`
	Siblings         []db.EdgeRef     `json:"siblings,omitempty"`
}

// CommentEntry is a thing's own comment, surfaced first-class with full body and
// inline provenance — never as an edge ref.
type CommentEntry struct {
	ID        string `json:"id"`
	Body      string `json:"body"`
	CreatedAt string `json:"created_at"`
	CreatedBy string `json:"created_by,omitempty"`
	Session   string `json:"session,omitempty"`
	// FromStatus/ToStatus tag a comment routed from a status transition (e.g.
	// active→done). Both empty for a freestanding `things comment`.
	FromStatus db.Status `json:"from_status,omitempty"`
	ToStatus   db.Status `json:"to_status,omitempty"`
}

// InheritedEntry is one piece of context inherited down the child_of chain:
// either an ancestor's body or a comment pinned to an ancestor.
type InheritedEntry struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	Body  string `json:"body"`
	// Kind marks an entry's origin: unset for an inherited ancestor body,
	// "comment" for a note attached via `things comment` to an ancestor. Lets a
	// consumer tell guidance from decomposition context.
	Kind string `json:"kind,omitempty"`
	// Provenance — populated only for comment entries (an ancestor's note),
	// left empty for ancestor plan-body entries. CreatedAt is the comment row's
	// timestamp; CreatedBy/Session come from its provenance columns.
	CreatedAt string `json:"created_at,omitempty"`
	CreatedBy string `json:"created_by,omitempty"`
	Session   string `json:"session,omitempty"`
}

// Compose builds the full detail view for thing. The thing must already be
// hydrated (edges + effective status), as db.GetThing / db.GetThingByPrefix
// return it; Compose adds the cross-record composition — own comments, inherited
// context (ancestor bodies then ancestor comments), and siblings.
func Compose(conn *sqlite.Conn, thing *db.Thing) (Detail, error) {
	plans, err := db.WalkPlanAncestors(conn, thing.ID)
	if err != nil {
		return Detail{}, fmt.Errorf("compose detail: walk plan ancestors: %w", err)
	}
	sibs, err := db.GetSiblings(conn, thing.ID)
	if err != nil {
		return Detail{}, fmt.Errorf("compose detail: siblings: %w", err)
	}
	ownComments, err := db.GetOwnComments(conn, thing.ID)
	if err != nil {
		return Detail{}, fmt.Errorf("compose detail: own comments: %w", err)
	}
	ancestorComments, err := db.GetAncestorComments(conn, thing.ID)
	if err != nil {
		return Detail{}, fmt.Errorf("compose detail: ancestor comments: %w", err)
	}

	v := Detail{Thing: thing}
	for _, cm := range ownComments {
		v.Comments = append(v.Comments, CommentEntry{
			ID:         cm.ID,
			Body:       cm.Body,
			CreatedAt:  cm.CreatedAt,
			CreatedBy:  cm.CreatedBy,
			Session:    cm.Session,
			FromStatus: cm.FromStatus,
			ToStatus:   cm.ToStatus,
		})
	}
	for _, p := range plans {
		v.InheritedContext = append(v.InheritedContext, InheritedEntry{
			ID: p.ID, Title: p.Title, Body: p.Body,
		})
	}
	for _, cm := range ancestorComments {
		v.InheritedContext = append(v.InheritedContext, InheritedEntry{
			ID: cm.ID, Title: cm.Title, Body: cm.Body, Kind: "comment",
			CreatedAt: cm.CreatedAt,
			CreatedBy: cm.CreatedBy,
			Session:   cm.Session,
		})
	}
	for _, s := range sibs {
		v.Siblings = append(v.Siblings, db.EdgeRef{
			ID: s.ID, Title: s.Title, Status: s.Status,
		})
	}
	return v, nil
}
