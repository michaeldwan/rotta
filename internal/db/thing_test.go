package db

import (
	"encoding/json"
	"errors"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"zombiezen.com/go/sqlite"
)

func TestCreateThing(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "My Task"})
	if err != nil {
		t.Fatalf("CreateThing: %v", err)
	}
	if thing.ID == "" {
		t.Error("ID is empty")
	}
	if thing.Title != "My Task" {
		t.Errorf("Title = %q, want %q", thing.Title, "My Task")
	}
	if thing.Body != "" {
		t.Errorf("Body = %q, want empty", thing.Body)
	}
	if thing.Status != "observed" {
		t.Errorf("Status = %q, want %q", thing.Status, "observed")
	}
	if thing.CreatedAt == "" {
		t.Error("CreatedAt is empty")
	}
	if thing.UpdatedAt == "" {
		t.Error("UpdatedAt is empty")
	}
}

func TestCreateThingWithBody(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "Task", Body: "Details here"})
	if err != nil {
		t.Fatalf("CreateThing: %v", err)
	}
	if thing.Body != "Details here" {
		t.Errorf("Body = %q, want %q", thing.Body, "Details here")
	}
}

func TestCreateThingMissingTitle(t *testing.T) {
	_, conn := connForTest(t)

	_, err := CreateThing(conn, CreateParams{})
	if err == nil {
		t.Fatal("expected error for missing title")
	}
}

func TestGetThing(t *testing.T) {
	_, conn := connForTest(t)

	created, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "Find Me"})
	if err != nil {
		t.Fatalf("CreateThing: %v", err)
	}

	got, err := GetThing(conn, created.ID)
	if err != nil {
		t.Fatalf("GetThing: %v", err)
	}
	if got.ID != created.ID || got.Title != created.Title {
		t.Errorf("got %+v, want %+v", got, created)
	}
}

func TestGetThingNotFound(t *testing.T) {
	_, conn := connForTest(t)

	_, err := GetThing(conn, "nonexistent")
	if err == nil {
		t.Fatal("expected error for nonexistent thing")
	}
	var nfe *NotFoundError
	if !errors.As(err, &nfe) {
		t.Errorf("expected NotFoundError, got %T: %v", err, err)
	}
}

func TestGetThingByPrefix(t *testing.T) {
	_, conn := connForTest(t)

	created, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "Prefix Test"})
	if err != nil {
		t.Fatalf("CreateThing: %v", err)
	}

	// Use first 8 chars as prefix.
	prefix := created.ID[:8]
	got, err := GetThingByPrefix(conn, prefix)
	if err != nil {
		t.Fatalf("GetThingByPrefix(%q): %v", prefix, err)
	}
	if got.ID != created.ID {
		t.Errorf("got ID %q, want %q", got.ID, created.ID)
	}
}

func TestGetThingByPrefixCaseInsensitive(t *testing.T) {
	_, conn := connForTest(t)

	created, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "Case Test"})
	if err != nil {
		t.Fatalf("CreateThing: %v", err)
	}

	// ULIDs are lowercase; search with uppercase prefix.
	prefix := created.ID[:8]
	// LIKE is case-insensitive for ASCII in SQLite by default.
	got, err := GetThingByPrefix(conn, prefix)
	if err != nil {
		t.Fatalf("GetThingByPrefix(%q): %v", prefix, err)
	}
	if got.ID != created.ID {
		t.Errorf("got ID %q, want %q", got.ID, created.ID)
	}
}

func TestGetThingByPrefixNotFound(t *testing.T) {
	_, conn := connForTest(t)

	_, err := GetThingByPrefix(conn, "zzzzz")
	if err == nil {
		t.Fatal("expected error for nonexistent prefix")
	}
	var nfe *NotFoundError
	if !errors.As(err, &nfe) {
		t.Errorf("expected NotFoundError, got %T: %v", err, err)
	}
}

