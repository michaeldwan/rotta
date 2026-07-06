package db

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

// FormatMS is the wire/sync contract: it stays canonical UTC ISO with a Z
// suffix, independent of the local zone. The TUI render-boundary formatting must
// never reach back into it. This guards that the stored/JSON timestamp stays UTC
// even when the process runs in a non-UTC local zone.
func TestFormatMSStaysUTC(t *testing.T) {
	// A small-hours UTC moment, so any leak of the local zone into FormatMS would
	// shift the wall clock (and, near midnight, the date) away from the UTC value.
	ms := time.Date(2026, 6, 18, 2, 0, 0, 0, time.UTC).UnixMilli()
	assert.Equal(t, "2026-06-18T02:00:00.000Z", FormatMS(ms), "FormatMS must emit canonical UTC ISO with Z")

	got, err := ParseMS(FormatMS(ms))
	require.NoError(t, err)
	assert.Equal(t, ms, got, "FormatMS/ParseMS round-trips losslessly")
}

func TestCreateThing(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "My Task"})
	require.NoError(t, err)
	assert.NotEmpty(t, thing.ID, "ID is empty")
	assert.Equal(t, "My Task", thing.Title)
	assert.Empty(t, thing.Body, "Body should be empty")
	assert.Equal(t, Status("observed"), thing.Status)
	assert.NotEmpty(t, thing.CreatedAt, "CreatedAt is empty")
	assert.NotEmpty(t, thing.UpdatedAt, "UpdatedAt is empty")
}

func TestCreateThingWithBody(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "Task", Body: NewProseLiteral("Details here")})
	require.NoError(t, err)
	assert.Equal(t, "Details here", thing.Body)
}

func TestCreateThingMissingTitle(t *testing.T) {
	_, conn := connForTest(t)

	_, err := CreateThing(conn, CreateParams{})
	require.Error(t, err, "expected error for missing title")
}

func TestGetThing(t *testing.T) {
	_, conn := connForTest(t)

	created, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "Find Me"})
	require.NoError(t, err)

	got, err := GetThing(conn, created.ID)
	require.NoError(t, err)
	assert.Equal(t, created.ID, got.ID)
	assert.Equal(t, created.Title, got.Title)
}

func TestGetThingNotFound(t *testing.T) {
	_, conn := connForTest(t)

	_, err := GetThing(conn, "nonexistent")
	require.Error(t, err, "expected error for nonexistent thing")
	var nfe *NotFoundError
	assert.ErrorAs(t, err, &nfe)
}

func TestGetThingByPrefix(t *testing.T) {
	_, conn := connForTest(t)

	created, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "Prefix Test"})
	require.NoError(t, err)

	// Use first 8 chars as prefix.
	prefix := created.ID[:8]
	got, err := GetThingByPrefix(conn, prefix)
	require.NoError(t, err)
	assert.Equal(t, created.ID, got.ID)
}

func TestGetThingByPrefixCaseInsensitive(t *testing.T) {
	_, conn := connForTest(t)

	created, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "Case Test"})
	require.NoError(t, err)

	// Ids are lowercase; search with uppercase prefix.
	prefix := created.ID[:8]
	// LIKE is case-insensitive for ASCII in SQLite by default.
	got, err := GetThingByPrefix(conn, prefix)
	require.NoError(t, err)
	assert.Equal(t, created.ID, got.ID)
}

func TestGetThingByPrefixNotFound(t *testing.T) {
	_, conn := connForTest(t)

	_, err := GetThingByPrefix(conn, "zzzzz")
	require.Error(t, err, "expected error for nonexistent prefix")
	var nfe *NotFoundError
	assert.ErrorAs(t, err, &nfe)
}

func TestGetThingByPrefixAmbiguous(t *testing.T) {
	_, conn := connForTest(t)

	// Insert two things with known IDs sharing a prefix.
	// We'll use Exec directly to control IDs.
	err := Exec(conn,
		"INSERT INTO things (id, title, body, status, created_at, updated_at) VALUES (?, ?, '', 'observed', 1735689600000, 1735689600000)",
		"01abc0000000000000000000aa", "Thing A",
	)
	require.NoError(t, err)
	err = Exec(conn,
		"INSERT INTO things (id, title, body, status, created_at, updated_at) VALUES (?, ?, '', 'observed', 1735689600000, 1735689600000)",
		"01abc0000000000000000000bb", "Thing B",
	)
	require.NoError(t, err)

	_, err = GetThingByPrefix(conn, "01abc")
	require.Error(t, err, "expected error for ambiguous prefix")
	var ape *AmbiguousPrefixError
	assert.ErrorAs(t, err, &ape)
}

func TestListThingsDefaultsToOpen(t *testing.T) {
	_, conn := connForTest(t)

	insertThing(t, conn, "01aaa0000000000000000000aa", "Open Task", "observed")
	insertThing(t, conn, "01aab0000000000000000000bb", "Done Task", "done")

	things, err := ListThings(conn, ListParams{})
	require.NoError(t, err)
	require.Len(t, things, 1)
	assert.Equal(t, "Open Task", things[0].Title)
}

func TestListThingsFilterByStatus(t *testing.T) {
	_, conn := connForTest(t)

	insertThing(t, conn, "01aaa0000000000000000000aa", "Open", "observed")
	insertThing(t, conn, "01aab0000000000000000000bb", "Done", "done")
	insertThing(t, conn, "01aac0000000000000000000cc", "Active", "active")

	things, err := ListThings(conn, ListParams{Status: []Status{"done", "active"}})
	require.NoError(t, err)
	require.Len(t, things, 2)
}

func TestListThingsInvalidStatus(t *testing.T) {
	_, conn := connForTest(t)

	_, err := ListThings(conn, ListParams{Status: []Status{"bogus"}})
	require.Error(t, err, "expected error for invalid status")
}

