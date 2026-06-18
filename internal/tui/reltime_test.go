package tui

import (
	"testing"
	"time"

	"github.com/michaeldwan/things/internal/db"
	"github.com/stretchr/testify/assert"
)

// iso renders a time as the canonical ISO-ms string formatTime parses.
func iso(t time.Time) string {
	return db.FormatMS(t.UnixMilli())
}

func TestFormatTime(t *testing.T) {
	loc := time.UTC
	// A reference "now" with room above and below within the same day so the
	// same-day branch is reachable from both relative and absolute neighbors.
	now := time.Date(2026, 6, 18, 15, 30, 0, 0, loc)

	cases := []struct {
		name string
		at   time.Time
		want string
	}{
		{"just now under a minute", now.Add(-30 * time.Second), "just now"},
		{"exactly 60s is one minute", now.Add(-60 * time.Second), "1m ago"},
		{"minutes", now.Add(-45 * time.Minute), "45m ago"},
		{"just under an hour", now.Add(-59 * time.Minute), "59m ago"},
		{"exactly 60m is one hour", now.Add(-60 * time.Minute), "1h ago"},
		{"hours under six", now.Add(-5 * time.Hour), "5h ago"},
		{"exactly 6h crosses to absolute, same day", now.Add(-6 * time.Hour), "today 09:30"},
		{"same day older than six hours", now.Add(-7 * time.Hour), "today 08:30"},
		{"prior day is date plus time", now.Add(-25 * time.Hour), "2026-06-17 14:30"},
		// A future timestamp (clock skew / a sync-merged updated_at ahead of the
		// local clock) must not collapse to "just now"; it renders absolute.
		{"future same day is today HH:MM", now.Add(2 * time.Hour), "today 17:30"},
		{"future on a later day is date plus time", now.Add(25 * time.Hour), "2026-06-19 16:30"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			assert.Equal(t, c.want, formatTime(iso(c.at), now, loc))
		})
	}
}

func TestFormatTimeRawFallback(t *testing.T) {
	now := time.Date(2026, 6, 18, 15, 30, 0, 0, time.UTC)
	assert.Equal(t, "", formatTime("", now, time.UTC), "empty stays empty")
	assert.Equal(t, "not-a-time", formatTime("not-a-time", now, time.UTC), "unparseable returned verbatim")
}

func TestFormatTimeUsesLocation(t *testing.T) {
	// 2026-06-18T02:00:00Z is the prior calendar day in a UTC-5 zone, so the
	// same-day branch must depend on the injected location, not UTC.
	at := time.Date(2026, 6, 18, 2, 0, 0, 0, time.UTC)
	now := time.Date(2026, 6, 18, 20, 0, 0, 0, time.UTC)
	loc := time.FixedZone("UTC-5", -5*60*60)
	got := formatTime(iso(at), now, loc)
	assert.Equal(t, "2026-06-17 21:00", got, "local-zone date crosses midnight")
}

func TestProvenanceBlock(t *testing.T) {
	loc := time.UTC
	now := time.Date(2026, 6, 18, 15, 30, 0, 0, loc)
	thing := db.Thing{
		CreatedAt: iso(now.Add(-25 * time.Hour)),
		UpdatedAt: iso(now.Add(-2 * time.Hour)),
		UpdatedBy: "claude",
	}
	got := provenanceBlock(thing, now, loc)
	assert.Contains(t, got, "created  2026-06-17 14:30")
	assert.Contains(t, got, "updated  2h ago")
	assert.Contains(t, got, "by  claude")
}

func TestProvenanceBlockEmpty(t *testing.T) {
	now := time.Now()
	assert.Empty(t, provenanceBlock(db.Thing{}, now, time.UTC), "no timestamps = no block")
}

// Only created_at present: the block shows "created" with no "updated" segment
// and no leading separator.
func TestProvenanceBlockCreatedOnly(t *testing.T) {
	loc := time.UTC
	now := time.Date(2026, 6, 18, 15, 30, 0, 0, loc)
	got := provenanceBlock(db.Thing{CreatedAt: iso(now.Add(-2 * time.Hour))}, now, loc)
	assert.Equal(t, "created  2h ago", got, "created-only renders without an updated segment")
}

// Only updated_at (plus updated_by) present: the "updated" segment must not be
// prefixed by the dot separator, since nothing precedes it.
func TestProvenanceBlockUpdatedOnly(t *testing.T) {
	loc := time.UTC
	now := time.Date(2026, 6, 18, 15, 30, 0, 0, loc)
	got := provenanceBlock(db.Thing{UpdatedAt: iso(now.Add(-2 * time.Hour)), UpdatedBy: "claude"}, now, loc)
	assert.Equal(t, "updated  2h ago"+dotSep+"by  claude", got, "updated-only has no stray leading separator")
}

// A comment byline's time must render through the same adaptive formatter as the
// thing's own provenance, in the injected local zone — not the raw UTC ISO. The
// comment is a same-day, ≥6h-old timestamp viewed from a non-UTC zone, so the
// "today HH:MM" must read on the local clock, proving the location is applied.
func TestCommentBylineFormatsTimeInLocalZone(t *testing.T) {
	loc := time.FixedZone("+05", 5*3600)
	// now is 18:00 local (13:00Z); the comment is 09:00 local (04:00Z) the same
	// local day, 9h earlier — past the 6h relative window, so it shows the local
	// wall-clock time, not the UTC 04:00.
	now := time.Date(2026, 6, 18, 13, 0, 0, 0, time.UTC)
	createdAt := iso(time.Date(2026, 6, 18, 4, 0, 0, 0, time.UTC))

	got := commentByline("agent-1", "s1", createdAt, now, loc)
	assert.Contains(t, got, "today 09:00", "byline time should be local-zone adaptive, not UTC: %q", got)
	assert.NotContains(t, got, "04:00", "byline must not leak the UTC wall clock: %q", got)
	assert.NotContains(t, got, createdAt, "byline must not leak the raw ISO string: %q", got)
	assert.Contains(t, got, "agent-1", "author missing: %q", got)
	assert.Contains(t, got, "session s1", "session missing: %q", got)
}

// provenanceSuffix shares bylineParts, so it formats the time the same way.
func TestProvenanceSuffixFormatsTime(t *testing.T) {
	loc := time.UTC
	now := time.Date(2026, 6, 18, 15, 30, 0, 0, loc)
	createdAt := iso(now.Add(-2 * time.Hour))

	got := provenanceSuffix("agent-7", "sess-abc", createdAt, now, loc)
	assert.Contains(t, got, "2h ago", "provenance time should be adaptive: %q", got)
	assert.NotContains(t, got, createdAt, "provenance must not leak the raw ISO string: %q", got)
}

// An empty or unparseable timestamp falls back to the raw string and is never
// dropped, in both byline call paths.
func TestBylineUnparseableTimeFallsBack(t *testing.T) {
	now := time.Date(2026, 6, 18, 15, 30, 0, 0, time.UTC)

	got := commentByline("agent-1", "s1", "not-a-time", now, time.UTC)
	assert.Contains(t, got, "not-a-time", "unparseable time must survive verbatim: %q", got)

	// An empty time drops only that field — author and session still render.
	got = commentByline("agent-1", "s1", "", now, time.UTC)
	assert.Equal(t, "agent-1 · session s1", got, "empty time leaves no trailing separator: %q", got)
}
