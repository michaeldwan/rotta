package tui

import (
	"strings"
	"testing"

	tea "github.com/charmbracelet/bubbletea"
	"github.com/michaeldwan/things/internal/db"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func newDetailPanel(w, h int) DetailPanel {
	p := NewDetailPanel(DefaultStyles())
	p.SetSize(w, h)
	return p
}

// RefreshTimes re-renders in place to advance relative timestamps without a data
// load. With an absolute (years-old) timestamp the formatted output is
// time-invariant, so a refresh must leave both the scroll offset and the rendered
// content untouched — proving it preserves position and doesn't reload.
func TestDetailRefreshTimesPreservesScrollAndContent(t *testing.T) {
	p := newDetailPanel(100, 8) // short viewport so the body scrolls
	p.SetData(detailData{thing: db.Thing{
		ID:        "abc123",
		Title:     "Aged ticket",
		Status:    "open",
		Body:      strings.Repeat("body line\n\n", 40),
		CreatedAt: "2020-01-02T08:30:00.000Z",
	}})
	p.vp.SetYOffset(4)
	off := p.Offset()
	require.Positive(t, off, "setup: viewport scrolled")
	before := p.View()

	p.RefreshTimes()

	assert.Equal(t, off, p.Offset(), "refresh preserves scroll offset")
	assert.Equal(t, before, p.View(), "static-time content is unchanged by a refresh")
}

func TestDetailRefreshTimesNoopWhenEmpty(t *testing.T) {
	p := newDetailPanel(100, 8)
	assert.NotPanics(t, func() { p.RefreshTimes() }, "refresh on an empty pane is a no-op")
}

func TestDetailEmptyShowsPlaceholder(t *testing.T) {
	p := newDetailPanel(80, 20)
	out := p.View()
	assert.Contains(t, out, "no selection", "empty view = %q", out)
}

func TestDetailRendersTitleAndBody(t *testing.T) {
	p := newDetailPanel(80, 50)
	p.SetData(detailData{thing: db.Thing{
		ID:     "abc123",
		Title:  "My ticket",
		Status: "open",
		Body:   "Some **markdown** body.",
	}})
	out := p.View()
	assert.Contains(t, out, "My ticket", "title missing: %q", out)
	assert.Contains(t, out, "abc123", "id missing: %q", out)
	assert.Contains(t, out, "markdown", "body missing: %q", out)
}

func TestRenderGoalsStateMarkersPerState(t *testing.T) {
	styles := DefaultStyles()
	goals := []db.Goal{
		{Outcome: "Declared thing happens", Verification: "check A", State: "declared"},
		{Outcome: "Approved thing happens", Verification: "check B", State: "approved"},
		{Outcome: "Achieved thing happens", Verification: "check C", State: "achieved"},
	}
	out := renderGoals(goals, 100, styles)

	assert.Contains(t, out, "○ Declared thing happens (declared)")
	assert.Contains(t, out, "◐ Approved thing happens (approved)")
	assert.Contains(t, out, "✓ Achieved thing happens (achieved)")
}

func TestRenderGoalsOutcomeHeadlineVerificationIndented(t *testing.T) {
	styles := DefaultStyles()
	goals := []db.Goal{
		{Outcome: "Ship the widget", Verification: "Widget ships to prod", State: "approved"},
	}
	out := renderGoals(goals, 100, styles)

	headlineIdx := strings.Index(out, "Ship the widget")
	verificationIdx := strings.Index(out, "Widget ships to prod")
	require.NotEqual(t, -1, headlineIdx, "outcome headline missing: %q", out)
	require.NotEqual(t, -1, verificationIdx, "verification missing: %q", out)
	assert.Less(t, headlineIdx, verificationIdx, "outcome should precede verification: %q", out)

	// Verification renders on its own line, indented under the outcome line.
	verificationLine := lineContaining(out, "Widget ships to prod")
	require.NotEmpty(t, verificationLine, "verification line not found: %q", out)
	assert.Contains(t, verificationLine, goalVerificationIndent+"Widget ships to prod", "verification line should be indented: %q", verificationLine)
}

// A verification long enough to wrap keeps the indent on every line, not just
// the first — otherwise continuation lines fall back to column 0 and break the
// under-the-outcome alignment.
func TestRenderGoalsWrappedVerificationIndentsEveryLine(t *testing.T) {
	styles := DefaultStyles()
	goals := []db.Goal{{
		Outcome:      "Short outcome",
		Verification: "This verification is deliberately long enough that it must wrap across more than one rendered line at a narrow width",
		State:        "approved",
	}}
	out := renderGoals(goals, 30, styles)

	// Drop the GOALS label and the outcome headline; every remaining non-empty
	// line is verification and must carry the indent.
	var verificationLines int
	for l := range strings.SplitSeq(out, "\n") {
		if strings.TrimSpace(l) == "" || strings.Contains(l, "Short outcome") || strings.Contains(l, "GOALS") {
			continue
		}
		verificationLines++
		assert.True(t, strings.HasPrefix(l, goalVerificationIndent), "wrapped verification line missing indent: %q", l)
	}
	require.Greater(t, verificationLines, 1, "verification should wrap to multiple lines: %q", out)
}

func TestRenderGoalsStaleFlagged(t *testing.T) {
	styles := DefaultStyles()
	goals := []db.Goal{
		{Outcome: "Fresh goal", Verification: "check", State: "approved", IsStale: false},
		{Outcome: "Stale goal", Verification: "check", State: "approved", IsStale: true},
	}
	out := renderGoals(goals, 100, styles)

	freshLine := lineContaining(out, "Fresh goal")
	staleLine := lineContaining(out, "Stale goal")
	assert.NotContains(t, freshLine, "STALE", "fresh goal should not be flagged: %q", freshLine)
	assert.Contains(t, staleLine, "STALE", "edited-since-approved goal should show flagged: %q", staleLine)
}

func lineContaining(s, substr string) string {
	for l := range strings.SplitSeq(s, "\n") {
		if strings.Contains(l, substr) {
			return l
		}
	}
	return ""
}

func TestDetailGoalsReplaceOutcomeConditionsProseBlock(t *testing.T) {
	p := newDetailPanel(100, 200)
	p.SetData(detailData{thing: db.Thing{
		ID:     "abc123",
		Title:  "Ticket with goals",
		Status: "open",
		Goals: []db.Goal{
			{Outcome: "Do the thing", Verification: "Verify the thing", State: "declared"},
		},
	}})
	out := p.View()

	assert.Contains(t, out, "GOALS", "goals section should render: %q", out)
	assert.Contains(t, out, "Do the thing", "goal outcome should render: %q", out)
	assert.Contains(t, out, "Verify the thing", "goal verification should render: %q", out)
}

func TestDetailHeadlineFallsBackToTitle(t *testing.T) {
	p := newDetailPanel(80, 80)
	p.SetData(detailData{thing: db.Thing{ID: "x", Title: "No outcome here", Status: "open"}})
	out := p.View()
	assert.NotContains(t, out, "OUTCOME", "should not show outcome label when unset: %q", out)
	assert.Contains(t, out, "No outcome here")
}

// The provenance block is wired into the rendered pane beneath the status line.
// created_at is pinned to a fixed past date so the absolute branch ("YYYY-MM-DD
// HH:MM") renders independently of the real wall clock the View path reads.
func TestDetailProvenanceBlockRendered(t *testing.T) {
	p := newDetailPanel(100, 80)
	p.SetData(detailData{thing: db.Thing{
		ID:        "abc123",
		Title:     "Aged ticket",
		Status:    "open",
		CreatedAt: "2020-01-02T08:30:00.000Z",
		UpdatedBy: "claude",
	}})
	out := p.View()
	assert.Contains(t, out, "created", "provenance label missing: %q", out)
	// 2020 is years old regardless of the local zone, so the absolute
	// "YYYY-MM-DD" date branch renders; assert on the year to stay zone-robust.
	assert.Contains(t, out, "2020-01-0", "absolute created date missing: %q", out)
	assert.Contains(t, out, "by  claude", "updated_by missing: %q", out)
}

// Type, status, frontier, goals, and N/M progress are visible.
func TestDetailStateBlock(t *testing.T) {
	p := newDetailPanel(100, 200)
	p.SetData(detailData{
		thing: db.Thing{
			ID:       "abc123",
			Title:    "Plan: TUI",
			Status:   "open",
			Type:     db.TypePlan,
			Frontier: db.FrontierReady,
			Goals: []db.Goal{{
				Outcome:      "Pane scrolls past one screenful.",
				Verification: "Inspect the pane.",
				State:        "approved",
			}},
		},
		doneDesc:    3,
		totalDesc:   5,
		hasChildren: true,
	})
	out := p.View()
	assert.Contains(t, out, "type: plan", "authored type missing: %q", out)
	assert.Contains(t, out, "status:", "status missing: %q", out)
	assert.Contains(t, out, "open", "raw status missing: %q", out)
	assert.Contains(t, out, db.FrontierReady, "frontier missing: %q", out)
	assert.Contains(t, out, "Pane scrolls past one screenful.", "goal outcome missing: %q", out)
	assert.Contains(t, out, "Inspect the pane.", "goal verification missing: %q", out)
	assert.Contains(t, out, "3/5 done", "N/M progress missing: %q", out)
}

// A claimed thing renders its claim marker in the state block, riding alongside
// the frontier value (the db.Thing.Claimed signal, separate from frontier since
// migration 032).
func TestDetailStateBlockRendersClaimed(t *testing.T) {
	p := newDetailPanel(100, 200)
	p.SetData(detailData{thing: db.Thing{
		ID:       "abc123",
		Title:    "Claimed work",
		Status:   "open",
		Frontier: db.FrontierReady,
		Claimed:  true,
	}})
	assert.Contains(t, p.View(), "claimed", "claimed marker missing: %q", p.View())
}

func TestDetailNoProgressForLeaf(t *testing.T) {
	p := newDetailPanel(80, 80)
	p.SetData(detailData{thing: db.Thing{ID: "x", Title: "Leaf", Status: "open"}})
	out := p.View()
	assert.NotContains(t, out, "progress:", "a leaf has no progress rollup: %q", out)
}

// Condition 3: inherited context shows ancestor plan BODIES (not just titles)
// and ancestor comments with provenance.
func TestDetailInheritedBodiesAndComments(t *testing.T) {
	p := newDetailPanel(100, 400)
	p.SetData(detailData{
		thing: db.Thing{ID: "child", Title: "Subtask", Status: "open", Body: "leaf body"},
		inherited: []inheritedItem{
			// Single-word bodies so substring matching survives Glamour's per-word
			// ANSI styling of the rendered markdown.
			{ID: "plan-id-xx", Title: "Plan: TUI", Body: "planframing"},
			{
				ID: "cmt-id-001", Title: "Plan: TUI", Body: "pinnedguidance",
				Kind: "comment", CreatedBy: "agent-7", Session: "sess-abc", CreatedAt: "2026-06-16T10:00:00.000Z",
			},
		},
	})
	out := p.View()
	assert.Contains(t, out, "Inherited context", "inherited header missing: %q", out)
	// Ancestor plan BODY, not just the title.
	assert.Contains(t, out, "planframing", "ancestor body missing: %q", out)
	assert.Contains(t, out, "Plan: TUI", "ancestor title/provenance missing: %q", out)
	// Ancestor comment body + provenance.
	assert.Contains(t, out, "pinnedguidance", "ancestor comment body missing: %q", out)
	assert.Contains(t, out, "agent-7", "ancestor comment author provenance missing: %q", out)
	assert.Contains(t, out, "sess-abc", "ancestor comment session provenance missing: %q", out)
}

// Condition 4: the comment thread renders each comment with author/session/time.
func TestDetailCommentThread(t *testing.T) {
	p := newDetailPanel(100, 400)
	p.SetData(detailData{
		thing: db.Thing{ID: "t", Title: "T", Status: "open", Body: "x"},
		comments: []commentItem{
			// Single-word bodies so substring matching survives Glamour's per-word
			// ANSI styling of the rendered markdown.
			// Canonical ISO-ms (the form db.FormatMS emits), so the shared
			// formatter parses it instead of falling back to the raw string.
			{ID: "c1", Body: "firstnarration", CreatedBy: "agent-1", Session: "s1", CreatedAt: "2026-06-16T09:00:00.000Z"},
			{ID: "c2", Body: "secondnarration", CreatedBy: "agent-2", Session: "s2", CreatedAt: "2026-06-16T09:05:00.000Z"},
		},
	})
	out := p.View()
	assert.Contains(t, out, "Comments (2)", "comment count header missing: %q", out)
	assert.Contains(t, out, "agent-1", "comment author missing: %q", out)
	assert.Contains(t, out, "session s1", "comment session missing: %q", out)
	// The time renders through the shared adaptive formatter (local-zone, now
	// injected at the View call site), so the byline carries a formatted time —
	// never the raw fixture ISO. commentByline's exact formatting is pinned in
	// reltime_test.go where now/loc can be injected deterministically.
	assert.NotContains(t, out, "2026-06-16T09:00:00.000Z", "comment time should be formatted, not raw UTC ISO: %q", out)
	assert.Contains(t, out, "firstnarration", "comment body missing: %q", out)
	assert.Contains(t, out, "secondnarration", "second comment body missing: %q", out)
}

// A lifecycle comment (ToStatus non-empty) renders as the full byline+body note
// PLUS a prominent {from} → {to} ornament above the byline, while a plain comment
// renders with no ornament. Both live in one stream, so this drives View() with
// one of each and asserts the distinct shapes.
func TestDetailLifecycleOrnament(t *testing.T) {
	p := newDetailPanel(100, 400)
	p.SetData(detailData{
		thing: db.Thing{ID: "t", Title: "T", Status: "open", Body: "x"},
		comments: []commentItem{
			// Lifecycle: {from} → {to} ornament plus the unchanged byline + body block.
			{ID: "c1", Body: "shippednote", CreatedBy: "agent-1", Session: "s1", CreatedAt: "2026-06-16T09:00:00.000Z", FromStatus: db.StatusOpen, ToStatus: db.StatusDone},
			// Plain deliberate note: full byline + rendered body, no ornament.
			{ID: "c2", Body: "deliberatenote", CreatedBy: "agent-2", Session: "s2", CreatedAt: "2026-06-16T09:05:00.000Z"},
		},
	})
	out := p.View()
	assert.Contains(t, out, "Comments (2)", "comment count header missing: %q", out)
	// Lifecycle ornament: arrow-joined transition above the byline.
	assert.Contains(t, out, "open → done", "transition ornament missing: %q", out)
	// The lifecycle comment keeps its full byline and body block.
	assert.Contains(t, out, "session s1", "lifecycle comment byline missing: %q", out)
	assert.Contains(t, out, "shippednote", "lifecycle comment body missing: %q", out)
	// Plain note renders its byline and body with no ornament.
	assert.Contains(t, out, "session s2", "plain comment session missing: %q", out)
	assert.Contains(t, out, "deliberatenote", "plain comment body missing: %q", out)
}

// A terminal-on-create transition has an empty FromStatus, so the "{from} →"
// prefix is omitted and the ornament opens on the destination status, while the
// byline + body note still renders in full.
func TestDetailOrnamentOmitsEmptyFrom(t *testing.T) {
	p := newDetailPanel(100, 400)
	p.SetData(detailData{
		thing: db.Thing{ID: "t", Title: "T", Status: "canceled"},
		comments: []commentItem{
			{ID: "c1", Body: "abandonednote", CreatedBy: "agent-1", Session: "s1", CreatedAt: "2026-06-16T09:00:00.000Z", ToStatus: db.StatusCanceled},
		},
	})
	out := p.View()
	assert.Contains(t, out, "canceled", "destination status missing: %q", out)
	assert.NotContains(t, out, "→", "no arrow when from_status is empty: %q", out)
	// The note itself still renders in full.
	assert.Contains(t, out, "session s1", "byline missing: %q", out)
	assert.Contains(t, out, "abandonednote", "body missing: %q", out)
}

func TestDetailNoCommentsPlaceholder(t *testing.T) {
	p := newDetailPanel(80, 80)
	p.SetData(detailData{thing: db.Thing{ID: "x", Title: "T", Status: "open"}})
	out := p.View()
	assert.Contains(t, out, "Comments (0)", "empty comment header missing: %q", out)
	assert.Contains(t, out, "no comments yet", "empty comment placeholder missing: %q", out)
}

func TestDetailRendersEdges(t *testing.T) {
	p := newDetailPanel(80, 200)
	thing := db.Thing{
		ID: "t", Title: "T", Status: "open", Body: "x",
		Edges: &db.EdgesByDirection{
			Outgoing: map[string][]db.EdgeRef{"blocks": {{ID: "target-id-1", Title: "Blocked Thing", Status: "open"}}},
		},
	}
	p.SetData(detailData{thing: thing})
	out := p.View()
	assert.Contains(t, out, "Edges", "edges header missing: %q", out)
	assert.Contains(t, out, "Blocked Thing", "edge target title missing: %q", out)
}

// TestDetailRendersFrontierReasons is vocabulary-agnostic on purpose: it
// asserts on the raw reason type string and the responsible row's title,
// never on a hardcoded switch over known reason types (see
// docs/ARCHITECTURE.md on single-writer vocabularies). Covers all four shapes a
// reason's ThingID can take: an edge neighbor (open_child), one of the thing's
// own goals (goal_unapproved), the thing itself (no_goals), and a child_of
// ancestor that is NOT a direct edge neighbor (ancestor_unapproved), which
// resolves only through the inherited-context entries.
func TestDetailRendersFrontierReasons(t *testing.T) {
	p := newDetailPanel(80, 200)
	thing := db.Thing{
		ID: "t", Title: "T", Status: "open", Frontier: db.FrontierBlocked,
		Edges: &db.EdgesByDirection{
			Outgoing: map[string][]db.EdgeRef{"child_of": {{ID: "child-id-1", Title: "Open Child", Status: "open"}}},
		},
		Goals: []db.Goal{{ID: "goal-id-1", Outcome: "ship it", State: "declared"}},
		FrontierReasons: []db.FrontierReason{
			{Type: db.FrontierReasonOpenChild, ThingID: "child-id-1"},
			{Type: db.FrontierReasonGoalUnapproved, ThingID: "goal-id-1"},
			{Type: db.FrontierReasonNoGoals, ThingID: "t"},
			{Type: db.FrontierReasonAncestorUnapproved, ThingID: "grandparent-id-1"},
		},
	}
	p.SetData(detailData{thing: thing, inherited: []inheritedItem{
		{ID: "grandparent-id-1", Title: "Unshaped Plan"},
	}})
	out := p.View()
	assert.Contains(t, out, "Blocked by", "reasons header missing: %q", out)
	assert.Contains(t, out, "open_child", "raw reason type missing: %q", out)
	assert.Contains(t, out, "Open Child", "edge-neighbor reason must name the responsible row: %q", out)
	assert.Contains(t, out, "goal_unapproved", "raw reason type missing: %q", out)
	assert.Contains(t, out, "ship it", "goal reason must name the goal's outcome: %q", out)
	assert.Contains(t, out, "no_goals", "raw reason type missing: %q", out)
	assert.Contains(t, out, "no_goals: T", "a reason naming the thing itself must show its own title, not a blank: %q", out)
	assert.Contains(t, out, "ancestor_unapproved", "raw reason type missing: %q", out)
	assert.Contains(t, out, "ancestor_unapproved: Unshaped Plan",
		"a gating ancestor is not an edge neighbor, so only inherited context can name it: %q", out)
}

// A thing with no frontier reasons renders no "Blocked by" section at all —
// the section is conditional on having something to explain.
func TestDetailOmitsReasonsSectionWhenUnblocked(t *testing.T) {
	p := newDetailPanel(80, 80)
	p.SetData(detailData{thing: db.Thing{ID: "t", Title: "T", Status: "open"}})
	out := p.View()
	assert.NotContains(t, out, "Blocked by", "no reasons: %q", out)
}

// Condition 5: the pane scrolls past one screenful — content taller than the
// viewport is reachable by scrolling (no clipHeight truncation indicator), and
// scrolling down reveals content that the top view hid.
func TestDetailViewportScrolls(t *testing.T) {
	p := newDetailPanel(80, 6)
	// A long body pushes the comment thread well below the 6-line viewport.
	long := strings.Repeat("line of body content\n", 50)
	p.SetData(detailData{
		thing:    db.Thing{ID: "x", Title: "T", Status: "open", Body: long},
		comments: []commentItem{{ID: "c1", Body: "bottommarker", CreatedBy: "agent-z", CreatedAt: "t"}},
	})

	top := p.View()
	require.NotContains(t, top, "truncated", "viewport must not use clipHeight truncation: %q", top)
	require.LessOrEqual(t, strings.Count(top, "\n"), 6, "view exceeds viewport height: %d", strings.Count(top, "\n"))
	// The bottom marker is below the fold at the top of the pane.
	require.NotContains(t, top, "bottommarker", "marker should be off-screen at top: %q", top)

	// Scroll to the bottom; the marker becomes visible.
	p2, _ := p.Update(tea.KeyMsg{Type: tea.KeyCtrlD})
	for range 60 {
		p2, _ = p2.Update(tea.KeyMsg{Type: tea.KeyCtrlD})
	}
	bottom := p2.View()
	assert.Contains(t, bottom, "bottommarker", "scrolling should reveal the bottom: %q", bottom)
}

// Selecting a new thing resets the scroll to the top.
func TestDetailNewSelectionResetsScroll(t *testing.T) {
	p := newDetailPanel(80, 6)
	long := strings.Repeat("line\n", 50)
	p.SetData(detailData{thing: db.Thing{ID: "x", Title: "First", Status: "open", Body: long}})
	for range 30 {
		p, _ = p.Update(tea.KeyMsg{Type: tea.KeyCtrlD})
	}
	require.Positive(t, p.vp.YOffset, "precondition: scrolled down")

	p.SetData(detailData{thing: db.Thing{ID: "y", Title: "Second selection", Status: "open", Body: long}})
	assert.Equal(t, 0, p.vp.YOffset, "new selection should reset scroll to top")
	assert.Contains(t, p.View(), "Second selection", "headline of new selection should be visible at top")
}

// j scrolls the detail viewport (net-new Up/Down wiring), so a focused detail
// pane moves past one screenful on j/k as well as the dedicated scroll keys.
func TestDetailJScrollsViewport(t *testing.T) {
	p := newDetailPanel(80, 6)
	long := strings.Repeat("line\n", 50)
	p.SetData(detailData{thing: db.Thing{ID: "x", Title: "T", Status: "open", Body: long}})
	require.Equal(t, 0, p.vp.YOffset, "precondition: at top")

	for range 10 {
		p, _ = p.Update(keypress("j"))
	}
	assert.Positive(t, p.vp.YOffset, "j scrolls the viewport down")
}

// A background data refresh of the same selection (same ID) preserves the
// reader's scroll position rather than jumping back to the top.
func TestDetailSameSelectionRefreshPreservesScroll(t *testing.T) {
	p := newDetailPanel(80, 6)
	long := strings.Repeat("line\n", 50)
	p.SetData(detailData{thing: db.Thing{ID: "x", Title: "Dwelt", Status: "open", Body: long}})
	for range 30 {
		p, _ = p.Update(tea.KeyMsg{Type: tea.KeyCtrlD})
	}
	scrolled := p.vp.YOffset
	require.Positive(t, scrolled, "precondition: scrolled down")

	// Same ID, refreshed body (e.g. a poll picked up an edit): scroll must hold.
	p.SetData(detailData{thing: db.Thing{ID: "x", Title: "Dwelt", Status: "open", Body: long + "more\n"}})
	assert.Equal(t, scrolled, p.vp.YOffset, "same-selection refresh preserves scroll")
}
