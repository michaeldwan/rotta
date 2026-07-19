package tui

import (
	"strings"
	"testing"

	"github.com/michaeldwan/things/internal/db"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// edgesThing builds a thing whose structured edges are two outgoing (parent /
// blocks) and one incoming (child) row, with deterministic ids so the focusable
// order is stable: sort is by type then id within a direction, outgoing before
// incoming.
func edgesThing(body string) db.Thing {
	return db.Thing{
		ID: "subj", Title: "Subject", Status: "observed", Body: body,
		Edges: &db.EdgesByDirection{
			Outgoing: map[string][]db.EdgeRef{
				"child_of": {{ID: "parent0001", Title: "Parent", Status: "observed"}},
				"blocks":   {{ID: "blocked001", Title: "Blocked", Status: "observed"}},
			},
			Incoming: map[string][]db.EdgeRef{
				"child_of": {{ID: "child00001", Title: "Child", Status: "observed"}},
			},
		},
	}
}

// firstFocusableLine returns the absolute content line of the first focusable
// edge, so a test can scroll it into reach deterministically.
func (p DetailPanel) firstFocusableLine() int { return p.focusables[0].line }

// Zero focusable edges: up/down only scroll, never focus.
func TestDetailNavZeroEdgesScrollOnly(t *testing.T) {
	p := newDetailPanel(40, 6)
	long := strings.Repeat("body line\n", 40)
	p.SetData(detailData{thing: db.Thing{ID: "x", Title: "T", Status: "observed", Body: long}})
	require.Empty(t, p.focusables, "no edges means no focusables")

	p = p.MoveFocus(true)
	assert.Equal(t, -1, p.focusIdx, "no edge ever focused")
	assert.Equal(t, 1, p.vp.YOffset, "down scrolls one line")

	p = p.MoveFocus(false)
	assert.Equal(t, 0, p.vp.YOffset, "up scrolls back")
	assert.Equal(t, -1, p.focusIdx, "still no focus")
}

// The land rule: a press into the focusable region lands focus only once the
// edge is fully visible; the press that lands focus does not also step past it.
func TestDetailNavLandRuleNoOffByOne(t *testing.T) {
	p := newDetailPanel(40, 6)
	// A tall body pushes the edges section well below the 6-line viewport so the
	// first focusable starts off-screen and must be scrolled toward.
	p.SetData(detailData{thing: edgesThing(strings.Repeat("body line\n", 40))})
	require.GreaterOrEqual(t, len(p.focusables), 1)

	first := p.firstFocusableLine()
	require.Greater(t, first, p.vp.Height-1, "precondition: first edge below the first screen")

	// Scroll down until the first edge would become fully visible on the NEXT
	// press. While it is not yet visible, each down press scrolls and does not
	// focus.
	guard := 0
	for !p.edgeVisible(first) {
		require.Equal(t, -1, p.focusIdx, "must not focus before the edge is fully visible")
		prev := p.vp.YOffset
		p = p.MoveFocus(true)
		require.Equal(t, prev+1, p.vp.YOffset, "each pre-land press scrolls one line")
		guard++
		require.Less(t, guard, 200, "loop bound")
	}
	// edgeVisible is now true. The current state has focusIdx still -1 (the press
	// that made it visible scrolled, it did not land — by construction of the
	// loop, which exits before issuing the landing press).
	require.Equal(t, -1, p.focusIdx, "edge visible but not yet focused")
	offsetAtLand := p.vp.YOffset

	// The landing press lands focus and does NOT scroll further.
	p = p.MoveFocus(true)
	assert.Equal(t, 0, p.focusIdx, "press lands focus on the first edge")
	assert.Equal(t, offsetAtLand, p.vp.YOffset, "landing press does not also scroll")

	// The focused edge is highlighted in the rendered content.
	// Within outgoing, edges sort by type then id: "blocks" precedes "child_of",
	// so the first focusable is the Blocked row.
	assert.Contains(t, stripANSI(p.View()), "Blocked", "focused edge row visible")

	// Pin the edgeVisible boundary directly so an off-by-one in the comparison is
	// caught regardless of the scroll loop: the bottom-most visible row counts as
	// fully visible; one row past the bottom does not.
	bottom := p.vp.YOffset + p.vp.Height - 1
	assert.True(t, p.edgeVisible(bottom), "edge on the last visible row is fully visible")
	assert.False(t, p.edgeVisible(bottom+1), "edge one row past the bottom is not visible")
	assert.True(t, p.edgeVisible(p.vp.YOffset), "edge on the top visible row is fully visible")
	assert.False(t, p.edgeVisible(p.vp.YOffset-1), "edge one row above the top is not visible")
}

// Continuing down steps through each focusable in order, then past the last into
// the content below (focus clears, scroll resumes).
func TestDetailNavStepsThroughEdgesThenPast(t *testing.T) {
	// A short body keeps all edges on one tall screen so they're already visible;
	// the first press into the region lands focus per the reach rule.
	p := newDetailPanel(40, 60)
	p.SetData(detailData{thing: edgesThing("short body\n")})
	require.Len(t, p.focusables, 3, "two outgoing + one incoming")
	require.True(t, p.edgeVisible(p.focusables[0].line), "edges already on screen")

	p = p.MoveFocus(true)
	require.Equal(t, 0, p.focusIdx, "first press lands focus on the first edge")

	p = p.MoveFocus(true)
	assert.Equal(t, 1, p.focusIdx, "next press steps to the second edge")

	p = p.MoveFocus(true)
	assert.Equal(t, 2, p.focusIdx, "next press steps to the third edge")

	// Past the last edge: focus clears and the motion resumes scrolling.
	p = p.MoveFocus(true)
	assert.Equal(t, -1, p.focusIdx, "stepping past the last edge clears focus")
}

// Up is symmetric: from a focused edge, up steps to the previous edge, then past
// the first clears focus.
func TestDetailNavUpSymmetric(t *testing.T) {
	p := newDetailPanel(40, 60)
	p.SetData(detailData{thing: edgesThing("short body\n")})
	// Land on the last edge by stepping down through all of them.
	p = p.MoveFocus(true)
	p = p.MoveFocus(true)
	p = p.MoveFocus(true)
	require.Equal(t, 2, p.focusIdx)

	p = p.MoveFocus(false)
	assert.Equal(t, 1, p.focusIdx, "up steps to the previous edge")
	p = p.MoveFocus(false)
	assert.Equal(t, 0, p.focusIdx, "up steps to the first edge")
	p = p.MoveFocus(false)
	assert.Equal(t, -1, p.focusIdx, "up past the first edge clears focus")
}