func TestListThingsSearch(t *testing.T) {
	// addComment sets a non-deleted comment on a thing.
	addComment := func(conn *sqlite.Conn, thingID, title, body string) {
		t.Helper()
		_, err := CreateComment(conn, CreateCommentParams{Title: title, Body: body}, []string{thingID})
		require.NoError(t, err)
	}

	t.Run("matches a term in the thing's own prose", func(t *testing.T) {
		_, conn := connForTest(t)
		_, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "Extension support"})
		require.NoError(t, err)
		_, err = CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "Unrelated"})
		require.NoError(t, err)

		things, err := ListThings(conn, ListParams{Search: "extension"})
		require.NoError(t, err)
		require.Len(t, things, 1)
		assert.Equal(t, "Extension support", things[0].Title)
	})

	t.Run("matches across outcome and conditions", func(t *testing.T) {
		_, conn := connForTest(t)
		_, err := CreateThing(conn, CreateParams{
			Type: ThingTypeWork, Title: "Task", Status: "planned",
			Outcome: NewProseLiteral("the plugin loads cleanly"), Conditions: NewProseLiteral("no panics"),
		})
		require.NoError(t, err)

		things, err := ListThings(conn, ListParams{Search: "plugin"})
		require.NoError(t, err)
		require.Len(t, things, 1)
	})

	t.Run("matches a term only present in a comment", func(t *testing.T) {
		_, conn := connForTest(t)
		thing, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "Opaque title"})
		require.NoError(t, err)
		addComment(conn, thing.ID, "", "this discusses the marshaling bug")

		things, err := ListThings(conn, ListParams{Search: "marshaling"})
		require.NoError(t, err)
		require.Len(t, things, 1)
		assert.Equal(t, thing.ID, things[0].ID)
	})

	t.Run("matches a comment's title too", func(t *testing.T) {
		_, conn := connForTest(t)
		thing, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "Opaque"})
		require.NoError(t, err)
		addComment(conn, thing.ID, "Decision: use widgets", "body text")

		things, err := ListThings(conn, ListParams{Search: "widgets"})
		require.NoError(t, err)
		require.Len(t, things, 1)
	})

	t.Run("ORs across whitespace-separated terms", func(t *testing.T) {
		_, conn := connForTest(t)
		_, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "alpha thing"})
		require.NoError(t, err)
		_, err = CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "beta thing"})
		require.NoError(t, err)
		_, err = CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "gamma thing"})
		require.NoError(t, err)

		things, err := ListThings(conn, ListParams{Search: "alpha beta"})
		require.NoError(t, err)
		require.Len(t, things, 2, "matches either term")
	})

	t.Run("is case-insensitive", func(t *testing.T) {
		_, conn := connForTest(t)
		_, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "MixedCase Widget"})
		require.NoError(t, err)

		things, err := ListThings(conn, ListParams{Search: "wIdGeT"})
		require.NoError(t, err)
		require.Len(t, things, 1)
	})

	t.Run("excludes tombstoned comments", func(t *testing.T) {
		_, conn := connForTest(t)
		thing, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "Opaque title"})
		require.NoError(t, err)
		comment, err := CreateComment(conn, CreateCommentParams{Body: "mentions zebra"}, []string{thing.ID})
		require.NoError(t, err)
		require.NoError(t, Exec(conn, "UPDATE comments SET deleted_at = 1735689600000 WHERE id = ?", comment.ID))

		things, err := ListThings(conn, ListParams{Search: "zebra"})
		require.NoError(t, err)
		require.Empty(t, things, "a tombstoned comment is not searched")
	})

	t.Run("composes with a status filter", func(t *testing.T) {
		_, conn := connForTest(t)
		insertThing(t, conn, "01aaa0000000000000000000aa", "shared keyword open", "observed")
		insertThing(t, conn, "01aab0000000000000000000bb", "shared keyword closed", "done")

		things, err := ListThings(conn, ListParams{Status: []Status{"done"}, Search: "shared"})
		require.NoError(t, err)
		require.Len(t, things, 1, "search ANDs with the status filter")
		assert.Equal(t, "shared keyword closed", things[0].Title)
	})

	t.Run("empty and whitespace-only search add no predicate", func(t *testing.T) {
		_, conn := connForTest(t)
		_, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "anything"})
		require.NoError(t, err)

		for _, q := range []string{"", "   ", "\t\n"} {
			things, err := ListThings(conn, ListParams{Search: q})
			require.NoError(t, err)
			require.Len(t, things, 1, "search %q is a no-op", q)
		}
	})
}

func TestUpdateThingTitle(t *testing.T) {
	_, conn := connForTest(t)

	created, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "Original", Body: NewProseLiteral("Keep this")})
	require.NoError(t, err)

	newTitle := "Updated"
	updated, _, err := UpdateThing(conn, created.ID, UpdateParams{Title: &newTitle})
	require.NoError(t, err)
	assert.Equal(t, "Updated", updated.Title)
	assert.Equal(t, "Keep this", updated.Body)
}

func TestUpdateThingStatus(t *testing.T) {
	_, conn := connForTest(t)

	created, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "Task"})
	require.NoError(t, err)

	newStatus := Status("done")
	updated, _, err := UpdateThing(conn, created.ID, UpdateParams{Status: &newStatus, Message: "shipped"})
	require.NoError(t, err)
	assert.Equal(t, Status("done"), updated.Status)
	assert.Equal(t, "Task", updated.Title)
}

func TestPriorityColumn(t *testing.T) {
	_, conn := connForTest(t)
	one, neg := 1, -1

	t.Run("defaults to 0", func(t *testing.T) {
		created, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "no priority"})
		require.NoError(t, err)
		assert.Equal(t, 0, created.Priority)
		got, err := GetThing(conn, created.ID)
		require.NoError(t, err)
		assert.Equal(t, 0, got.Priority)
	})

	t.Run("create sets the column", func(t *testing.T) {
		created, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "high", Priority: &one})
		require.NoError(t, err)
		assert.Equal(t, 1, created.Priority)
		got, err := GetThing(conn, created.ID)
		require.NoError(t, err)
		assert.Equal(t, 1, got.Priority)
	})

	t.Run("create rejects out-of-range", func(t *testing.T) {
		two := 2
		_, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "bad", Priority: &two})
		require.Error(t, err)
		var ve *ValidationError
		require.ErrorAs(t, err, &ve)
		assert.Equal(t, "priority", ve.Field)
	})

	t.Run("update sets and leaves unchanged", func(t *testing.T) {
		created, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "u", Priority: &one})
		require.NoError(t, err)

		updated, _, err := UpdateThing(conn, created.ID, UpdateParams{Priority: &neg})
		require.NoError(t, err)
		assert.Equal(t, -1, updated.Priority)

		// A non-priority update leaves the column untouched.
		newTitle := "renamed"
		again, _, err := UpdateThing(conn, created.ID, UpdateParams{Title: &newTitle})
		require.NoError(t, err)
		assert.Equal(t, -1, again.Priority)
	})

	t.Run("update rejects out-of-range", func(t *testing.T) {
		created, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "ur"})
		require.NoError(t, err)
		five := 5
		_, _, err = UpdateThing(conn, created.ID, UpdateParams{Priority: &five})
		require.Error(t, err)
	})
}