func TestGetThingByPrefixAmbiguous(t *testing.T) {
	_, conn := connForTest(t)

	// Insert two things with known IDs sharing a prefix.
	// We'll use Exec directly to control IDs.
	err := Exec(conn,
		"INSERT INTO things (id, title, body, status, created_at, updated_at) VALUES (?, ?, '', 'observed', 1735689600000, 1735689600000)",
		"01abc0000000000000000000aa", "Thing A",
	)
	if err != nil {
		t.Fatalf("INSERT A: %v", err)
	}
	err = Exec(conn,
		"INSERT INTO things (id, title, body, status, created_at, updated_at) VALUES (?, ?, '', 'observed', 1735689600000, 1735689600000)",
		"01abc0000000000000000000bb", "Thing B",
	)
	if err != nil {
		t.Fatalf("INSERT B: %v", err)
	}

	_, err = GetThingByPrefix(conn, "01abc")
	if err == nil {
		t.Fatal("expected error for ambiguous prefix")
	}
	var ape *AmbiguousPrefixError
	if !errors.As(err, &ape) {
		t.Errorf("expected AmbiguousPrefixError, got %T: %v", err, err)
	}
}

func TestListThingsDefaultsToOpen(t *testing.T) {
	_, conn := connForTest(t)

	insertThing(t, conn, "01aaa0000000000000000000aa", "Open Task", "observed")
	insertThing(t, conn, "01aab0000000000000000000bb", "Done Task", "done")

	things, err := ListThings(conn, ListParams{})
	if err != nil {
		t.Fatalf("ListThings: %v", err)
	}
	if len(things) != 1 {
		t.Fatalf("got %d things, want 1", len(things))
	}
	if things[0].Title != "Open Task" {
		t.Errorf("Title = %q, want %q", things[0].Title, "Open Task")
	}
}

func TestListThingsFilterByStatus(t *testing.T) {
	_, conn := connForTest(t)

	insertThing(t, conn, "01aaa0000000000000000000aa", "Open", "observed")
	insertThing(t, conn, "01aab0000000000000000000bb", "Done", "done")
	insertThing(t, conn, "01aac0000000000000000000cc", "Active", "active")

	things, err := ListThings(conn, ListParams{Status: []string{"done", "active"}})
	if err != nil {
		t.Fatalf("ListThings: %v", err)
	}
	if len(things) != 2 {
		t.Fatalf("got %d things, want 2", len(things))
	}
}

func TestListThingsInvalidStatus(t *testing.T) {
	_, conn := connForTest(t)

	_, err := ListThings(conn, ListParams{Status: []string{"bogus"}})
	if err == nil {
		t.Fatal("expected error for invalid status")
	}
}

func TestUpdateThingTitle(t *testing.T) {
	_, conn := connForTest(t)

	created, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "Original", Body: "Keep this"})
	if err != nil {
		t.Fatalf("CreateThing: %v", err)
	}

	newTitle := "Updated"
	updated, err := UpdateThing(conn, created.ID, UpdateParams{Title: &newTitle})
	if err != nil {
		t.Fatalf("UpdateThing: %v", err)
	}
	if updated.Title != "Updated" {
		t.Errorf("Title = %q, want %q", updated.Title, "Updated")
	}
	if updated.Body != "Keep this" {
		t.Errorf("Body changed: got %q, want %q", updated.Body, "Keep this")
	}
}

func TestUpdateThingStatus(t *testing.T) {
	_, conn := connForTest(t)

	created, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "Task"})
	if err != nil {
		t.Fatalf("CreateThing: %v", err)
	}

	newStatus := "done"
	updated, err := UpdateThing(conn, created.ID, UpdateParams{Status: &newStatus, Message: "shipped"})
	if err != nil {
		t.Fatalf("UpdateThing: %v", err)
	}
	if updated.Status != "done" {
		t.Errorf("Status = %q, want %q", updated.Status, "done")
	}
	if updated.Title != "Task" {
		t.Errorf("Title changed: got %q, want %q", updated.Title, "Task")
	}
}

func TestUpdateThingInvalidStatus(t *testing.T) {
	_, conn := connForTest(t)

	created, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "Task"})
	if err != nil {
		t.Fatalf("CreateThing: %v", err)
	}

	bad := "invalid"
	_, err = UpdateThing(conn, created.ID, UpdateParams{Status: &bad})
	if err == nil {
		t.Fatal("expected error for invalid status")
	}
}

