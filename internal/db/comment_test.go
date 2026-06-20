package db

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// A comment has at most one home: zero targets float (NULL thing_id), one homes
// there, and two distinct targets are rejected — the single-home invariant is
// enforced at the create boundary, not left to a downstream cleanup.
func TestCreateCommentHomeArity(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThing(t, conn, "a")
	b := mkThing(t, conn, "b")

	// Two distinct targets → ValidationError, nothing written.
	_, err := CreateComment(conn, CreateCommentParams{Body: "applies to both"}, []string{a.ID, b.ID})
	var verr *ValidationError
	require.ErrorAs(t, err, &verr, "two targets must be a ValidationError")
	assert.Equal(t, "targets", verr.Field)

	// One target → homed there.
	one, err := CreateComment(conn, CreateCommentParams{Body: "homed"}, []string{a.ID})
	require.NoError(t, err)
	assert.Equal(t, a.ID, one.ThingID)

	// Zero targets → floating (empty thing_id), and absent from every thing's
	// own/ancestor comments.
	float, err := CreateComment(conn, CreateCommentParams{Body: "floating"}, nil)
	require.NoError(t, err)
	assert.Empty(t, float.ThingID, "a floating comment has no home")

	own, err := GetOwnComments(conn, a.ID)
	require.NoError(t, err)
	require.Len(t, own, 1, "only the homed comment, not the floating one")
	assert.Equal(t, one.ID, own[0].ID)
}

// A comment requires content: an empty body and title is rejected.
func TestCreateCommentRequiresBody(t *testing.T) {
	_, conn := connForTest(t)
	_, err := CreateComment(conn, CreateCommentParams{}, nil)
	var verr *ValidationError
	require.ErrorAs(t, err, &verr)
	assert.Equal(t, "body", verr.Field)
}
