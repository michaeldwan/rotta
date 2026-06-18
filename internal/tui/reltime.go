package tui

import (
	"fmt"
	"time"

	"github.com/michaeldwan/things/internal/db"
)

// relativeWindow is the age below which formatTime renders a relative string
// ("Nm ago"/"Nh ago") rather than an absolute date or time.
const relativeWindow = 6 * time.Hour

// absLayout is the date+time layout for a timestamp older than the same day.
const absLayout = "2006-01-02 15:04"

// formatTime renders a canonical ISO-ms timestamp as a single adaptive string,
// chosen by the timestamp's age relative to now, all in the given location:
//
//   - < 6h old: relative — "just now" (<60s), "Nm ago" (<60m), "Nh ago" (<6h).
//   - same calendar day, ≥6h old: "today 15:04".
//   - otherwise: "2006-01-02 15:04".
//
// An empty or unparseable input is returned verbatim so a time is never dropped.
// The detail pane's provenance block formats through this; Leaf D routes the
// comment/provenance bylines through it too so the formatting can't drift apart.
func formatTime(iso string, now time.Time, loc *time.Location) string {
	ms, err := db.ParseMS(iso)
	if err != nil || ms == 0 {
		return iso
	}
	t := time.UnixMilli(ms).In(loc)
	now = now.In(loc)

	// Only past timestamps get a relative label. A future time (clock skew, or
	// an updated_at synced from a machine whose clock is ahead) has d < 0, which
	// would otherwise match the "just now" arm; let it fall through to absolute.
	d := now.Sub(t)
	switch {
	case d < 0:
		// fall through to the absolute branch below.
	case d < time.Minute:
		return "just now"
	case d < time.Hour:
		return fmt.Sprintf("%dm ago", int(d.Minutes()))
	case d < relativeWindow:
		return fmt.Sprintf("%dh ago", int(d.Hours()))
	}

	if sameDay(t, now) {
		return t.Format("today 15:04")
	}
	return t.Format(absLayout)
}

// sameDay reports whether a and b fall on the same calendar day. Both must
// already be in the same location.
func sameDay(a, b time.Time) bool {
	ay, am, ad := a.Date()
	by, bm, bd := b.Date()
	return ay == by && am == bm && ad == bd
}
