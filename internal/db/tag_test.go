package db

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

func columnTags(t *testing.T, conn *sqlite.Conn, id string) string {
	t.Helper()
	var raw string
	require.NoError(t, QueryRow(
		conn,
		"SELECT tags FROM things WHERE id = ?",
		func(stmt *sqlite.Stmt) error {
			raw = stmt.ColumnText(0)
			return nil
		},
		id,
	))
	return raw
}

func TestNormalizeTagsCollapsesWhitespaceRuns(t *testing.T) {
	// strings.Fields collapses ANY run of whitespace to a single dash, not just a
	// lone space — the distinction a naive ReplaceAll(" ", "-") would miss.
	got, err := NormalizeTags([]string{"web   platform", "  Foo  Bar  "})
	require.NoError(t, err)
	assert.Equal(t, []string{"foo-bar", "web-platform"}, got)
}

func TestTagsColumnDoesNotEscapeHTMLSensitiveCharacters(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{Title: "tagged", Tags: []string{"r&d<review>"}})
	require.NoError(t, err)

	assert.Equal(t, `["r&d<review>"]`, columnTags(t, conn, thing.ID))

	tags := []string{"a>b"}
	_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Tags: &tags})
	require.NoError(t, err)
	assert.Equal(t, `["a>b"]`, columnTags(t, conn, thing.ID))
}

func TestTagsRoundTripOnCreateAndUpdate(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{Title: "tagged", Tags: []string{" API ", "web platform", "api"}})
	require.NoError(t, err)
	assert.Equal(t, []string{"api", "web-platform"}, thing.Tags)

	priority := 1
	unchanged, _, err := UpdateThing(conn, thing.ID, UpdateParams{Priority: &priority})
	require.NoError(t, err)
	assert.Equal(t, []string{"api", "web-platform"}, unchanged.Tags)

	tags := []string{"database"}
	updated, _, err := UpdateThing(conn, thing.ID, UpdateParams{Tags: &tags})
	require.NoError(t, err)
	assert.Equal(t, []string{"database"}, updated.Tags)

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, []string{"database"}, got.Tags)

	empty := []string{}
	updated, _, err = UpdateThing(conn, thing.ID, UpdateParams{Tags: &empty})
	require.NoError(t, err)
	assert.Empty(t, updated.Tags)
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

	got, err := ListThings(conn, ListParams{Status: []Status{"open"}, Tags: []string{"api"}})
	require.NoError(t, err)
	assert.ElementsMatch(t, []string{"apiweb", "apidb"}, thingTitles(got))

	got, err = ListThings(conn, ListParams{Status: []Status{"open"}, Tags: []string{"api", "web"}})
	require.NoError(t, err)
	assert.Equal(t, []string{"apiweb"}, thingTitles(got), "multi-tag filter is all-of")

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
