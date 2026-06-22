package db

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

// tombstoned reports whether the single-column deleted_at query returns a
// non-NULL value for the bound args.
func tombstoned(t *testing.T, conn *sqlite.Conn, query string, args ...any) bool {
	t.Helper()
	var deleted bool
	err := QueryRow(conn, query, func(stmt *sqlite.Stmt) error {
		deleted = stmt.ColumnType(0) != sqlite.TypeNull
		return nil
	}, args...)
	require.NoError(t, err)
	return deleted
}

func TestDeleteThingCascade(t *testing.T) {
	_, conn := connForTest(t)

	// A thing owning a property and a comment, a child pointing at it, and a
	// peer it points at — so it is the target of one edge and the source of
	// another.
	thing, err := CreateThing(conn, CreateParams{
		Type:       ThingTypeWork,
		Title:      "delete me",
		Properties: map[string]json.RawMessage{"priority": json.RawMessage(`"high"`)},
	})
	require.NoError(t, err)
	child, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "child"})
	require.NoError(t, err)
	peer, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "peer"})
	require.NoError(t, err)

	_, err = CreateEdge(conn, child.ID, thing.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)
	_, err = CreateEdge(conn, thing.ID, peer.ID, CreateEdgeParams{Type: "blocks"})
	require.NoError(t, err)
	_, err = CreateComment(conn, CreateCommentParams{Body: "a note"}, []string{thing.ID})
	require.NoError(t, err)

	deleted, err := DeleteThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, thing.ID, deleted.ID, "returns the pre-deletion snapshot")

	// The thing and everything it owns are tombstoned.
	assert.True(t, tombstoned(t, conn, "SELECT deleted_at FROM things WHERE id = ?", thing.ID),
		"thing tombstoned")
	assert.True(t, tombstoned(t, conn, "SELECT deleted_at FROM properties WHERE thing_id = ? AND key = ?", thing.ID, "priority"),
		"property tombstoned")
	assert.True(t, tombstoned(t, conn, "SELECT deleted_at FROM comments WHERE thing_id = ?", thing.ID),
		"comment tombstoned")
	assert.True(t, tombstoned(t, conn, "SELECT deleted_at FROM edges WHERE source_id = ? AND target_id = ?", child.ID, thing.ID),
		"incoming edge tombstoned (thing is target)")
	assert.True(t, tombstoned(t, conn, "SELECT deleted_at FROM edges WHERE source_id = ? AND target_id = ?", thing.ID, peer.ID),
		"outgoing edge tombstoned (thing is source)")

	// Child things are NOT touched — they depend on the thing through edges, not
	// ownership.
	assert.False(t, tombstoned(t, conn, "SELECT deleted_at FROM things WHERE id = ?", child.ID),
		"child thing untouched")
	assert.False(t, tombstoned(t, conn, "SELECT deleted_at FROM things WHERE id = ?", peer.ID),
		"peer thing untouched")
}

func TestDeleteThingIsAtomic(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{
		Type:       ThingTypeWork,
		Title:      "atomic",
		Properties: map[string]json.RawMessage{"priority": json.RawMessage(`"high"`)},
	})
	require.NoError(t, err)

	// Force a mid-cascade failure: the cascade tombstones the thing and its
	// properties before it reaches comments, so dropping the comments table
	// makes that step error after earlier writes have landed. The single WithTx
	// must roll all of it back.
	require.NoError(t, Exec(conn, "DROP TABLE comments"))

	_, err = DeleteThing(conn, thing.ID)
	require.Error(t, err, "delete must fail when the comments step errors")

	assert.False(t, tombstoned(t, conn, "SELECT deleted_at FROM things WHERE id = ?", thing.ID),
		"thing tombstone rolled back")
	assert.False(t, tombstoned(t, conn, "SELECT deleted_at FROM properties WHERE thing_id = ? AND key = ?", thing.ID, "priority"),
		"property tombstone rolled back")
}

func TestDeleteThingNotFound(t *testing.T) {
	_, conn := connForTest(t)

	_, err := DeleteThing(conn, "nonexistent")
	require.Error(t, err)
	var nf *NotFoundError
	assert.ErrorAs(t, err, &nf, "missing thing is a NotFoundError")
}

func TestDeleteThingAlreadyDeleted(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "twice"})
	require.NoError(t, err)
	_, err = DeleteThing(conn, thing.ID)
	require.NoError(t, err)

	// A second delete sees no live row — already tombstoned reads as not found.
	_, err = DeleteThing(conn, thing.ID)
	require.Error(t, err)
	var nf *NotFoundError
	assert.ErrorAs(t, err, &nf, "re-deleting a tombstoned thing is a NotFoundError")
}