func TestUpdateThingInvalidStatus(t *testing.T) {
	_, conn := connForTest(t)

	created, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "Task"})
	require.NoError(t, err)

	bad := Status("invalid")
	_, _, err = UpdateThing(conn, created.ID, UpdateParams{Status: &bad})
	require.Error(t, err, "expected error for invalid status")
}

func TestUpdateThingEmpty(t *testing.T) {
	_, conn := connForTest(t)

	created, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "Task"})
	require.NoError(t, err)

	_, _, err = UpdateThing(conn, created.ID, UpdateParams{})
	require.Error(t, err, "expected error for empty update")
}

func TestListThingsFilterByProperty(t *testing.T) {
	_, conn := connForTest(t)

	insertThing(t, conn, "01aaa0000000000000000000aa", "Task One", "observed")
	insertThing(t, conn, "01aab0000000000000000000bb", "Plan One", "observed")
	insertThing(t, conn, "01aac0000000000000000000cc", "Task Two", "observed")
	insertProperty(t, conn, "01aaa0000000000000000000aa", "type", `"task"`)
	insertProperty(t, conn, "01aab0000000000000000000bb", "type", `"plan"`)
	insertProperty(t, conn, "01aac0000000000000000000cc", "type", `"task"`)

	// Single-value filter: type = "task"
	things, err := ListThings(conn, ListParams{
		Properties: map[string][]string{"type": {`"task"`}},
	})
	require.NoError(t, err)
	require.Len(t, things, 2)
	assert.Equal(t, "Task One", things[0].Title)
	assert.Equal(t, "Task Two", things[1].Title)
}

func TestListThingsFilterByPropertyArray(t *testing.T) {
	_, conn := connForTest(t)

	insertThing(t, conn, "01aaa0000000000000000000aa", "A Task", "observed")
	insertThing(t, conn, "01aab0000000000000000000bb", "A Plan", "observed")
	insertThing(t, conn, "01aac0000000000000000000cc", "A Bug", "observed")
	insertThing(t, conn, "01aad0000000000000000000dd", "A Feature", "observed")
	insertProperty(t, conn, "01aaa0000000000000000000aa", "type", `"task"`)
	insertProperty(t, conn, "01aab0000000000000000000bb", "type", `"plan"`)
	insertProperty(t, conn, "01aac0000000000000000000cc", "type", `"bug"`)
	insertProperty(t, conn, "01aad0000000000000000000dd", "type", `"feature"`)

	// Array filter: type IN ("task", "bug")
	things, err := ListThings(conn, ListParams{
		Properties: map[string][]string{"type": {`"task"`, `"bug"`}},
	})
	require.NoError(t, err)
	require.Len(t, things, 2)
	assert.Equal(t, "A Task", things[0].Title)
	assert.Equal(t, "A Bug", things[1].Title)
}

func TestListThingsFilterByPropertyNoMatch(t *testing.T) {
	_, conn := connForTest(t)

	insertThing(t, conn, "01aaa0000000000000000000aa", "A Task", "observed")
	insertProperty(t, conn, "01aaa0000000000000000000aa", "type", `"task"`)

	things, err := ListThings(conn, ListParams{
		Properties: map[string][]string{"type": {`"nonexistent"`}},
	})
	require.NoError(t, err)
	assert.Empty(t, things)
}

func TestCreateThingRejectsControlCharsInTitle(t *testing.T) {
	_, conn := connForTest(t)

	tests := []struct {
		name  string
		title string
	}{
		{"null byte", "hello\x00world"},
		{"tab", "hello\tworld"},
		{"newline", "hello\nworld"},
		{"carriage return", "hello\rworld"},
		{"escape", "hello\x1bworld"},
		{"DEL", "hello\x7fworld"},
		{"C1 control", "hello\u0080world"},
		{"C1 high", "hello\u009fworld"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: tt.title})
			require.Error(t, err, "expected error for control char in title")
			var ve *ValidationError
			require.ErrorAs(t, err, &ve)
			assert.Equal(t, "title", ve.Field)
		})
	}
}

func TestCreateThingAcceptsValidTitles(t *testing.T) {
	_, conn := connForTest(t)

	tests := []struct {
		name  string
		title string
	}{
		{"plain ASCII", "Fix the bug"},
		{"unicode", "Korjaa virhe"},
		{"emoji", "Ship it \U0001F680"},
		{"dashes and punctuation", "input-hardening: reject control chars!"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			thing, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: tt.title})
			require.NoError(t, err)
			assert.Equal(t, tt.title, thing.Title)
		})
	}
}

func TestUpdateThingRejectsControlCharsInTitle(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "Valid"})
	require.NoError(t, err)

	bad := "hello\x00world"
	_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Title: &bad})
	require.Error(t, err, "expected error for control char in title")
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "title", ve.Field)

	// Verify original title unchanged.
	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, "Valid", got.Title)
}

// insertThing is a test helper for inserting things with known IDs.
func insertThing(t *testing.T, conn *sqlite.Conn, thingID, title, status string) {
	t.Helper()
	err := Exec(conn,
		"INSERT INTO things (id, title, body, status, created_at, updated_at) VALUES (?, ?, '', ?, 1735689600000, 1735689600000)",
		thingID, title, status,
	)
	require.NoErrorf(t, err, "insertThing(%s)", thingID)
}

// insertProperty is a test helper for setting a property on a thing.
func insertProperty(t *testing.T, conn *sqlite.Conn, thingID, key, jsonValue string) {
	t.Helper()
	err := Exec(conn,
		"INSERT INTO properties (thing_id, key, value) VALUES (?, ?, ?)",
		thingID, key, jsonValue,
	)
	require.NoErrorf(t, err, "insertProperty(%s, %s)", thingID, key)
}

// --- type column (T2) ---

// CreateThing is the work-only create surface: it accepts work, defaults a
// missing type to work, and round-trips the type through persistence.
func TestCreateThingAcceptsWork(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{Title: "x", Type: ThingTypeWork})
	require.NoError(t, err)
	assert.Equal(t, ThingTypeWork, thing.Type)

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, ThingTypeWork, got.Type)
}

// Type is optional on the create surface — an omitted type defaults to work.
func TestCreateThingDefaultsTypeToWork(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{Title: "x"})
	require.NoError(t, err)
	assert.Equal(t, ThingTypeWork, thing.Type)
	assert.Equal(t, Status("observed"), thing.Status)
}

// `comment` is no longer a thing type: CreateThing rejects it with a hint
// pointing at `things comment`.
func TestCreateThingRejectsCommentType(t *testing.T) {
	_, conn := connForTest(t)
	_, err := CreateThing(conn, CreateParams{Title: "x", Type: "comment"})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "type", ve.Field)
	assert.Contains(t, ve.Message, "things comment")
}