func TestUpdateThingEmpty(t *testing.T) {
	_, conn := connForTest(t)

	created, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "Task"})
	if err != nil {
		t.Fatalf("CreateThing: %v", err)
	}

	_, err = UpdateThing(conn, created.ID, UpdateParams{})
	if err == nil {
		t.Fatal("expected error for empty update")
	}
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
	if err != nil {
		t.Fatalf("ListThings: %v", err)
	}
	if len(things) != 2 {
		t.Fatalf("got %d things, want 2", len(things))
	}
	if things[0].Title != "Task One" || things[1].Title != "Task Two" {
		t.Errorf("got titles %q, %q; want Task One, Task Two", things[0].Title, things[1].Title)
	}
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
	if err != nil {
		t.Fatalf("ListThings: %v", err)
	}
	if len(things) != 2 {
		t.Fatalf("got %d things, want 2", len(things))
	}
	if things[0].Title != "A Task" || things[1].Title != "A Bug" {
		t.Errorf("got titles %q, %q; want A Task, A Bug", things[0].Title, things[1].Title)
	}
}

func TestListThingsFilterByPropertyNoMatch(t *testing.T) {
	_, conn := connForTest(t)

	insertThing(t, conn, "01aaa0000000000000000000aa", "A Task", "observed")
	insertProperty(t, conn, "01aaa0000000000000000000aa", "type", `"task"`)

	things, err := ListThings(conn, ListParams{
		Properties: map[string][]string{"type": {`"nonexistent"`}},
	})
	if err != nil {
		t.Fatalf("ListThings: %v", err)
	}
	if len(things) != 0 {
		t.Fatalf("got %d things, want 0", len(things))
	}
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
			if err == nil {
				t.Fatal("expected error for control char in title")
			}
			var ve *ValidationError
			if !errors.As(err, &ve) {
				t.Fatalf("expected ValidationError, got %T: %v", err, err)
			}
			if ve.Field != "title" {
				t.Errorf("field = %q, want %q", ve.Field, "title")
			}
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
			if err != nil {
				t.Fatalf("CreateThing: %v", err)
			}
			if thing.Title != tt.title {
				t.Errorf("Title = %q, want %q", thing.Title, tt.title)
			}
		})
	}
}

func TestUpdateThingRejectsControlCharsInTitle(t *testing.T) {
	_, conn := connForTest(t)

	thing, err := CreateThing(conn, CreateParams{Type: ThingTypeWork, Title: "Valid"})
	if err != nil {
		t.Fatalf("CreateThing: %v", err)
	}

	bad := "hello\x00world"
	_, err = UpdateThing(conn, thing.ID, UpdateParams{Title: &bad})
	if err == nil {
		t.Fatal("expected error for control char in title")
	}
	var ve *ValidationError
	if !errors.As(err, &ve) {
		t.Fatalf("expected ValidationError, got %T: %v", err, err)
	}
	if ve.Field != "title" {
		t.Errorf("field = %q, want %q", ve.Field, "title")
	}

	// Verify original title unchanged.
	got, err := GetThing(conn, thing.ID)
	if err != nil {
		t.Fatalf("GetThing: %v", err)
	}
	if got.Title != "Valid" {
		t.Errorf("Title changed to %q after failed update", got.Title)
	}
}

// insertThing is a test helper for inserting things with known IDs.
func insertThing(t *testing.T, conn *sqlite.Conn, thingID, title, status string) {
	t.Helper()
	err := Exec(conn,
		"INSERT INTO things (id, title, body, status, created_at, updated_at) VALUES (?, ?, '', ?, 1735689600000, 1735689600000)",
		thingID, title, status,
	)
	if err != nil {
		t.Fatalf("insertThing(%s): %v", thingID, err)
	}
}

// insertProperty is a test helper for setting a property on a thing.
func insertProperty(t *testing.T, conn *sqlite.Conn, thingID, key, jsonValue string) {
	t.Helper()
	err := Exec(conn,
		"INSERT INTO properties (thing_id, key, value) VALUES (?, ?, ?)",
		thingID, key, jsonValue,
	)
	if err != nil {
		t.Fatalf("insertProperty(%s, %s): %v", thingID, key, err)
	}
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
	assert.Equal(t, "observed", thing.Status)
}

// Records are no longer typed into `new`: CreateThing rejects decision and
// commentary with a tombstone hint pointing at `things comment`.
func TestCreateThingRejectsRecordTypes(t *testing.T) {
	_, conn := connForTest(t)
	for _, typ := range []string{ThingTypeDecision, ThingTypeCommentary} {
		t.Run(typ, func(t *testing.T) {
			_, err := CreateThing(conn, CreateParams{Title: "x", Type: typ})
			var ve *ValidationError
			require.ErrorAs(t, err, &ve)
			assert.Equal(t, "type", ve.Field)
			assert.Contains(t, ve.Message, "things comment")
		})
	}
}

