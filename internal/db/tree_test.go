package db

import (
	"encoding/json"
	"strings"
	"testing"

	"zombiezen.com/go/sqlite"
)

func TestListRootThingsExcludesChildren(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "parent")
	child := mkThing(t, conn, "child")
	other := mkThing(t, conn, "other")

	if _, err := CreateEdge(conn, child.ID, parent.ID, CreateEdgeParams{Type: "child_of"}); err != nil {
		t.Fatalf("link child_of: %v", err)
	}

	roots, err := ListRootThings(conn)
	if err != nil {
		t.Fatalf("ListRootThings: %v", err)
	}
	if len(roots) != 2 {
		t.Fatalf("got %d roots, want 2: %+v", len(roots), roots)
	}
	ids := map[string]bool{}
	for _, r := range roots {
		ids[r.ID] = true
	}
	if !ids[parent.ID] || !ids[other.ID] || ids[child.ID] {
		t.Errorf("roots = %v; want parent + other only", ids)
	}
}

func TestListRootThingsTreatsUnlinkedChildAsRoot(t *testing.T) {
	_, conn := connForTest(t)
	parent := mkThing(t, conn, "parent")
	child := mkThing(t, conn, "child")

	if _, err := CreateEdge(conn, child.ID, parent.ID, CreateEdgeParams{Type: "child_of"}); err != nil {
		t.Fatalf("link: %v", err)
	}
	if _, err := DeleteEdge(conn, child.ID, parent.ID, "child_of", ""); err != nil {
		t.Fatalf("unlink: %v", err)
	}

	roots, err := ListRootThings(conn)
	if err != nil {
		t.Fatalf("ListRootThings: %v", err)
	}
	ids := map[string]bool{}
	for _, r := range roots {
		ids[r.ID] = true
	}
	if !ids[parent.ID] || !ids[child.ID] {
		t.Errorf("roots = %v; want parent + child both present", ids)
	}
}

func TestListRootThingsOrderByPriority(t *testing.T) {
	_, conn := connForTest(t)
	low := mkThingWithProps(t, conn, "low", map[string]string{"priority": `"low"`})
	crit := mkThingWithProps(t, conn, "crit", map[string]string{"priority": `"critical"`})
	none := mkThing(t, conn, "none")
	high := mkThingWithProps(t, conn, "high", map[string]string{"priority": `"high"`})
	med := mkThingWithProps(t, conn, "med", map[string]string{"priority": `"medium"`})

	roots, err := ListRootThings(conn)
	if err != nil {
		t.Fatalf("ListRootThings: %v", err)
	}
	gotIDs := make([]string, len(roots))
	for i, r := range roots {
		gotIDs[i] = r.ID
	}
	want := []string{crit.ID, high.ID, med.ID, low.ID, none.ID}
	for i := range want {
		if gotIDs[i] != want[i] {
			t.Errorf("position %d: got %s, want %s (titles: %s)", i, gotIDs[i], want[i], titles(roots))
		}
	}
}

func TestListRootThingsOrderBySeqWithinPriority(t *testing.T) {
	_, conn := connForTest(t)
	a := mkThingWithProps(t, conn, "a", map[string]string{"priority": `"high"`, "seq": "3000"})
	b := mkThingWithProps(t, conn, "b", map[string]string{"priority": `"high"`, "seq": "1000"})
	c := mkThingWithProps(t, conn, "c", map[string]string{"priority": `"high"`, "seq": "2000"})

	roots, err := ListRootThings(conn)
	if err != nil {
		t.Fatalf("ListRootThings: %v", err)
	}
	want := []string{b.ID, c.ID, a.ID}
	for i := range want {
		if roots[i].ID != want[i] {
			t.Errorf("position %d: got %s, want %s", i, roots[i].ID, want[i])
		}
	}
}

func TestListRootThingsAttachesProperties(t *testing.T) {
	_, conn := connForTest(t)
	mkThingWithProps(t, conn, "a", map[string]string{"priority": `"high"`, "area": `"spine"`})

	roots, err := ListRootThings(conn)
	if err != nil {
		t.Fatalf("ListRootThings: %v", err)
	}
	if len(roots) != 1 {
		t.Fatalf("got %d roots", len(roots))
	}
	if roots[0].Properties == nil {
		t.Fatal("properties not attached")
	}
	if string(roots[0].Properties["priority"]) != `"high"` {
		t.Errorf("priority = %s", roots[0].Properties["priority"])
	}
	if string(roots[0].Properties["area"]) != `"spine"` {
		t.Errorf("area = %s", roots[0].Properties["area"])
	}
}

func mkThingWithProps(t *testing.T, conn *sqlite.Conn, title string, props map[string]string) Thing {
	t.Helper()
	p := map[string]json.RawMessage{}
	for k, v := range props {
		p[k] = json.RawMessage(v)
	}
	thing, err := CreateThing(conn, CreateParams{Type: ThingTypeTask, Title: title, Properties: p})
	if err != nil {
		t.Fatalf("CreateThing(%s): %v", title, err)
	}
	return thing
}

func titles(things []Thing) string {
	names := make([]string, len(things))
	for i, t := range things {
		names[i] = t.Title
	}
	return strings.Join(names, " ")
}