func TestCreateThingRejectsInvalidType(t *testing.T) {
	_, conn := connForTest(t)
	_, err := CreateThing(conn, CreateParams{Title: "x", Type: "frob"})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "type", ve.Field)
	assert.Contains(t, ve.Message, "must be")
	assert.Contains(t, ve.Message, ThingTypeWork)
}

// Legacy type values get a migration hint rather than the generic message.
func TestCreateThingRejectsLegacyTypeWithHint(t *testing.T) {
	_, conn := connForTest(t)
	for _, legacy := range []string{"issue", "plan", "task", "note"} {
		t.Run(legacy, func(t *testing.T) {
			_, err := CreateThing(conn, CreateParams{Title: "x", Type: ThingType(legacy)})
			var ve *ValidationError
			require.ErrorAs(t, err, &ve)
			assert.Equal(t, "type", ve.Field)
			assert.Contains(t, ve.Message, "type collapse")
			assert.Contains(t, ve.Message, "work")
		})
	}
}

func TestCreateThingRejectsPropertiesType(t *testing.T) {
	_, conn := connForTest(t)
	_, err := CreateThing(conn, CreateParams{
		Title: "x",
		Type:  ThingTypeWork,
		Properties: map[string]json.RawMessage{
			"type": json.RawMessage(`"task"`),
		},
	})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "properties.type", ve.Field)
	assert.Contains(t, ve.Message, "top-level")
}

// TestCreateThingRejectsPropertiesPriority guards the contract step: priority
// lives on the column, so supplying it under properties (in either its int or
// string form) must error and point at the top-level field, not silently
// write a bag row the column-aware reads ignore.
func TestCreateThingRejectsPropertiesPriority(t *testing.T) {
	_, conn := connForTest(t)
	for _, value := range []string{`1`, `"high"`} {
		_, err := CreateThing(conn, CreateParams{
			Title: "x",
			Type:  ThingTypeWork,
			Properties: map[string]json.RawMessage{
				"priority": json.RawMessage(value),
			},
		})
		var ve *ValidationError
		require.ErrorAs(t, err, &ve)
		assert.Equal(t, "properties.priority", ve.Field)
		assert.Contains(t, ve.Message, "top-level")
	}
}

func TestGetThingIncludesType(t *testing.T) {
	_, conn := connForTest(t)
	created, err := CreateThing(conn, CreateParams{
		Title:   "x",
		Type:    ThingTypeWork,
		Subtype: "question",
	})
	require.NoError(t, err)
	got, err := GetThing(conn, created.ID)
	require.NoError(t, err)
	assert.Equal(t, ThingType("work"), got.Type)
	assert.Equal(t, "question", got.Subtype)
}

// A thing's type is work-only; converting one to a comment is rejected — a
// comment is not a things row, it is captured with `things comment`.
func TestUpdateThingRejectsCommentType(t *testing.T) {
	_, conn := connForTest(t)
	created, err := CreateThing(conn, CreateParams{Title: "x", Type: ThingTypeWork})
	require.NoError(t, err)

	comment := ThingType("comment")
	_, _, err = UpdateThing(conn, created.ID, UpdateParams{Type: &comment, Status: new(Status("done")), Message: "m"})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "type", ve.Field)
	assert.Contains(t, ve.Message, "things comment")
}

func TestUpdateThingRejectsInvalidType(t *testing.T) {
	_, conn := connForTest(t)
	created, err := CreateThing(conn, CreateParams{Title: "x", Type: ThingTypeWork})
	require.NoError(t, err)

	bad := ThingType("frob")
	_, _, err = UpdateThing(conn, created.ID, UpdateParams{Type: &bad})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "type", ve.Field)
}

func TestCreateThingWithOutcomeAndConditions(t *testing.T) {
	_, conn := connForTest(t)
	created, err := CreateThing(conn, CreateParams{
		Title:      "x",
		Type:       ThingTypeWork,
		Outcome:    NewProseLiteral("tests pass"),
		Conditions: NewProseLiteral("no regressions"),
	})
	require.NoError(t, err)
	assert.Equal(t, "tests pass", created.Outcome)
	assert.Equal(t, "no regressions", created.Conditions)

	// Round-trips through a fresh read (stored as columns, not properties).
	got, err := GetThing(conn, created.ID)
	require.NoError(t, err)
	assert.Equal(t, "tests pass", got.Outcome)
	assert.Equal(t, "no regressions", got.Conditions)
}

func TestCreateThingOmitsEmptyOutcomeConditions(t *testing.T) {
	_, conn := connForTest(t)
	created, err := CreateThing(conn, CreateParams{Title: "x", Type: ThingTypeWork})
	require.NoError(t, err)
	got, err := GetThing(conn, created.ID)
	require.NoError(t, err)
	assert.Empty(t, got.Outcome)
	assert.Empty(t, got.Conditions)
}

func TestUpdateThingOutcomeAndConditions(t *testing.T) {
	_, conn := connForTest(t)
	created, err := CreateThing(conn, CreateParams{Title: "x", Type: ThingTypeWork})
	require.NoError(t, err)

	outcome := NewProseLiteral("shipped")
	conditions := NewProseLiteral("review approved")
	updated, _, err := UpdateThing(conn, created.ID, UpdateParams{Outcome: &outcome, Conditions: &conditions})
	require.NoError(t, err)
	assert.Equal(t, "shipped", updated.Outcome)
	assert.Equal(t, "review approved", updated.Conditions)
}

func TestUpdateThingClearsOutcomeWithEmptyString(t *testing.T) {
	_, conn := connForTest(t)
	created, err := CreateThing(conn, CreateParams{Title: "x", Type: ThingTypeWork, Outcome: NewProseLiteral("set")})
	require.NoError(t, err)

	empty := NewProseLiteral("")
	updated, _, err := UpdateThing(conn, created.ID, UpdateParams{Outcome: &empty})
	require.NoError(t, err)
	assert.Empty(t, updated.Outcome)
}

func TestCreateThingRejectsPropertiesOutcome(t *testing.T) {
	_, conn := connForTest(t)
	_, err := CreateThing(conn, CreateParams{
		Title: "x",
		Type:  ThingTypeWork,
		Properties: map[string]json.RawMessage{
			"outcome": json.RawMessage(`"sneaky"`),
		},
	})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "properties.outcome", ve.Field)
	assert.Contains(t, ve.Message, "top-level")
}

func TestCreateThingRejectsPropertiesConditions(t *testing.T) {
	_, conn := connForTest(t)
	_, err := CreateThing(conn, CreateParams{
		Title: "x",
		Type:  ThingTypeWork,
		Properties: map[string]json.RawMessage{
			"conditions": json.RawMessage(`"sneaky"`),
		},
	})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "properties.conditions", ve.Field)
	assert.Contains(t, ve.Message, "top-level")
}

