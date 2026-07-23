package db

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestSetTagsReplacesAndRevives(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{Title: "tagged", Tags: []string{" API ", "web platform", "api"}})
	require.NoError(t, err)
	assert.Equal(t, []string{"api", "web-platform"}, thing.Tags)

	require.NoError(t, SetTags(conn, thing.ID, []string{"api", "database"}))
	tags, err := GetTags(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, []string{"api", "database"}, tags)
	assert.Equal(t, int64(1), scanInt(t, conn, "SELECT count(*) FROM tags WHERE thing_id = ? AND tag = 'web-platform' AND deleted_at IS NOT NULL", thing.ID))

	require.NoError(t, SetTags(conn, thing.ID, []string{"web platform"}))
	tags, err = GetTags(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, []string{"web-platform"}, tags)
	assert.Equal(t, int64(1), scanInt(t, conn, "SELECT count(*) FROM tags WHERE thing_id = ? AND tag = 'web-platform' AND deleted_at IS NULL", thing.ID))
	// The "remove omitted" half holds on this transition too: api and database,
	// live before this call, are now tombstoned.
	assert.Equal(t, int64(2), scanInt(t, conn, "SELECT count(*) FROM tags WHERE thing_id = ? AND tag IN ('api','database') AND deleted_at IS NOT NULL", thing.ID))
}

func TestNormalizeTagsCollapsesWhitespaceRuns(t *testing.T) {
	// strings.Fields collapses ANY run of whitespace to a single dash, not just a
	// lone space — the distinction a naive ReplaceAll(" ", "-") would miss.
	got, err := NormalizeTags([]string{"web   platform", "  Foo  Bar  "})
	require.NoError(t, err)
	assert.Equal(t, []string{"foo-bar", "web-platform"}, got)
}

func TestUpdateThingTagsPointerSemantics(t *testing.T) {
	_, conn := connForTest(t)
	ptr := func(s ...string) *[]string { return &s }
	thing, err := CreateThing(conn, CreateParams{Title: "t", Tags: []string{"a", "b"}})
	require.NoError(t, err)

	// nil Tags = leave unchanged, even while another field updates.
	prio := 1
	_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Priority: &prio})
	require.NoError(t, err)
	tags, err := GetTags(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, []string{"a", "b"}, tags, "nil Tags leaves the set unchanged")

	// A populated slice replaces the set.
	_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Tags: ptr("c")})
	require.NoError(t, err)
	tags, err = GetTags(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, []string{"c"}, tags, "a populated Tags replaces the set")

	// An explicit empty slice clears all tags.
	_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Tags: ptr()})
	require.NoError(t, err)
	tags, err = GetTags(conn, thing.ID)
	require.NoError(t, err)
	assert.Empty(t, tags, "an empty Tags clears the set")
}

func TestForestReadsAttachTags(t *testing.T) {
	// Every read path that returns things must attach tags — the four bulk
	// builders (ListRootThings, GetChildren, ListThings, ListReady) and the
	// single-thing hydrate path (GetThing) — or web/TUI/tree/show views render
	// empty tags. Each assertion here pins one call site so dropping its
	// attachTagsBulk/loadTags call fails rather than silently blanking tags.
	_, conn := connForTest(t)
	parent, err := CreateThing(conn, CreateParams{Title: "parent", Tags: []string{"root-tag"}})
	require.NoError(t, err)
	child, err := CreateThing(conn, CreateParams{Title: "child", Tags: []string{"child-tag"}})
	require.NoError(t, err)
	link(t, conn, child.ID, parent.ID, EdgeTypeChildOf)

	find := func(things []Thing, id string) *Thing {
		for i := range things {
			if things[i].ID == id {
				return &things[i]
			}
		}
		return nil
	}

	roots, err := ListRootThings(conn, nil)
	require.NoError(t, err)
	gotParent := find(roots, parent.ID)
	require.NotNil(t, gotParent, "parent is a forest root")
	assert.Equal(t, []string{"root-tag"}, gotParent.Tags, "ListRootThings attaches tags")

	children, err := GetChildren(conn, parent.ID)
	require.NoError(t, err)
	require.Len(t, children, 1)
	assert.Equal(t, []string{"child-tag"}, children[0].Tags, "GetChildren attaches tags")

	// ListThings enriches independently of the tags filter, so a dropped attach
	// here would still return the right rows — with empty tags. Assert on .Tags,
	// not just the titles the filter selects.
	listed, err := ListThings(conn, ListParams{Status: []Status{"open"}})
	require.NoError(t, err)
	gotListedParent := find(listed, parent.ID)
	require.NotNil(t, gotListedParent, "parent is listed")
	assert.Equal(t, []string{"root-tag"}, gotListedParent.Tags, "ListThings attaches tags")

	// ListReady: a canonical ready leaf (open, one approved goal) carrying a tag.
	leaf := mkThing(t, conn, "ready-leaf")
	require.NoError(t, SetTags(conn, leaf.ID, []string{"ready-tag"}))
	ready, err := ListReady(conn, ListReadyParams{})
	require.NoError(t, err)
	readyThings := make([]Thing, len(ready))
	for i := range ready {
		readyThings[i] = ready[i].Thing
	}
	gotReadyLeaf := find(readyThings, leaf.ID)
	require.NotNil(t, gotReadyLeaf, "leaf is ready")
	assert.Equal(t, []string{"ready-tag"}, gotReadyLeaf.Tags, "ListReady attaches tags")

	// The single-thing hydrate path (GetThing → loadTags) backs `things show`.
	got, err := GetThing(conn, parent.ID)
	require.NoError(t, err)
	assert.Equal(t, []string{"root-tag"}, got.Tags, "GetThing attaches tags")
}

func TestListThingsTagFilterAllOf(t *testing.T) {
	_, conn := connForTest(t)
	mk := func(title string, tags ...string) {
		_, err := CreateThing(conn, CreateParams{Title: title, Tags: tags})
		require.NoError(t, err)
	}
	mk("apiweb", "api", "web")
	mk("apidb", "api", "db")
	mk("webonly", "web")
	mk("untagged")

	// A single tag matches every thing carrying it.
	got, err := ListThings(conn, ListParams{Status: []Status{"open"}, Tags: []string{"api"}})
	require.NoError(t, err)
	assert.ElementsMatch(t, []string{"apiweb", "apidb"}, thingTitles(got))

	// Two tags narrow to things carrying BOTH (all-of, not any-of).
	got, err = ListThings(conn, ListParams{Status: []Status{"open"}, Tags: []string{"api", "web"}})
	require.NoError(t, err)
	assert.Equal(t, []string{"apiweb"}, thingTitles(got), "multi-tag filter is all-of")

	// A tag no thing carries matches nothing.
	got, err = ListThings(conn, ListParams{Status: []Status{"open"}, Tags: []string{"absent"}})
	require.NoError(t, err)
	assert.Empty(t, thingTitles(got))
}

func TestNormalizeTagsRejectsInvalidValues(t *testing.T) {
	for _, tags := range [][]string{{""}, {"\t"}, {"a,b"}, {"line\nbreak"}, {"spoof\u202efed"}} {
		_, err := NormalizeTags(tags)
		assert.Error(t, err, "tags=%q", tags)
	}
}

func TestDeleteThingTombstonesTags(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{Title: "tagged", Tags: []string{"api"}})
	require.NoError(t, err)
	_, _, err = DeleteThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, int64(1), scanInt(t, conn, "SELECT count(*) FROM tags WHERE thing_id = ? AND deleted_at IS NOT NULL", thing.ID))
}