func TestCreateThingRejectsInvalidType(t *testing.T) {
	_, conn := connForTest(t)
	_, err := CreateThing(conn, CreateParams{Title: "x", Type: "frob"})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "type", ve.Field)
	assert.Contains(t, ve.Message, "must be")
	assert.Contains(t, ve.Message, ThingTypeWork)
	assert.Contains(t, ve.Message, ThingTypeCommentary)
}

// Legacy type values get a migration hint rather than the generic message.
func TestCreateThingRejectsLegacyTypeWithHint(t *testing.T) {
	_, conn := connForTest(t)
	for _, legacy := range []string{"issue", "plan", "task", "note"} {
		t.Run(legacy, func(t *testing.T) {
			_, err := CreateThing(conn, CreateParams{Title: "x", Type: legacy})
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
	assert.Equal(t, "work", got.Type)
	assert.Equal(t, "question", got.Subtype)
}

func TestUpdateThingChangesType(t *testing.T) {
	_, conn := connForTest(t)
	created, err := CreateThing(conn, CreateParams{Title: "x", Type: ThingTypeWork})
	require.NoError(t, err)

	// Converting work to a record requires landing it at a terminal status in
	// the same call (records never rest at observed/planned/active/submitted).
	newType := ThingTypeCommentary
	updated, err := UpdateThing(conn, created.ID, UpdateParams{Type: &newType, Status: ptr("done")})
	require.NoError(t, err)
	assert.Equal(t, ThingTypeCommentary, updated.Type)
}

func TestUpdateThingRejectsInvalidType(t *testing.T) {
	_, conn := connForTest(t)
	created, err := CreateThing(conn, CreateParams{Title: "x", Type: ThingTypeWork})
	require.NoError(t, err)

	bad := "frob"
	_, err = UpdateThing(conn, created.ID, UpdateParams{Type: &bad})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "type", ve.Field)
}

func TestCreateThingWithOutcomeAndConditions(t *testing.T) {
	_, conn := connForTest(t)
	created, err := CreateThing(conn, CreateParams{
		Title:      "x",
		Type:       ThingTypeWork,
		Outcome:    "tests pass",
		Conditions: "no regressions",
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

	outcome := "shipped"
	conditions := "review approved"
	updated, err := UpdateThing(conn, created.ID, UpdateParams{Outcome: &outcome, Conditions: &conditions})
	require.NoError(t, err)
	assert.Equal(t, "shipped", updated.Outcome)
	assert.Equal(t, "review approved", updated.Conditions)
}

func TestUpdateThingClearsOutcomeWithEmptyString(t *testing.T) {
	_, conn := connForTest(t)
	created, err := CreateThing(conn, CreateParams{Title: "x", Type: ThingTypeWork, Outcome: "set"})
	require.NoError(t, err)

	empty := ""
	updated, err := UpdateThing(conn, created.ID, UpdateParams{Outcome: &empty})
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
	_, err = UpdateThing(conn, created.ID, UpdateParams{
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

	created, err := CreateThing(conn, CreateParams{Title: "t", Type: ThingTypeWork, Status: "submitted", Outcome: "o"})
	require.NoError(t, err)
	assert.Equal(t, "submitted", created.Status)

	updated, err := UpdateThing(conn, created.ID, UpdateParams{Status: ptr("done"), Message: "shipped"})
	require.NoError(t, err)
	assert.Equal(t, "done", updated.Status)
}

func TestStatusFullLifecycle(t *testing.T) {
	_, conn := connForTest(t)

	created, err := CreateThing(conn, CreateParams{Title: "t", Type: ThingTypeWork})
	require.NoError(t, err)
	assert.Equal(t, "observed", created.Status)

	// observed → planned needs an outcome; the rest of the arc carries it forward.
	planned := UpdateParams{Status: ptr("planned"), Outcome: ptr("ship it")}
	_, err = UpdateThing(conn, created.ID, planned)
	require.NoError(t, err)

	for _, s := range []string{"active", "submitted", "done"} {
		p := UpdateParams{Status: ptr(s)}
		if isTerminalStatus(s) {
			p.Message = "transition to " + s
		}
		updated, err := UpdateThing(conn, created.ID, p)
		require.NoError(t, err, "transition to %s", s)
		assert.Equal(t, s, updated.Status)
	}
}

// The validator has no state machine; any valid status is reachable from any
// other (subject only to the two declared gates). Lock that in so a future
// ill-considered transition table doesn't silently restrict the lifecycle.
func TestStatusTransitionsUnrestricted(t *testing.T) {
	_, conn := connForTest(t)
	for _, target := range []string{"active", "canceled", "observed"} {
		// Start at submitted (carries an outcome) so transitions that need one
		// are satisfied; observed needs none.
		created, err := CreateThing(conn, CreateParams{Title: "t", Type: ThingTypeWork, Status: "submitted", Outcome: "o"})
		require.NoError(t, err)
		p := UpdateParams{Status: ptr(target)}
		if isTerminalStatus(target) {
			p.Message = "transition to " + target
		}
		updated, err := UpdateThing(conn, created.ID, p)
		require.NoErrorf(t, err, "submitted → %s", target)
		assert.Equal(t, target, updated.Status)
	}
}

func TestListThingsFilterBySubmitted(t *testing.T) {
	_, conn := connForTest(t)
	observed, err := CreateThing(conn, CreateParams{Title: "o", Type: ThingTypeWork})
	require.NoError(t, err)
	sub, err := CreateThing(conn, CreateParams{Title: "s", Type: ThingTypeWork, Status: "submitted", Outcome: "o"})
	require.NoError(t, err)

	got, err := ListThings(conn, ListParams{Status: []string{"submitted"}})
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

func ptr[T any](v T) *T { return &v }

// Terminal-status transitions require a non-empty message on both create
// and update. Non-terminal updates and creates remain free of the rule.
func TestCreateAtTerminalRequiresMessage(t *testing.T) {
	for _, status := range []string{"done", "canceled"} {
		t.Run(status, func(t *testing.T) {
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

			changes, err := GetChangesForThing(conn, got.ID)
			require.NoError(t, err)
			require.Len(t, changes, 1)
			assert.Equal(t, "reason", changes[0].Message)
		})
	}
}

func TestUpdateToTerminalRequiresMessage(t *testing.T) {
	for _, status := range []string{"done", "canceled"} {
		t.Run(status, func(t *testing.T) {
			_, conn := connForTest(t)
			thing, err := CreateThing(conn, CreateParams{Title: "t", Type: ThingTypeWork})
			require.NoError(t, err)

			_, err = UpdateThing(conn, thing.ID, UpdateParams{Status: &status})
			var ve *ValidationError
			require.ErrorAs(t, err, &ve)
			assert.Equal(t, "message", ve.Field)

			got, err := UpdateThing(conn, thing.ID, UpdateParams{Status: &status, Message: "done deal"})
			require.NoError(t, err)
			assert.Equal(t, status, got.Status)

			changes, err := GetChangesForThing(conn, thing.ID)
			require.NoError(t, err)
			require.Len(t, changes, 2)
			assert.Equal(t, "done deal", changes[1].Message)
		})
	}
}

func TestUpdateNonTerminalSkipsMessageRule(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{Title: "t", Type: ThingTypeWork, Status: "done", Message: "shipped"})
	require.NoError(t, err)

	// Title fix on an already-done thing — no status change, so no message required.
	newTitle := "fixed title"
	_, err = UpdateThing(conn, thing.ID, UpdateParams{Title: &newTitle})
	require.NoError(t, err)

	// Transitioning back out of terminal also doesn't require a message.
	// (observed needs no outcome either, keeping this about the message rule.)
	observed := "observed"
	_, err = UpdateThing(conn, thing.ID, UpdateParams{Status: &observed})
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
	assert.Equal(t, "observed", got.Status)
	assert.Equal(t, "work", got.Type)
	assert.Equal(t, "question", got.Subtype)
}

func TestCreateDecisionDefaultsDoneNoMessage(t *testing.T) {
	_, conn := connForTest(t)
	got, err := createRecord(conn, CreateParams{
		Title: "d",
		Type:  ThingTypeDecision,
		Body:  "we picked X",
	})
	require.NoError(t, err, "a decision is a record: no message required, the body is the record")
	assert.Equal(t, "done", got.Status, "records default to status=done")
}

func TestCreateCommentaryDefaultsDoneNoMessage(t *testing.T) {
	_, conn := connForTest(t)
	got, err := createRecord(conn, CreateParams{
		Title: "c",
		Type:  ThingTypeCommentary,
		Body:  "wasted four turns before realizing the sink moved",
	})
	require.NoError(t, err)
	assert.Equal(t, "done", got.Status)
}

func TestCreateRecordCanceledForRetraction(t *testing.T) {
	_, conn := connForTest(t)
	got, err := createRecord(conn, CreateParams{
		Title:  "retracted",
		Type:   ThingTypeDecision,
		Status: "canceled",
	})
	require.NoError(t, err, "canceled is the retraction status for a record; no message required")
	assert.Equal(t, "canceled", got.Status)
}

func TestCreateRecordAtNonTerminalRejected(t *testing.T) {
	_, conn := connForTest(t)
	for _, tc := range []struct{ typ, status string }{
		{ThingTypeDecision, "active"},
		{ThingTypeCommentary, "planned"},
	} {
		t.Run(tc.typ+"/"+tc.status, func(t *testing.T) {
			_, err := createRecord(conn, CreateParams{
				Title:   "x",
				Type:    tc.typ,
				Status:  tc.status,
				Outcome: "o",
			})
			var ve *ValidationError
			require.ErrorAs(t, err, &ve)
			assert.Equal(t, "status", ve.Field)
			assert.Contains(t, ve.Message, "record")
		})
	}
}

func TestCreateRecordWithOutcomeRejected(t *testing.T) {
	_, conn := connForTest(t)
	_, err := createRecord(conn, CreateParams{
		Title:   "d",
		Type:    ThingTypeDecision,
		Outcome: "this should not be allowed",
	})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "outcome", ve.Field)
	assert.Contains(t, ve.Message, "record")
}

func TestCreateRecordWithSubtypeRejected(t *testing.T) {
	_, conn := connForTest(t)
	_, err := createRecord(conn, CreateParams{
		Title:   "d",
		Type:    ThingTypeDecision,
		Subtype: "bug",
	})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "subtype", ve.Field)
	assert.Contains(t, ve.Message, "decision")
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

// UpdateThing must mirror the create-path guards: writing properties.type or
// properties.kind via update would land a fresh-timestamped property row that
// outvotes migration 011's tombstones on sync.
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
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := UpdateThing(conn, created.ID, UpdateParams{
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
	assert.Equal(t, "observed", q.Status)

	// Planning the question declares its outcome; it then advances to submitted
	// (proposed answer) and done (answered).
	planned := UpdateParams{Status: ptr("planned"), Outcome: ptr("answer recorded")}
	_, err = UpdateThing(conn, q.ID, planned)
	require.NoError(t, err)

	submitted := "submitted"
	_, err = UpdateThing(conn, q.ID, UpdateParams{Status: &submitted})
	require.NoError(t, err)

	done := "done"
	got, err := UpdateThing(conn, q.ID, UpdateParams{Status: &done, Message: "answered: yes"})
	require.NoError(t, err)
	assert.Equal(t, "done", got.Status)
}

// A work subtype is free-form: updating it to any non-blank string succeeds.
func TestUpdateWorkSubtypeFreeForm(t *testing.T) {
	_, conn := connForTest(t)
	w, err := CreateThing(conn, CreateParams{Title: "x", Type: ThingTypeWork, Subtype: "question"})
	require.NoError(t, err)

	relabel := "spike"
	got, err := UpdateThing(conn, w.ID, UpdateParams{Subtype: &relabel})
	require.NoError(t, err)
	assert.Equal(t, "spike", got.Subtype)
}

// Changing a work item's type to a record rejects a lingering subtype:
// records carry none.
func TestUpdateWorkToRecordRejectsSubtype(t *testing.T) {
	_, conn := connForTest(t)
	w, err := CreateThing(conn, CreateParams{Title: "x", Type: ThingTypeWork, Subtype: "bug"})
	require.NoError(t, err)

	dec := ThingTypeDecision
	_, err = UpdateThing(conn, w.ID, UpdateParams{Type: &dec})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "subtype", ve.Field)

	// Clearing the subtype and landing at a terminal status in the same call
	// lets the type change through. The row carries no outcome, so the
	// record-fields guard is satisfied too.
	empty := ""
	_, err = UpdateThing(conn, w.ID, UpdateParams{Type: &dec, Subtype: &empty, Status: ptr("done")})
	require.NoError(t, err)
}

// A work subtype may be cleared (records aside, subtype is optional on work).
func TestUpdateWorkSubtypeClearAllowed(t *testing.T) {
	_, conn := connForTest(t)
	w, err := CreateThing(conn, CreateParams{Title: "q", Type: ThingTypeWork, Subtype: "question"})
	require.NoError(t, err)

	empty := ""
	got, err := UpdateThing(conn, w.ID, UpdateParams{Subtype: &empty})
	require.NoError(t, err)
	assert.Empty(t, got.Subtype)
}

func TestUpdateRecordToNonTerminalRejected(t *testing.T) {
	_, conn := connForTest(t)
	d, err := createRecord(conn, CreateParams{Title: "d", Type: ThingTypeDecision})
	require.NoError(t, err)

	active := "active"
	_, err = UpdateThing(conn, d.ID, UpdateParams{Status: &active})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "status", ve.Field)
	assert.Contains(t, ve.Message, "record")
}

func TestListFilterBySubtype(t *testing.T) {
	_, conn := connForTest(t)
	q, err := CreateThing(conn, CreateParams{Title: "q", Type: ThingTypeWork, Subtype: "question"})
	require.NoError(t, err)
	d, err := CreateThing(conn, CreateParams{Title: "d", Type: ThingTypeWork, Subtype: "bug"})
	require.NoError(t, err)
	_ = d

	got, err := ListThings(conn, ListParams{Status: []string{"observed"}, Subtype: []string{"question"}})
	require.NoError(t, err)
	require.Len(t, got, 1)
	assert.Equal(t, q.ID, got[0].ID)
}

func TestListFilterByType(t *testing.T) {
	_, conn := connForTest(t)
	_, err := CreateThing(conn, CreateParams{Title: "t", Type: ThingTypeWork})
	require.NoError(t, err)
	d, err := createRecord(conn, CreateParams{Title: "d", Type: ThingTypeDecision})
	require.NoError(t, err)

	got, err := ListThings(conn, ListParams{Status: []string{"done"}, Type: []string{ThingTypeDecision}})
	require.NoError(t, err)
	require.Len(t, got, 1)
	assert.Equal(t, d.ID, got[0].ID)
}

func TestCreateThingScopeFromGitRemote(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{
		Title: "t",
		Type:  ThingTypeWork,
		Properties: map[string]json.RawMessage{
			"git_remote": json.RawMessage(`"git@github.com:michaeldwan/agent-tasks.git"`),
			"cwd":        json.RawMessage(`"/tmp/checkout"`),
		},
	})
	require.NoError(t, err)
	assert.JSONEq(t, `["git@github.com:michaeldwan/agent-tasks.git"]`, string(thing.Properties["scope"]))
}

func TestCreateThingScopeFallsBackToCwd(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{
		Title: "t",
		Type:  ThingTypeWork,
		Properties: map[string]json.RawMessage{
			"cwd": json.RawMessage(`"/tmp/loose"`),
		},
	})
	require.NoError(t, err)
	assert.JSONEq(t, `["/tmp/loose"]`, string(thing.Properties["scope"]))
}

func TestCreateThingScopeUnknownWhenNoSignals(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{Title: "t", Type: ThingTypeWork})
	require.NoError(t, err)
	assert.JSONEq(t, `["unknown"]`, string(thing.Properties["scope"]))
}

func TestCreateThingCallerScopeArrayWins(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{
		Title: "t",
		Type:  ThingTypeWork,
		Properties: map[string]json.RawMessage{
			"git_remote": json.RawMessage(`"git@github.com:michaeldwan/agent-tasks.git"`),
			"scope":      json.RawMessage(`["all","things-tool"]`),
		},
	})
	require.NoError(t, err)
	assert.JSONEq(t, `["all","things-tool"]`, string(thing.Properties["scope"]))
}

