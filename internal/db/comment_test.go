package db

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// A comment has exactly one home: zero targets is rejected (a comment must home
// on a thing), one homes there, and two distinct targets are rejected — the
// single-home invariant is enforced at the create boundary, not left to a
// downstream cleanup.
func TestCreateCommentHomeArity(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")

	// Zero targets → ValidationError, nothing written. A comment must have a home.
	_, err := CreateComment(conn, CreateCommentParams{Body: "homeless"}, nil)
	var verr *ValidationError
	require.ErrorAs(t, err, &verr, "no target must be a ValidationError")
	assert.Equal(t, "targets", verr.Field)

	// Two distinct targets → ValidationError, nothing written.
	_, err = CreateComment(conn, CreateCommentParams{Body: "applies to both"}, []string{a.ID, b.ID})
	require.ErrorAs(t, err, &verr, "two targets must be a ValidationError")
	assert.Equal(t, "targets", verr.Field)

	// One target → homed there.
	one, err := CreateComment(conn, CreateCommentParams{Body: "homed"}, []string{a.ID})
	require.NoError(t, err)
	assert.Equal(t, a.ID, one.ThingID)

	own, err := GetOwnComments(conn, a.ID)
	require.NoError(t, err)
	require.Len(t, own, 1, "the homed comment is the thing's own")
	assert.Equal(t, one.ID, own[0].ID)
}

// The comments table no longer carries a scope column: a comment's scope is its
// owning thing's, derived on read, never stored.
func TestCommentsHaveNoScopeColumn(t *testing.T) {
	_, conn := connForTest(t)
	cols, err := TableColumns(conn, "comments")
	require.NoError(t, err)
	assert.NotContains(t, ColumnNames(cols), "scope", "comments.scope must be dropped")
}

// A comment requires content: an empty body and title is rejected.
func TestCreateCommentRequiresBody(t *testing.T) {
	_, conn := connForTest(t)
	_, err := CreateComment(conn, CreateCommentParams{}, nil)
	var verr *ValidationError
	require.ErrorAs(t, err, &verr)
	assert.Equal(t, "body", verr.Field)
}
