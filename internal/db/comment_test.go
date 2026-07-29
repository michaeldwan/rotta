package db

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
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

func TestReconcileCommentsRemovesOwnCommentAndStampsProvenance(t *testing.T) {
	t.Setenv("THINGS_ACTOR", "comment-remover")
	_, conn := connForTest(t)
	thing := mkThing(t, conn, "thing")
	comment, err := CreateComment(conn, CreateCommentParams{Body: "stale guidance"}, []string{thing.ID})
	require.NoError(t, err)

	decls := []CommentDeclaration{{ID: &comment.ID, Remove: true}}
	_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Comments: &decls})
	require.NoError(t, err)

	comments, err := GetOwnComments(conn, thing.ID)
	require.NoError(t, err)
	assert.Empty(t, comments, "a removed comment must not surface in its owner's view")

	var deletedAt, updatedAt int64
	var updatedBy string
	err = QueryRow(conn,
		"SELECT deleted_at, updated_at, updated_by FROM comments WHERE id = ?",
		func(stmt *sqlite.Stmt) error {
			deletedAt = stmt.ColumnInt64(0)
			updatedAt = stmt.ColumnInt64(1)
			updatedBy = stmt.ColumnText(2)
			return nil
		},
		comment.ID,
	)
	require.NoError(t, err)
	assert.Positive(t, deletedAt)
	assert.Equal(t, deletedAt, updatedAt)
	assert.Equal(t, "comment-remover", updatedBy)
}

func TestReconcileCommentsRejectsInvalidDeclarations(t *testing.T) {
	_, conn := connForTest(t)
	thing := mkThing(t, conn, "thing")
	other := mkThing(t, conn, "other")
	comment, err := CreateComment(conn, CreateCommentParams{Body: "keep me"}, []string{thing.ID})
	require.NoError(t, err)
	otherComment, err := CreateComment(conn, CreateCommentParams{Body: "not yours"}, []string{other.ID})
	require.NoError(t, err)

	for name, decls := range map[string][]CommentDeclaration{
		"unknown id": {{ID: &otherComment.ID, Remove: true}},
		"bare id":    {{ID: &comment.ID}},
		"duplicate id": {
			{ID: &comment.ID, Remove: true},
			{ID: &comment.ID, Remove: true},
		},
	} {
		t.Run(name, func(t *testing.T) {
			_, _, err := UpdateThing(conn, thing.ID, UpdateParams{Comments: &decls})
			require.Error(t, err)
			var ve *ValidationError
			require.ErrorAs(t, err, &ve)
			switch name {
			case "unknown id":
				assert.Contains(t, ve.Message, "unknown comment id")
				assert.Contains(t, ve.Message, "on this thing")
			case "bare id":
				assert.Contains(t, ve.Message, "must be true")
			case "duplicate id":
				assert.Contains(t, ve.Message, "more than once")
			}

			comments, getErr := GetOwnComments(conn, thing.ID)
			require.NoError(t, getErr)
			assert.Len(t, comments, 1, "a rejected payload must roll back")
		})
	}
}

func TestLatestCommentCreatedAtChunksDeduplicatedIDs(t *testing.T) {
	_, conn := connForTest(t)
	first := mkThing(t, conn, "first")
	second := mkThing(t, conn, "second")
	withoutComment := mkThing(t, conn, "without comment")

	older, err := CreateComment(conn, CreateCommentParams{Body: "older"}, []string{first.ID})
	require.NoError(t, err)
	newer, err := CreateComment(conn, CreateCommentParams{Body: "newer"}, []string{first.ID})
	require.NoError(t, err)
	onSecond, err := CreateComment(conn, CreateCommentParams{Body: "second"}, []string{second.ID})
	require.NoError(t, err)
	require.NoError(t, Exec(conn, "UPDATE comments SET created_at = ? WHERE id = ?", 100, older.ID))
	require.NoError(t, Exec(conn, "UPDATE comments SET created_at = ? WHERE id = ?", 300, newer.ID))
	require.NoError(t, Exec(conn, "UPDATE comments SET created_at = ? WHERE id = ?", 200, onSecond.ID))

	oldLimit := conn.Limit(sqlite.LimitVariableNumber, 2)
	require.Greater(t, oldLimit, int32(2))
	t.Cleanup(func() { conn.Limit(sqlite.LimitVariableNumber, oldLimit) })

	latest, err := LatestCommentCreatedAt(conn, []string{
		first.ID,
		first.ID,
		second.ID,
		withoutComment.ID,
		second.ID,
	})
	require.NoError(t, err)
	assert.Equal(t, map[string]string{
		first.ID:  FormatMS(300),
		second.ID: FormatMS(200),
	}, latest)
}

func TestReconcileCommentsEmptyPayloadIsNoOp(t *testing.T) {
	_, conn := connForTest(t)
	thing := mkThing(t, conn, "thing")
	comment, err := CreateComment(conn, CreateCommentParams{Body: "keep me"}, []string{thing.ID})
	require.NoError(t, err)

	decls := []CommentDeclaration{}
	_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Comments: &decls})
	require.NoError(t, err)

	comments, err := GetOwnComments(conn, thing.ID)
	require.NoError(t, err)
	require.Len(t, comments, 1)
	assert.Equal(t, comment.ID, comments[0].ID)
}

func TestReconcileCommentsRemovesInheritedComment(t *testing.T) {
	_, conn := connForTest(t)
	ancestor := mkThing(t, conn, "ancestor")
	descendant := mkThing(t, conn, "descendant")
	link(t, conn, descendant.ID, ancestor.ID, EdgeTypeChildOf)
	comment, err := CreateComment(conn, CreateCommentParams{Body: "obsolete instruction"}, []string{ancestor.ID})
	require.NoError(t, err)

	inherited, err := GetAncestorComments(conn, descendant.ID)
	require.NoError(t, err)
	require.Len(t, inherited, 1)
	assert.Equal(t, comment.ID, inherited[0].ID)

	decls := []CommentDeclaration{{ID: &comment.ID, Remove: true}}
	_, _, err = UpdateThing(conn, ancestor.ID, UpdateParams{Comments: &decls})
	require.NoError(t, err)

	inherited, err = GetAncestorComments(conn, descendant.ID)
	require.NoError(t, err)
	assert.Empty(t, inherited, "a removed ancestor comment must not inherit")
}