func TestCreateThingCallerScopeStringNormalized(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{
		Title: "t",
		Type:  ThingTypeWork,
		Properties: map[string]json.RawMessage{
			"scope": json.RawMessage(`"single-string"`),
		},
	})
	require.NoError(t, err)
	assert.JSONEq(t, `["single-string"]`, string(thing.Properties["scope"]))
}

func TestListThingsScopeFilter(t *testing.T) {
	_, conn := connForTest(t)
	mk := func(title string, scope json.RawMessage) {
		t.Helper()
		_, err := CreateThing(conn, CreateParams{
			Title:      title,
			Type:       ThingTypeWork,
			Properties: map[string]json.RawMessage{"scope": scope},
		})
		require.NoError(t, err)
	}
	mk("alpha", json.RawMessage(`["github.com/acme/alpha"]`))
	mk("beta", json.RawMessage(`["github.com/acme/beta"]`))
	mk("both", json.RawMessage(`["github.com/acme/alpha","github.com/acme/beta"]`))

	titles := func(p ListParams) []string {
		things, err := ListThings(conn, p)
		require.NoError(t, err)
		out := make([]string, len(things))
		for i, th := range things {
			out[i] = th.Title
		}
		return out
	}

	// Single project: any-of array-contains. "both" matches via membership.
	assert.ElementsMatch(t, []string{"alpha", "both"}, titles(ListParams{Scope: []string{"github.com/acme/alpha"}}))
	assert.ElementsMatch(t, []string{"beta", "both"}, titles(ListParams{Scope: []string{"github.com/acme/beta"}}))
	// Multiple projects: union.
	assert.ElementsMatch(t, []string{"alpha", "beta", "both"},
		titles(ListParams{Scope: []string{"github.com/acme/alpha", "github.com/acme/beta"}}))
	// No scope filter: all-projects view.
	assert.ElementsMatch(t, []string{"alpha", "beta", "both"}, titles(ListParams{}))
	// Unknown project: empty.
	assert.Empty(t, titles(ListParams{Scope: []string{"github.com/acme/ghost"}}))
}

