package db

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestGetLogEmpty(t *testing.T) {
	_, conn := connForTest(t)

	// Insert raw — no CreateThing, so no auto-change row.
	require.NoError(t, Exec(conn,
		"INSERT INTO things (id, title, body, status, type, created_at, updated_at) VALUES (?,?,?,?,?,?,?)",
		"bare", "Bare", "", "open", "task", int64(1), int64(1),
	))

	entries, err := GetLog(conn, "bare")
	require.NoError(t, err)
	assert.Empty(t, entries)
}

func TestGetLogMergeAndOrder(t *testing.T) {
	_, conn := connForTest(t)

	// Target plan (work with children).
	plan, err := CreateThing(conn, CreateParams{Title: "Plan", Type: ThingTypeWork, Subtype: "plan"})
	require.NoError(t, err)

	// Title update on the plan — second change on the thing itself.
	newTitle := "Plan v2"
	_, err = UpdateThing(conn, plan.ID, UpdateParams{Title: &newTitle})
	require.NoError(t, err)

	// Linked child work (non-record) — surfaces only as edge change rows, never
	// as a record row.
	task, err := CreateThing(conn, CreateParams{Title: "task", Type: ThingTypeWork})
	require.NoError(t, err)
	_, err = CreateEdge(conn, task.ID, plan.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)

	// Comment record linked twice (addresses + relates_to) — must dedupe.
	note, err := createRecord(conn, CreateParams{
		Title: "observed friction",
		Type:  ThingTypeComment,
	})
	require.NoError(t, err)
	_, err = CreateEdge(conn, note.ID, plan.ID, CreateEdgeParams{Type: "addresses"})
	require.NoError(t, err)
	_, err = CreateEdge(conn, note.ID, plan.ID, CreateEdgeParams{Type: "relates_to"})
	require.NoError(t, err)

	// A second comment (a stated decision) linked via child_of, created at done
	// with a message.
	decision, err := createRecord(conn, CreateParams{
		Title:   "Decision: chose X",
		Type:    ThingTypeComment,
		Message: "rationale",
	})
	require.NoError(t, err)
	_, err = CreateEdge(conn, decision.ID, plan.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)

	entries, err := GetLog(conn, plan.ID)
	require.NoError(t, err)
	require.NotEmpty(t, entries)

	// Count by kind / verify dedup.
	var noteEntries, changeEntries []LogEntry
	for _, e := range entries {
		switch e.Kind {
		case LogEntryKindNote:
			noteEntries = append(noteEntries, e)
		case LogEntryKindChange:
			changeEntries = append(changeEntries, e)
		default:
			require.Failf(t, "unexpected kind", "%q", e.Kind)
		}
	}

	noteIDs := map[string]int{}
	for _, e := range noteEntries {
		noteIDs[e.ID]++
	}
	assert.Equal(t, 1, noteIDs[note.ID], "comment must appear exactly once despite two edges")
	assert.Equal(t, 1, noteIDs[decision.ID], "stated-decision comment must appear once")
	assert.NotContains(t, noteIDs, task.ID, "non-record things must not surface as record rows")

	byID := map[string]LogEntry{}
	for _, e := range noteEntries {
		byID[e.ID] = e
	}
	assert.Equal(t, ThingTypeComment, byID[decision.ID].NoteType)
	assert.Equal(t, "done", byID[decision.ID].NoteStatus)
	assert.Equal(t, "rationale", byID[decision.ID].Message)
	assert.Equal(t, ThingTypeComment, byID[note.ID].NoteType)
	assert.Equal(t, "done", byID[note.ID].NoteStatus)

	var ops []string
	linkCount := 0
	for _, e := range changeEntries {
		ops = append(ops, e.Op+"/"+e.SubjectKind)
		if e.Op == ChangeOpLink {
			linkCount++
		}
	}
	assert.Contains(t, ops, ChangeOpCreate+"/"+SubjectKindThing)
	assert.Contains(t, ops, ChangeOpUpdate+"/"+SubjectKindThing)
	assert.Equal(t, 4, linkCount, "one link change per CreateEdge call")

	for i := 1; i < len(entries); i++ {
		prev, cur := entries[i-1], entries[i]
		require.LessOrEqualf(t, prev.CreatedAt, cur.CreatedAt, "out of order at %d", i)
		if prev.CreatedAt == cur.CreatedAt {
			assert.LessOrEqualf(t, prev.ID, cur.ID, "id tiebreak failed at %d", i)
		}
	}
}

func TestGetLogNoteDirectionAgnostic(t *testing.T) {
	_, conn := connForTest(t)

	plan, err := CreateThing(conn, CreateParams{Title: "P", Type: ThingTypeWork, Subtype: "plan"})
	require.NoError(t, err)
	note, err := createRecord(conn, CreateParams{
		Title: "n",
		Type:  ThingTypeComment,
	})
	require.NoError(t, err)

	_, err = CreateEdge(conn, plan.ID, note.ID, CreateEdgeParams{Type: "relates_to"})
	require.NoError(t, err)

	entries, err := GetLog(conn, plan.ID)
	require.NoError(t, err)
	var got bool
	for _, e := range entries {
		if e.Kind == LogEntryKindNote && e.ID == note.ID {
			got = true
		}
	}
	assert.True(t, got, "record linked plan→record should surface in log")
}