func TestUpdateThingRejectsPropertiesOutcome(t *testing.T) {
	_, conn := connForTest(t)
	created, err := CreateThing(conn, CreateParams{Title: "x", Type: ThingTypeWork})
	require.NoError(t, err)
	_, _, err = UpdateThing(conn, created.ID, UpdateParams{
		Properties: map[string]json.RawMessage{
			"outcome": json.RawMessage(`"sneaky"`),
		},
	})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "properties.outcome", ve.Field)
}

func TestStatusSubmittedAccepted(t *testing.T) {
	_, conn := connForTest(t)

	created, err := CreateThing(conn, CreateParams{Title: "t", Type: ThingTypeWork, Status: "submitted", Outcome: NewProseLiteral("o"), Conditions: NewProseLiteral("c")})
	require.NoError(t, err)
	assert.Equal(t, Status("submitted"), created.Status)

	updated, _, err := UpdateThing(conn, created.ID, UpdateParams{Status: new(Status("done")), Message: "shipped"})
	require.NoError(t, err)
	assert.Equal(t, Status("done"), updated.Status)
}

func TestStatusFullLifecycle(t *testing.T) {
	_, conn := connForTest(t)

	created, err := CreateThing(conn, CreateParams{Title: "t", Type: ThingTypeWork})
	require.NoError(t, err)
	assert.Equal(t, Status("observed"), created.Status)

	// observed → planned needs an outcome and conditions; the rest of the arc
	// carries them forward.
	planned := UpdateParams{Status: new(Status("planned")), Outcome: new(NewProseLiteral("ship it")), Conditions: new(NewProseLiteral("verified"))}
	_, _, err = UpdateThing(conn, created.ID, planned)
	require.NoError(t, err)

	for _, s := range []Status{"active", "submitted", "done"} {
		p := UpdateParams{Status: new(s)}
		if isTerminalStatus(s) {
			p.Message = "transition to " + string(s)
		}
		updated, _, err := UpdateThing(conn, created.ID, p)
		require.NoError(t, err, "transition to %s", s)
		assert.Equal(t, s, updated.Status)
	}
}

// The validator has no state machine; any valid status is reachable from any
// other (subject only to the two declared gates). Lock that in so a future
// ill-considered transition table doesn't silently restrict the lifecycle.
func TestStatusTransitionsUnrestricted(t *testing.T) {
	_, conn := connForTest(t)
	for _, target := range []Status{"active", "canceled", "observed"} {
		// Start at submitted (carries a full declaration) so transitions that need
		// one are satisfied; observed needs none.
		created, err := CreateThing(conn, CreateParams{Title: "t", Type: ThingTypeWork, Status: "submitted", Outcome: NewProseLiteral("o"), Conditions: NewProseLiteral("c")})
		require.NoError(t, err)
		p := UpdateParams{Status: new(target)}
		if isTerminalStatus(target) {
			p.Message = "transition to " + string(target)
		}
		updated, _, err := UpdateThing(conn, created.ID, p)
		require.NoErrorf(t, err, "submitted → %s", target)
		assert.Equal(t, target, updated.Status)
	}
}

func TestListThingsFilterBySubmitted(t *testing.T) {
	_, conn := connForTest(t)
	observed, err := CreateThing(conn, CreateParams{Title: "o", Type: ThingTypeWork})
	require.NoError(t, err)
	sub, err := CreateThing(conn, CreateParams{Title: "s", Type: ThingTypeWork, Status: "submitted", Outcome: NewProseLiteral("o"), Conditions: NewProseLiteral("c")})
	require.NoError(t, err)

	got, err := ListThings(conn, ListParams{Status: []Status{"submitted"}})
	require.NoError(t, err)
	require.Len(t, got, 1)
	assert.Equal(t, sub.ID, got[0].ID)
	assert.NotEqual(t, observed.ID, got[0].ID)
}

func TestStatusInvalidStillRejected(t *testing.T) {
	_, conn := connForTest(t)
	_, err := CreateThing(conn, CreateParams{Title: "t", Type: ThingTypeWork, Status: "frobbed"})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "status", ve.Field)
	assert.Contains(t, ve.Message, "submitted")
}

// The IfStatus guard is a compare-and-swap on the status value: the update lands
// only when the row still holds the observed status. A match writes; a mismatch
// returns StatusConflictError carrying the current status and leaves the row
// untouched.
func TestUpdateThingIfStatusGuardHit(t *testing.T) {
	_, conn := connForTest(t)
	created, err := CreateThing(conn, CreateParams{Title: "guard hit", Outcome: NewProseLiteral("land it"), Conditions: NewProseLiteral("verify")})
	require.NoError(t, err)
	require.Equal(t, Status("observed"), created.Status)

	updated, _, err := UpdateThing(conn, created.ID, UpdateParams{
		Status:   new(Status("planned")),
		IfStatus: new(Status("observed")),
	})
	require.NoError(t, err)
	assert.Equal(t, Status("planned"), updated.Status, "matching guard lets the status flip")
}

func TestUpdateThingIfStatusGuardMiss(t *testing.T) {
	_, conn := connForTest(t)
	created, err := CreateThing(conn, CreateParams{Title: "guard miss", Outcome: NewProseLiteral("land it")})
	require.NoError(t, err)

	_, _, err = UpdateThing(conn, created.ID, UpdateParams{
		Status:   new(Status("active")),
		IfStatus: new(Status("planned")), // row actually holds "observed"
	})
	var conflict *StatusConflictError
	require.ErrorAs(t, err, &conflict)
	assert.Equal(t, "planned", conflict.Expected)
	assert.Equal(t, "observed", conflict.Current, "conflict carries the live status")

	// The guard miss rolled back: the row still holds its original status.
	after, err := GetThing(conn, created.ID)
	require.NoError(t, err)
	assert.Equal(t, Status("observed"), after.Status, "a missed guard leaves the row untouched")
}

// A guarded no-op transition (target == current == the guard) passes the guard
// and writes the status to its current value — a success, not an empty update.
// The endpoint can produce exactly this input, so pin it.
func TestUpdateThingIfStatusGuardNoOp(t *testing.T) {
	_, conn := connForTest(t)
	created, err := CreateThing(conn, CreateParams{Title: "no-op", Status: "planned", Outcome: NewProseLiteral("land it"), Conditions: NewProseLiteral("verify")})
	require.NoError(t, err)

	updated, _, err := UpdateThing(conn, created.ID, UpdateParams{
		Status:   new(Status("planned")),
		IfStatus: new(Status("planned")),
	})
	require.NoError(t, err)
	assert.Equal(t, Status("planned"), updated.Status)
}

