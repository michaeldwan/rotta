package db

import "testing"

func TestLoadForest(t *testing.T) {
	_, conn := connForTest(t)
	root := mkThing(t, conn, "root")
	c1 := mkThing(t, conn, "c1")
	c2 := mkThing(t, conn, "c2")
	gc := mkThing(t, conn, "gc")
	standalone := mkThing(t, conn, "standalone")

	link := func(src, tgt string) {
		t.Helper()
		if _, err := CreateEdge(conn, src, tgt, CreateEdgeParams{Type: "child_of"}); err != nil {
			t.Fatalf("link %s->%s: %v", src, tgt, err)
		}
	}
	link(c1.ID, root.ID)
	link(c2.ID, root.ID)
	link(gc.ID, c1.ID)

	forest, err := LoadForest(conn)
	if err != nil {
		t.Fatalf("LoadForest: %v", err)
	}
	if len(forest) != 2 {
		t.Fatalf("got %d roots, want 2", len(forest))
	}
	rootNode := forest[0]
	if rootNode.Thing.ID != root.ID {
		// roots ordered by created_at after priority; root was created first
		t.Errorf("first root = %s, want %s", rootNode.Thing.ID, root.ID)
	}
	if len(rootNode.Children) != 2 {
		t.Fatalf("root has %d children, want 2", len(rootNode.Children))
	}
	if len(rootNode.Children[0].Children) != 1 || rootNode.Children[0].Children[0].Thing.ID != gc.ID {
		t.Errorf("expected gc under c1; got %+v", rootNode.Children[0].Children)
	}
	if forest[1].Thing.ID != standalone.ID {
		t.Errorf("second root = %s, want %s", forest[1].Thing.ID, standalone.ID)
	}
}

func TestMaxUpdatedAt(t *testing.T) {
	_, conn := connForTest(t)
	got, err := MaxUpdatedAt(conn)
	if err != nil {
		t.Fatalf("MaxUpdatedAt empty: %v", err)
	}
	if got != "" {
		t.Errorf("empty DB watermark = %q, want \"\"", got)
	}
	mkThing(t, conn, "a")
	got, err = MaxUpdatedAt(conn)
	if err != nil {
		t.Fatalf("MaxUpdatedAt after insert: %v", err)
	}
	if got == "" {
		t.Errorf("expected non-empty watermark after insert")
	}
}
