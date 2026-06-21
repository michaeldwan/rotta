package db

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestLoadForest(t *testing.T) {
	_, conn := connForTest(t)
	root := mkThing(t, conn, "root")
	c1 := mkThing(t, conn, "c1")
	c2 := mkThing(t, conn, "c2")
	gc := mkThing(t, conn, "gc")
	standalone := mkThing(t, conn, "standalone")

	link := func(src, tgt string) {
		t.Helper()
		_, err := CreateEdge(conn, src, tgt, CreateEdgeParams{Type: "child_of"})
		require.NoError(t, err, "link %s->%s", src, tgt)
	}
	link(c1.ID, root.ID)
	link(c2.ID, root.ID)
	link(gc.ID, c1.ID)

	forest, err := LoadForest(conn, nil)
	require.NoError(t, err, "LoadForest")
	require.Len(t, forest, 2, "got %d roots, want 2", len(forest))
	rootNode := forest[0]
	// roots ordered by created_at after priority; root was created first
	assert.Equal(t, root.ID, rootNode.Thing.ID, "first root = %s, want %s", rootNode.Thing.ID, root.ID)
	require.Len(t, rootNode.Children, 2, "root has %d children, want 2", len(rootNode.Children))
	require.Len(t, rootNode.Children[0].Children, 1, "expected gc under c1; got %+v", rootNode.Children[0].Children)
	assert.Equal(t, gc.ID, rootNode.Children[0].Children[0].Thing.ID, "expected gc under c1; got %+v", rootNode.Children[0].Children)
	assert.Equal(t, standalone.ID, forest[1].Thing.ID, "second root = %s, want %s", forest[1].Thing.ID, standalone.ID)
}

func TestDataVersion(t *testing.T) {
	database, conn := connForTest(t)
	ctx := context.Background()

	v0, err := database.DataVersion(ctx)
	require.NoError(t, err, "DataVersion initial")

	// The whole mechanism depends on the watermark conn being distinct from the
	// conn writes land on — data_version only advances for *other*-connection
	// commits. This holds because PoolSize > 1 hands DataVersion a second conn;
	// assert it so a pool-config regression points here, not at a confusing
	// "value didn't advance".
	require.NotSame(t, conn, database.wmConn, "watermark conn must differ from the write conn")

	// A commit on another connection (the pooled conn here, distinct from the
	// pinned watermark conn) advances data_version. The insert carries an
	// arbitrary updated_at; data_version moves regardless — that's the change a
	// MAX(updated_at) watermark would miss when a sync imports an older row.
	mkThing(t, conn, "a")
	v1, err := database.DataVersion(ctx)
	require.NoError(t, err, "DataVersion after insert")
	assert.NotEqual(t, v0, v1, "data_version advances after a write on another connection")

	// No write between reads → unchanged, so the TUI's poll stays a no-op.
	v2, err := database.DataVersion(ctx)
	require.NoError(t, err, "DataVersion no-op")
	assert.Equal(t, v1, v2, "data_version is stable when nothing changed")
}

// A poll goroutine can outlive the program (Bubble Tea doesn't join tea.Cmd
// goroutines), reaching DataVersion after Close has begun. It must error rather
// than check a connection out of the closing pool and hang its drain loop. Uses
// a dedicated Open (not openTestDB) because it closes the DB itself.
func TestDataVersionAfterCloseErrors(t *testing.T) {
	database, err := Open(filepath.Join(t.TempDir(), "wm.db"))
	require.NoError(t, err, "Open")
	ctx := context.Background()

	_, err = database.DataVersion(ctx)
	require.NoError(t, err, "pin the watermark conn before close")

	require.NoError(t, database.Close(), "Close returns the pinned conn and closes cleanly")

	_, err = database.DataVersion(ctx)
	assert.Error(t, err, "DataVersion after Close must error, not acquire a conn")
}