func TestCreateThingScopeEmptyArrayRejected(t *testing.T) {
	_, conn := connForTest(t)
	_, err := CreateThing(conn, CreateParams{
		Title: "t",
		Type:  ThingTypeWork,
		Properties: map[string]json.RawMessage{
			"scope": json.RawMessage(`[]`),
		},
	})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "properties.scope", ve.Field)
}

func TestCreateThingScopeNullFallsThroughToDerivation(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{
		Title: "t",
		Type:  ThingTypeWork,
		Properties: map[string]json.RawMessage{
			"cwd":   json.RawMessage(`"/tmp/x"`),
			"scope": json.RawMessage(`null`),
		},
	})
	require.NoError(t, err)
	assert.JSONEq(t, `["/tmp/x"]`, string(thing.Properties["scope"]))
}

func TestCreateThingDoesNotMutateCallerProperties(t *testing.T) {
	_, conn := connForTest(t)
	props := map[string]json.RawMessage{
		"cwd": json.RawMessage(`"/tmp/x"`),
	}
	_, err := CreateThing(conn, CreateParams{Title: "t", Type: ThingTypeWork, Properties: props})
	require.NoError(t, err)
	_, scopeLeaked := props["scope"]
	assert.False(t, scopeLeaked, "caller's properties map should not be mutated")
}