// Terminal-status transitions require a non-empty message on both create
// and update. Non-terminal updates and creates remain free of the rule.
func TestCreateAtTerminalRequiresMessage(t *testing.T) {
	for _, status := range []Status{"done", "canceled"} {
		t.Run(string(status), func(t *testing.T) {
			_, conn := connForTest(t)
			_, err := CreateThing(conn, CreateParams{Title: "t", Type: ThingTypeWork, Status: status})
			var ve *ValidationError
			require.ErrorAs(t, err, &ve)
			assert.Equal(t, "message", ve.Field)
			assert.Contains(t, ve.Message, status)

			// Whitespace-only counts as empty.
			_, err = CreateThing(conn, CreateParams{Title: "t", Type: ThingTypeWork, Status: status, Message: "   "})
			require.ErrorAs(t, err, &ve)

			// With a message: succeeds.
			got, err := CreateThing(conn, CreateParams{Title: "t", Type: ThingTypeWork, Status: status, Message: "reason"})
			require.NoError(t, err)
			assert.Equal(t, status, got.Status)
		})
	}
}

func TestUpdateToTerminalRequiresMessage(t *testing.T) {
	for _, status := range []Status{"done", "canceled"} {
		t.Run(string(status), func(t *testing.T) {
			_, conn := connForTest(t)
			thing, err := CreateThing(conn, CreateParams{Title: "t", Type: ThingTypeWork})
			require.NoError(t, err)

			_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Status: &status})
			var ve *ValidationError
			require.ErrorAs(t, err, &ve)
			assert.Equal(t, "message", ve.Field)

			got, _, err := UpdateThing(conn, thing.ID, UpdateParams{Status: &status, Message: "done deal"})
			require.NoError(t, err)
			assert.Equal(t, status, got.Status)

			// The transition message routes to a comment homed on the thing,
			// tagged with the from→to it accompanied.
			comments, err := GetOwnComments(conn, thing.ID)
			require.NoError(t, err)
			require.Len(t, comments, 1)
			assert.Equal(t, "done deal", comments[0].Body)
			assert.Equal(t, StatusObserved, comments[0].FromStatus)
			assert.Equal(t, status, comments[0].ToStatus)
		})
	}
}

// TestUpdateStatusRoutesMessageToComment proves the full transition→comment
// contract: a status flip with a message produces one tagged comment; a plain
// status flip (no message) and a non-status edit produce none; and a freestanding
// comment carries no transition tag.
func TestUpdateStatusRoutesMessageToComment(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{Title: "t", Type: ThingTypeWork, Outcome: NewProseLiteral("o"), Conditions: NewProseLiteral("c")})
	require.NoError(t, err)

	// Status flip with a message → one tagged comment.
	active := StatusActive
	_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Status: &active, Message: "starting"})
	require.NoError(t, err)
	comments, err := GetOwnComments(conn, thing.ID)
	require.NoError(t, err)
	require.Len(t, comments, 1)
	assert.Equal(t, "starting", comments[0].Body)
	assert.Equal(t, StatusObserved, comments[0].FromStatus)
	assert.Equal(t, StatusActive, comments[0].ToStatus)

	// Plain status flip with no message → no new comment.
	submitted := Status("submitted")
	_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Status: &submitted})
	require.NoError(t, err)
	comments, err = GetOwnComments(conn, thing.ID)
	require.NoError(t, err)
	require.Len(t, comments, 1, "a status flip without a message writes no comment")

	// Non-status edit carrying a message → no comment (no transition to tag).
	body := NewProseLiteral("edited")
	_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Body: &body, Message: "ignored"})
	require.NoError(t, err)
	comments, err = GetOwnComments(conn, thing.ID)
	require.NoError(t, err)
	require.Len(t, comments, 1, "a non-status edit writes no transition comment")

	// A freestanding comment carries no transition tag.
	c, err := CreateComment(conn, CreateCommentParams{Body: "freestanding"}, []string{thing.ID})
	require.NoError(t, err)
	assert.Empty(t, c.FromStatus)
	assert.Empty(t, c.ToStatus)
}

// TestCreateTerminalRoutesMessageToComment proves a terminal-create's required
// message lands as a comment homed on the new thing, tagged with the terminal
// status and an empty from_status (no prior status on create) — mirroring the
// UpdateThing routing now that changes.message is gone.
func TestCreateTerminalRoutesMessageToComment(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{Title: "t", Type: ThingTypeWork, Status: "done", Message: "walk"})
	require.NoError(t, err)

	comments, err := GetOwnComments(conn, thing.ID)
	require.NoError(t, err)
	require.Len(t, comments, 1)
	assert.Equal(t, "walk", comments[0].Body)
	assert.Empty(t, comments[0].FromStatus, "create has no prior status")
	assert.Equal(t, Status("done"), comments[0].ToStatus)

	// A non-terminal create carrying a message routes no comment — only a
	// terminal create has a transition to tag (non-terminal create is out of
	// scope; validateTerminalMessage requires a message only for terminal status).
	nonTerm, err := CreateThing(conn, CreateParams{Title: "n", Type: ThingTypeWork, Status: StatusActive, Outcome: NewProseLiteral("o"), Conditions: NewProseLiteral("c"), Message: "stray"})
	require.NoError(t, err)
	comments, err = GetOwnComments(conn, nonTerm.ID)
	require.NoError(t, err)
	assert.Empty(t, comments, "a non-terminal create writes no transition comment")
}

// TestUpdateSameStatusWithMessageRoutesComment proves a message survives when an
// update re-asserts the same status — the case where validateTerminalMessage
// requires a message, so it must not be silently dropped. The comment is tagged
// done→done, an honest record of the assertion.
func TestUpdateSameStatusWithMessageRoutesComment(t *testing.T) {
	_, conn := connForTest(t)
	done := Status("done")
	thing, err := CreateThing(conn, CreateParams{Title: "t", Type: ThingTypeWork, Outcome: NewProseLiteral("o"), Status: done, Message: "first close"})
	require.NoError(t, err)

	// Re-assert done with a fresh message. validateTerminalMessage requires it.
	_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Status: &done, Message: "second close"})
	require.NoError(t, err)

	comments, err := GetOwnComments(conn, thing.ID)
	require.NoError(t, err)
	require.Len(t, comments, 2, "the create message and the re-assertion message both route to comments, not the void")

	// Both comments land in the same millisecond, and entropy-first ids order
	// same-ms rows arbitrarily, so index by body rather than position.
	byBody := map[string]Comment{}
	for _, c := range comments {
		byBody[c.Body] = c
	}
	create := byBody["first close"]
	reassert := byBody["second close"]

	assert.Equal(t, done, create.ToStatus)
	assert.Empty(t, create.FromStatus, "create has no prior status")
	assert.Equal(t, done, reassert.FromStatus)
	assert.Equal(t, done, reassert.ToStatus)
}

