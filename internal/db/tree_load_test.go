package db

import (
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

	forest, err := LoadForest(conn)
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

func TestMaxUpdatedAt(t *testing.T) {
	_, conn := connForTest(t)
	got, err := MaxUpdatedAt(conn)
	require.NoError(t, err, "MaxUpdatedAt empty")
	assert.Empty(t, got, "empty DB watermark = %q, want \"\"", got)
	mkThing(t, conn, "a")
	got, err = MaxUpdatedAt(conn)
	require.NoError(t, err, "MaxUpdatedAt after insert")
	assert.NotEmpty(t, got, "expected non-empty watermark after insert")
}