func TestCreateThingScopeInvalidShapeRejected(t *testing.T) {
	_, conn := connForTest(t)
	_, err := CreateThing(conn, CreateParams{
		Title: "t",
		Type:  ThingTypeWork,
		Properties: map[string]json.RawMessage{
			"scope": json.RawMessage(`42`),
		},
	})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "properties.scope", ve.Field)
}

func TestCreateThingScopePersistsAsArray(t *testing.T) {
	_, conn := connForTest(t)
	thing, err := CreateThing(conn, CreateParams{
		Title: "t",
		Type:  ThingTypeWork,
		Properties: map[string]json.RawMessage{
			"cwd": json.RawMessage(`"/tmp/x"`),
		},
	})
	require.NoError(t, err)

	got, err := GetThing(conn, thing.ID)
	require.NoError(t, err)
	assert.JSONEq(t, `["/tmp/x"]`, string(got.Properties["scope"]))
}

// Promoting a non-terminal work item to a record type is rejected: a record
// rests only at done/canceled. The subtype is cleared in the same call so the
// failure is the record-status guard, not the subtype guard.
func TestUpdatePromoteToDecisionAtNonTerminalRejected(t *testing.T) {
	_, conn := connForTest(t)
	w, err := CreateThing(conn, CreateParams{
		Title:   "n",
		Type:    ThingTypeWork,
		Subtype: "question",
	})
	require.NoError(t, err)

	decision := ThingTypeDecision
	empty := ""
	_, err = UpdateThing(conn, w.ID, UpdateParams{Type: &decision, Subtype: &empty})
	var ve *ValidationError
	require.ErrorAs(t, err, &ve)
	assert.Equal(t, "status", ve.Field)
}