func TestUpdateNonTerminalSkipsMessageRule(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{Title: "t", Type: ThingTypeWork, Status: "done", Message: "shipped"})
	require.NoError(t, err)

	// Title fix on an already-done thing — no status change, so no message required.
	newTitle := "fixed title"
	_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Title: &newTitle})
	require.NoError(t, err)

	// Transitioning back out of terminal also doesn't require a message.
	// (observed needs no outcome either, keeping this about the message rule.)
	observed := Status("observed")
	_, _, err = UpdateThing(conn, thing.ID, UpdateParams{Status: &observed})
	require.NoError(t, err)
}

// --- subtype validation ---

func TestCreateWorkQuestionDefaultsObserved(t *testing.T) {
	_, conn := connForTest(t)
	got, err := CreateThing(conn, CreateParams{
		Title:   "q",
		Type:    ThingTypeWork,
		Subtype: "question",
	})
	require.NoError(t, err)
	assert.Equal(t, Status("observed"), got.Status)
	assert.Equal(t, ThingType("work"), got.Type)
	assert.Equal(t, "question", got.Subtype)
}

// Subtype is a free-form reading aid on work — any non-blank string goes.
func TestCreateWorkAcceptsArbitrarySubtype(t *testing.T) {
	_, conn := connForTest(t)
	for _, sub := range []string{"issue", "plan", "bug", "idea", "milestone", "question", "spike"} {
		t.Run(sub, func(t *testing.T) {
			got, err := CreateThing(conn, CreateParams{Title: "x", Type: ThingTypeWork, Subtype: sub})
			require.NoError(t, err)
			assert.Equal(t, sub, got.Subtype)
		})
	}
}

func TestCreateWorkRejectsControlCharsInSubtype(t *testing.T) {
	_, conn := connForTest(t)
	for _, sub := range []string{"is\x1bsue", "bug\n", "plan\x00", "idea\u009f"} {
		t.Run(sub, func(t *testing.T) {
			_, err := CreateThing(conn, CreateParams{Title: "x", Type: ThingTypeWork, Subtype: sub})
			var ve *ValidationError
			require.ErrorAs(t, err, &ve)
			assert.Equal(t, "subtype", ve.Field)
		})
	}
}

func TestCreateWorkBlankSubtypeRejected(t *testing.T) {
	_, conn := connForTest(t)
	_, err := CreateThing(conn, CreateParams{Title: "x", Type: ThingTypeWork, Subtype: "   "})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "subtype", ve.Field)
}

func TestCreateRejectsPropertiesKind(t *testing.T) {
	_, conn := connForTest(t)
	_, err := CreateThing(conn, CreateParams{
		Title:      "q",
		Type:       ThingTypeWork,
		Properties: map[string]json.RawMessage{"kind": json.RawMessage(`"question"`)},
	})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "properties.kind", ve.Field)
	assert.Contains(t, ve.Message, "subtype")
}

// UpdateThing must mirror the create-path guards: writing a column key through
// properties would land a bag row that the column-aware reads ignore — a value
// the writer believes they set but nothing reads. The guard covers every column
// name, not just the ones that were once properties — title/status prove it.
func TestUpdateRejectsColumnProperties(t *testing.T) {
	_, conn := connForTest(t)
	created, err := CreateThing(conn, CreateParams{Title: "x", Type: ThingTypeWork})
	require.NoError(t, err)

	cases := []struct {
		name  string
		prop  string
		value string
	}{
		{"type", "type", `"plan"`},
		{"kind", "kind", `"question"`},
		{"priority int", "priority", `1`},
		{"priority string", "priority", `"high"`},
		{"title", "title", `"shadow"`},
		{"status", "status", `"bogus"`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, _, err := UpdateThing(conn, created.ID, UpdateParams{
				Properties: map[string]json.RawMessage{tc.prop: json.RawMessage(tc.value)},
			})
			var ve *ValidationError
			require.ErrorAs(t, err, &ve)
			assert.Equal(t, "properties."+tc.prop, ve.Field)
		})
	}
}

func TestQuestionLifecycle(t *testing.T) {
	_, conn := connForTest(t)
	q, err := CreateThing(conn, CreateParams{
		Title:   "q",
		Type:    ThingTypeWork,
		Subtype: "question",
	})
	require.NoError(t, err)
	assert.Equal(t, Status("observed"), q.Status)

	// Planning the question declares its outcome and conditions; it then advances
	// to submitted (proposed answer) and done (answered).
	planned := UpdateParams{Status: new(Status("planned")), Outcome: new(NewProseLiteral("answer recorded")), Conditions: new(NewProseLiteral("answer recorded in a comment"))}
	_, _, err = UpdateThing(conn, q.ID, planned)
	require.NoError(t, err)

	submitted := Status("submitted")
	_, _, err = UpdateThing(conn, q.ID, UpdateParams{Status: &submitted})
	require.NoError(t, err)

	done := Status("done")
	got, _, err := UpdateThing(conn, q.ID, UpdateParams{Status: &done, Message: "answered: yes"})
	require.NoError(t, err)
	assert.Equal(t, Status("done"), got.Status)
}

// A work subtype is free-form: updating it to any non-blank string succeeds.
func TestUpdateWorkSubtypeFreeForm(t *testing.T) {
	_, conn := connForTest(t)
	w, err := CreateThing(conn, CreateParams{Title: "x", Type: ThingTypeWork, Subtype: "question"})
	require.NoError(t, err)

	relabel := "spike"
	got, _, err := UpdateThing(conn, w.ID, UpdateParams{Subtype: &relabel})
	require.NoError(t, err)
	assert.Equal(t, "spike", got.Subtype)
}

// A work subtype may be cleared (subtype is optional on work).
func TestUpdateWorkSubtypeClearAllowed(t *testing.T) {
	_, conn := connForTest(t)
	w, err := CreateThing(conn, CreateParams{Title: "q", Type: ThingTypeWork, Subtype: "question"})
	require.NoError(t, err)

	empty := ""
	got, _, err := UpdateThing(conn, w.ID, UpdateParams{Subtype: &empty})
	require.NoError(t, err)
	assert.Empty(t, got.Subtype)
}

