package view

import (
	"context"
	"encoding/json"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"

	"github.com/michaeldwan/things/internal/db"
)

func testConn(t *testing.T) *sqlite.Conn {
	t.Helper()
	database, err := db.Open(filepath.Join(t.TempDir(), "view.db"))
	require.NoError(t, err)
	t.Cleanup(func() { _ = database.Close() })
	conn, err := database.Conn(context.Background())
	require.NoError(t, err)
	t.Cleanup(func() { database.Put(conn) })
	return conn
}

// Compose assembles the thing's own comments and the context inherited down the
// child_of chain (ancestor body, then ancestor comment) — the cross-record
// assembly the show command used to do inline.
func TestDetailComposesCommentsAndInheritedContext(t *testing.T) {
	conn := testConn(t)

	plan, err := db.CreateThing(conn, db.CreateParams{Title: "plan", Body: db.NewProseLiteral("the plan body")})
	require.NoError(t, err)
	leaf, err := db.CreateThing(conn, db.CreateParams{Title: "leaf"})
	require.NoError(t, err)
	_, err = db.CreateEdge(conn, leaf.ID, plan.ID, db.CreateEdgeParams{Type: db.EdgeTypeChildOf})
	require.NoError(t, err)

	// A comment homed on the leaf surfaces as its own comment; one homed on the
	// ancestor plan surfaces as inherited context.
	_, err = db.CreateComment(conn, db.CreateCommentParams{Body: "leaf note"}, []string{leaf.ID})
	require.NoError(t, err)
	_, err = db.CreateComment(conn, db.CreateCommentParams{Body: "plan decision"}, []string{plan.ID})
	require.NoError(t, err)

	hydrated, err := db.GetThing(conn, leaf.ID)
	require.NoError(t, err)
	v, err := Compose(conn, &hydrated)
	require.NoError(t, err)

	require.Len(t, v.Comments, 1, "leaf's own comment")
	assert.Equal(t, "leaf note", v.Comments[0].Body)

	// Inherited context is the ancestor body first, then the ancestor's comment.
	require.Len(t, v.InheritedContext, 2)
	assert.Equal(t, "the plan body", v.InheritedContext[0].Body)
	assert.Empty(t, v.InheritedContext[0].Kind, "an ancestor body carries no kind")
	assert.Equal(t, "plan decision", v.InheritedContext[1].Body)
	assert.Equal(t, "comment", v.InheritedContext[1].Kind, "an ancestor comment is marked comment")
}

// Compose surfaces the thing's siblings — other children of the same plan,
// excluding the thing itself.
func TestDetailComposesSiblings(t *testing.T) {
	conn := testConn(t)

	plan, err := db.CreateThing(conn, db.CreateParams{Title: "plan"})
	require.NoError(t, err)
	leaf, err := db.CreateThing(conn, db.CreateParams{Title: "leaf"})
	require.NoError(t, err)
	sib, err := db.CreateThing(conn, db.CreateParams{Title: "sibling"})
	require.NoError(t, err)
	_, err = db.CreateEdge(conn, leaf.ID, plan.ID, db.CreateEdgeParams{Type: db.EdgeTypeChildOf})
	require.NoError(t, err)
	_, err = db.CreateEdge(conn, sib.ID, plan.ID, db.CreateEdgeParams{Type: db.EdgeTypeChildOf})
	require.NoError(t, err)

	hydrated, err := db.GetThing(conn, leaf.ID)
	require.NoError(t, err)
	v, err := Compose(conn, &hydrated)
	require.NoError(t, err)

	require.Len(t, v.Siblings, 1, "the other child of the plan, not the leaf itself")
	assert.Equal(t, sib.ID, v.Siblings[0].ID)
	assert.Equal(t, "sibling", v.Siblings[0].Title)
}

// A claim held by a token never reaches the composed detail — the shape `things
// show` and the web API's /api/things/{id} both serve — which carries only the
// claimed signal.
func TestDetailOmitsClaimToken(t *testing.T) {
	conn := testConn(t)
	thing, err := db.CreateThing(conn, db.CreateParams{Title: "claimed over MCP"})
	require.NoError(t, err)
	claim, err := db.SetClaimByToken(conn, thing.ID, "", "claude-code/2.1.284")
	require.NoError(t, err)

	hydrated, err := db.GetThing(conn, thing.ID)
	require.NoError(t, err)
	v, err := Compose(conn, &hydrated)
	require.NoError(t, err)
	raw, err := json.Marshal(v)
	require.NoError(t, err)

	assert.True(t, v.Claimed, "the detail carries the claimed signal")
	assert.NotContains(t, string(raw), claim.Token, "the detail never reveals the token")
}
