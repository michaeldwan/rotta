package db

import (
	"encoding/json"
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

	// Target plan.
	plan, err := CreateThing(conn, CreateParams{Title: "Plan", Type: ThingTypePlan})
	require.NoError(t, err)

	// Title update on the plan — second change on the thing itself.
	newTitle := "Plan v2"
	_, err = UpdateThing(conn, plan.ID, UpdateParams{Title: &newTitle})
	require.NoError(t, err)

	// Linked child task (non-note) — surfaces only as edge change rows.
	task, err := CreateThing(conn, CreateParams{Title: "task", Type: ThingTypeTask})
	require.NoError(t, err)
	_, err = CreateEdge(conn, task.ID, plan.ID, CreateEdgeParams{Type: "child_of"})
	require.NoError(t, err)

	// Question note linked twice (addresses + relates_to) — must dedupe.
	note, err := CreateThing(conn, CreateParams{
		Title:      "why?",
		Type:       ThingTypeNote,
		Properties: map[string]json.RawMessage{"kind": json.RawMessage(`"question"`)},
	})
	require.NoError(t, err)
	_, err = CreateEdge(conn, note.ID, plan.ID, CreateEdgeParams{Type: "addresses"})
	require.NoError(t, err)
	_, err = CreateEdge(conn, note.ID, plan.ID, CreateEdgeParams{Type: "relates_to"})
	require.NoError(t, err)

	// Decision note linked via child_of, created at done with a message.
	decision, err := CreateThing(conn, CreateParams{
		Title:      "chose X",
		Type:       ThingTypeNote,
		Properties: map[string]json.RawMessage{"kind": json.RawMessage(`"decision"`)},
		Message:    "rationale",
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
	assert.Equal(t, 1, noteIDs[note.ID], "question note must appear exactly once despite two edges")
	assert.Equal(t, 1, noteIDs[decision.ID], "decision note must appear once")
	assert.NotContains(t, noteIDs, task.ID, "non-note things must not surface as note rows")

	byID := map[string]LogEntry{}
	for _, e := range noteEntries {
		byID[e.ID] = e
	}
	assert.Equal(t, NoteKindDecision, byID[decision.ID].NoteKind)
	assert.Equal(t, "done", byID[decision.ID].NoteStatus)
	assert.Equal(t, "rationale", byID[decision.ID].Message)
	assert.Equal(t, NoteKindQuestion, byID[note.ID].NoteKind)
	assert.Equal(t, "open", byID[note.ID].NoteStatus)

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

	plan, err := CreateThing(conn, CreateParams{Title: "P", Type: ThingTypePlan})
	require.NoError(t, err)
	note, err := CreateThing(conn, CreateParams{
		Title:      "n",
		Type:       ThingTypeNote,
		Properties: map[string]json.RawMessage{"kind": json.RawMessage(`"question"`)},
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
	assert.True(t, got, "note linked plan→note should surface in log")
}