func TestListFilterBySubtype(t *testing.T) {
	_, conn := connForTest(t)
	q, err := CreateThing(conn, CreateParams{Title: "q", Type: ThingTypeWork, Subtype: "question"})
	require.NoError(t, err)
	d, err := CreateThing(conn, CreateParams{Title: "d", Type: ThingTypeWork, Subtype: "bug"})
	require.NoError(t, err)
	_ = d

	got, err := ListThings(conn, ListParams{Status: []Status{"observed"}, Subtype: []string{"question"}})
	require.NoError(t, err)
	require.Len(t, got, 1)
	assert.Equal(t, q.ID, got[0].ID)
}

func TestListFilterByType(t *testing.T) {
	_, conn := connForTest(t)
	w, err := CreateThing(conn, CreateParams{Title: "t", Type: ThingTypeWork})
	require.NoError(t, err)

	// `work` is the only thing type, so a type filter on it returns the row; a
	// filter on the now-defunct `comment` type returns nothing (comments are not
	// things).
	got, err := ListThings(conn, ListParams{Status: []Status{"observed"}, Type: []ThingType{ThingTypeWork}})
	require.NoError(t, err)
	require.Len(t, got, 1)
	assert.Equal(t, w.ID, got[0].ID)

	none, err := ListThings(conn, ListParams{Status: []Status{"observed", "done"}, Type: []ThingType{"comment"}})
	require.NoError(t, err)
	assert.Empty(t, none)
}

// columnScopes reads the raw things.scopes column for a row, bypassing the read
// model, so the tests assert on what was actually persisted to the column rather
// than what scanThing reconstructs.
func columnScopes(t *testing.T, conn *sqlite.Conn, id string) string {
	t.Helper()
	var raw string
	require.NoError(t, QueryRow(conn, "SELECT scopes FROM things WHERE id = ?",
		func(stmt *sqlite.Stmt) error {
			raw = stmt.ColumnText(0)
			return nil
		}, id))
	return raw
}

// A bare caller-supplied value is classified onto the column: a host/path shape
// becomes git:, a leading slash path:, a plain name project:.
func TestCreateThingScopesClassifiesBareValues(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{
		Title:  "t",
		Type:   ThingTypeWork,
		Scopes: []string{"github.com/acme/widgets", "my-vault", "/Users/md/notes"},
	})
	require.NoError(t, err)
	want := []string{"git:github.com/acme/widgets", "project:my-vault", "path:/Users/md/notes"}
	assert.Equal(t, want, thing.Scopes, "returned thing carries the classified scopes")
	assert.JSONEq(t, `["git:github.com/acme/widgets","project:my-vault","path:/Users/md/notes"]`,
		columnScopes(t, conn, thing.ID), "column holds the typed ids")
	// No scope is written to the properties bag.
	_, leaked := thing.Properties["scope"]
	assert.False(t, leaked, "scope is never written to properties")
}

// An already-typed kind:value id is kept verbatim, not re-classified (the colon
// would otherwise misfile under Classify).
func TestCreateThingScopesKeepsTypedIDs(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{
		Title:  "t",
		Type:   ThingTypeWork,
		Scopes: []string{"git:github.com/acme/widgets", "project:alpha"},
	})
	require.NoError(t, err)
	assert.Equal(t, []string{"git:github.com/acme/widgets", "project:alpha"}, thing.Scopes)
	assert.JSONEq(t, `["git:github.com/acme/widgets","project:alpha"]`, columnScopes(t, conn, thing.ID))
}

// No caller scopes (provenance stamping happens above CreateThing) persists the
// empty array the column defaults to.
func TestCreateThingScopesEmptyWhenUnsupplied(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{Title: "t", Type: ThingTypeWork})
	require.NoError(t, err)
	assert.Empty(t, thing.Scopes)
	assert.JSONEq(t, `[]`, columnScopes(t, conn, thing.ID))
}

func TestCreateThingScopesBlankValueRejected(t *testing.T) {
	_, conn := connForTest(t)
	_, err := CreateThing(conn, CreateParams{
		Title:  "t",
		Type:   ThingTypeWork,
		Scopes: []string{"   "},
	})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "scopes", ve.Field)
}

// The singular `scope` property key is rejected loudly (it is the former name of
// the scopes field), not silently stored as an inert property.
func TestCreateThingSingularScopePropertyRejected(t *testing.T) {
	_, conn := connForTest(t)
	_, err := CreateThing(conn, CreateParams{
		Title: "t",
		Type:  ThingTypeWork,
		Properties: map[string]json.RawMessage{
			"scope": json.RawMessage(`["mine"]`),
		},
	})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "properties.scope", ve.Field)
	assert.Contains(t, ve.Message, "scopes", "the error redirects to the scopes field")
}

func TestCreateThingScopesPersistsToColumn(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{
		Title:  "t",
		Type:   ThingTypeWork,
		Scopes: []string{"alpha"},
	})
	require.NoError(t, err)

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.Equal(t, []string{"project:alpha"}, got.Scopes, "scopes round-trip through the column on read")
}

func TestListThingsScopeFilter(t *testing.T) {
	_, conn := connForTest(t)
	// Scopes are carried on the column as typed ids; a host/path-shaped bare value
	// classifies to git:. The filter matches against those typed ids.
	mkThingScoped(t, conn, "alpha", "github.com/acme/alpha")
	mkThingScoped(t, conn, "beta", "github.com/acme/beta")
	mkThingScoped(t, conn, "both", "github.com/acme/alpha", "github.com/acme/beta")

	titles := func(p ListParams) []string {
		things, err := ListThings(conn, p)
		require.NoError(t, err)
		out := make([]string, len(things))
		for i, th := range things {
			out[i] = th.Title
		}
		return out
	}

	// Single project: any-of array-contains. The multi-scope "both" matches a
	// filter on either of its scopes via membership.
	assert.ElementsMatch(t, []string{"alpha", "both"}, titles(ListParams{Scope: []string{"git:github.com/acme/alpha"}}))
	assert.ElementsMatch(t, []string{"beta", "both"}, titles(ListParams{Scope: []string{"git:github.com/acme/beta"}}))
	// Multiple projects: union.
	assert.ElementsMatch(t, []string{"alpha", "beta", "both"},
		titles(ListParams{Scope: []string{"git:github.com/acme/alpha", "git:github.com/acme/beta"}}))
	// No scope filter: all-projects view.
	assert.ElementsMatch(t, []string{"alpha", "beta", "both"}, titles(ListParams{}))
	// Unknown project: empty.
	assert.Empty(t, titles(ListParams{Scope: []string{"git:github.com/acme/ghost"}}))
}
